//! Project and task operations on the replicated state, including the task state machine:
//! draft -> running <-> paused -> stopped. All timestamps come from `Ctx`, never from the UI.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::error::CoreError;
use crate::model::{
    BillingType, Extra, PauseReason, PauseRequest, Project, RateVersion, RoundMethod,
    RoundingVersion, Segment, SettingEntry, Shared, ShiftVersion, Stamp, SubtaskTags, Task,
    TaskState,
};
use crate::subtasks;
use crate::time::Ts;
use crate::validate::{
    MAX_NAME, MAX_PROJECT_NAME, MAX_SUBTASK_TAG_ENTRIES, check_chosen_date, check_date,
    check_description, check_hhmm, check_rate, check_rounding, check_shift, check_subtask_key,
    clean_color, clean_non_negative, clean_text, is_currency, parse_zone,
};
use crate::view::{DeletedKind, DeletedTask};

/// The moment and the device an operation happens on.
#[derive(Clone, Copy, Debug)]
pub struct Ctx<'a> {
    /// The wall clock: segment starts and ends, creation times, audit times, asks and requests.
    pub now: Ts,
    /// The `at` of every stamp this operation writes. Equal to `now` outside a commit; see `hlc::commit_stamp_at`.
    pub stamp_at: Ts,
    pub device: &'a str,
}

impl<'a> Ctx<'a> {
    /// Stamps at the wall clock: tests, and code that has no floor.
    #[must_use]
    pub fn at(now: Ts, device: &'a str) -> Self {
        Self {
            now,
            stamp_at: now,
            device,
        }
    }
    /// Stamps after `newest`, the newest stamp this device has seen (the hybrid logical clock, see `hlc`).
    #[must_use]
    pub fn hlc(now: Ts, device: &'a str, newest: Option<&Stamp>) -> Self {
        Self {
            now,
            stamp_at: crate::hlc::commit_stamp_at(now, newest),
            device,
        }
    }
    #[must_use]
    pub fn stamp(&self) -> Stamp {
        Stamp {
            at: self.stamp_at,
            by: self.device.to_owned(),
        }
    }
    /// A new edit must beat the version it is based on, even when the clock went backwards or past the lead cap.
    #[must_use]
    pub fn next(&self, prev: &Stamp) -> Stamp {
        Stamp {
            at: self.stamp_at.max(prev.at.later(1)),
            by: self.device.to_owned(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    pub name: String,
    pub color: String,
    #[serde(default = "yes")]
    pub billable: bool,
    #[serde(default)]
    pub budget_hours: Option<f64>,
    #[serde(default)]
    pub client_zone: Option<String>,
    #[serde(default)]
    pub billing_type: BillingType,
    #[serde(default)]
    pub fixed_fee_cents: Option<i64>,
    #[serde(default)]
    pub fee_currency: Option<String>,
}

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateInput {
    pub project_id: String,
    /// `None` is "no rate", different from `Some(0)`.
    #[serde(default)]
    pub rate_cents: Option<i64>,
    pub currency: String,
    /// `None` applies from now. An earlier moment needs `confirm_retroactive`.
    #[serde(default)]
    pub effective_from: Option<String>,
    #[serde(default)]
    pub confirm_retroactive: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundingInput {
    #[serde(default)]
    pub project_id: Option<String>,
    pub effective_from: String,
    pub increment_minutes: u32,
    pub method: RoundMethod,
    #[serde(default)]
    pub confirm_retroactive: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskInput {
    pub name: String,
    pub project_id: String,
    #[serde(default)]
    pub description: Value,
    /// Only read when creating a task: the task this one continues.
    #[serde(default)]
    pub continued_from: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// An edit to some fields of a task. A field left out keeps whatever the store holds now, so an
/// autosave never reverts what another device has just changed.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    /// `null` from the page clears the description; leaving the key out keeps it.
    #[serde(default, deserialize_with = "present_value")]
    pub description: Option<Value>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

/// For each field of a patch, what the editor sending it last showed or last saved. A field left out
/// here is written whatever the store holds, as before.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskExpected {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    /// `null` expects no description; leaving the key out expects nothing.
    #[serde(default, deserialize_with = "present_value")]
    pub description: Option<Value>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

/// A field a patch can carry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskField {
    Name,
    Project,
    Description,
    Tags,
}

/// What the store holds in the fields a patch can carry.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFields {
    pub name: String,
    pub project_id: String,
    pub description: Value,
    pub tags: Vec<String>,
}

/// How a patch went: the fields refused because the store has moved on, and what it holds afterwards.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchOutcome {
    pub conflicts: Vec<TaskField>,
    pub stored: StoredFields,
}

/// What the editor showed for a subtask's tags when it made an edit (1.4). `None` is "Same as task".
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtaskTagsExpected {
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

/// How setting a subtask's tags went, and what the subtask shows afterwards.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtaskTagsOutcome {
    /// Refused because the store or the task's tags have moved on since the editor showed them. Nothing was written.
    pub conflict: bool,
    /// The subtask's own tags, as the editor shows them: `None` is "Same as task".
    pub tags: Option<Vec<String>>,
    /// The tags its time counts under.
    pub effective: Vec<String>,
}

/// Tags are a set: their order is no change.
fn same_tags(a: &[String], b: &[String]) -> bool {
    a.len() == b.len() && a.iter().all(|t| b.contains(t))
}

/// Two states of a subtask's tags, as an editor shows them.
fn same_override(a: Option<&[String]>, b: Option<&[String]>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => same_tags(a, b),
        _ => false,
    }
}

fn present_value<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

/// Fields that must be filled before the first start of a launch. Add tags here when they exist.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RequiredField {
    Name,
    Project,
    Description,
    Tags,
}

pub const COLD_REQUIRED: &[RequiredField] = &[
    RequiredField::Name,
    RequiredField::Project,
    RequiredField::Description,
];

/// True when a rich-text document holds real text, not just empty markup.
#[must_use]
pub fn doc_has_text(doc: &Value) -> bool {
    if doc.get("type").and_then(Value::as_str) == Some("text") {
        return doc
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|t| !t.trim().is_empty());
    }
    doc.get("content")
        .and_then(Value::as_array)
        .is_some_and(|c| c.iter().any(doc_has_text))
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShiftInput {
    /// Absent for a new shift.
    #[serde(default)]
    pub shift_id: Option<String>,
    pub effective_from: String,
    pub name: String,
    pub color: String,
    pub start: String,
    pub end: String,
    pub weekdays: Vec<u8>,
    pub zone: String,
    #[serde(default)]
    pub break_minutes: u32,
    #[serde(default)]
    pub retired: bool,
}

/// What a start or resume did to another task, so the UI can show it clearly.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub auto_paused_task_id: Option<String>,
    pub auto_paused_task_name: Option<String>,
}

/// Two devices can add a version for the same date offline. The newest edit is the one in force.
#[must_use]
pub fn stamp_order(sa: &Stamp, ia: &str, sb: &Stamp, ib: &str) -> std::cmp::Ordering {
    sa.at
        .cmp(&sb.at)
        .then_with(|| sa.by.cmp(&sb.by))
        .then_with(|| ia.cmp(ib))
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

/// What starting, resuming or continuing an archived task is refused with (`CoreError::Conflict`).
pub const ARCHIVED_TASK: &str = "this task is archived; unarchive it first";

/// How much of an audit entry's `after` the task ids of one bulk archive may fill. Every device reads an entry of up to
/// `MAX_AUDIT_VALUE_BYTES` and leaves out a larger one, so the list stops short of that, however many tasks were
/// archived; the entry's `count` has them all.
const BULK_ARCHIVE_IDS_BYTES: usize = crate::validate::MAX_AUDIT_VALUE_BYTES - 1024;

/// Writes `archived` with its clock moved past the one it replaces. The two merge as one pair by that clock
/// (`merge::late_field`), so the value is never written without it.
fn set_archived(ctx: &Ctx<'_>, t: &mut Task, archived: bool) {
    let prev = t.archived_stamp.take().unwrap_or_default();
    t.archived = archived;
    t.archived_stamp = Some(ctx.next(&prev));
}

/// How long a deleted task stays in "Recently deleted" and can be restored: 32 days, to the second. Nothing is purged
/// after that: another device's copy or a backup would bring the records back through the merge, and time whose task
/// record is gone would count again. An older deletion is only left out of the list, and its restore refused.
pub const RESTORE_WINDOW_SECS: i64 = 32 * 86_400;
/// What `restore_task` is refused with (`CoreError::Conflict`), in the order it checks.
pub const NOT_DELETED: &str = "this task isn't deleted";
pub const DELETED_TOO_LONG_AGO: &str = "deleted more than 32 days ago; restore a backup instead";
pub const PROJECT_DELETED: &str = "its project was deleted; this task can't be restored";

/// How a task that isn't live was deleted, and when: with its time while its `discarded` is later than its last
/// restore (`Task::is_discarded`), otherwise as a draft, when its delete marker says. `None` for a live task.
#[must_use]
pub fn deletion(t: &Task) -> Option<(DeletedKind, Ts)> {
    if t.is_live() {
        return None;
    }
    if t.is_discarded() {
        return t.discarded.as_ref().map(|d| (DeletedKind::WithTime, d.at));
    }
    Some((DeletedKind::Draft, t.deleted_stamp.at))
}

/// A deletion at `at` is listed and can be restored at `now` while it is no more than `RESTORE_WINDOW_SECS` old. One
/// dated after `now`, by a clock ahead of this one, is too.
fn restorable(at: Ts, now: Ts) -> bool {
    now.secs().saturating_sub(at.secs()) <= RESTORE_WINDOW_SECS
}

/// The first of `ids`, in order, whose JSON list takes at most `budget` bytes.
fn first_ids_that_fit(ids: &[String], budget: usize) -> Vec<&str> {
    // The brackets, then each id as JSON writes it, quoted and escaped, with a comma.
    let mut room = budget.saturating_sub(2);
    let mut fit = Vec::new();
    for id in ids {
        let len = serde_json::to_string(id)
            .map_or(usize::MAX, |s| s.len())
            .saturating_add(1);
        let Some(left) = room.checked_sub(len) else {
            break;
        };
        room = left;
        fit.push(id.as_str());
    }
    fit
}

/// A pause request that will close one of this device's open segments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PauseRequestDue {
    pub segment_id: String,
    pub task_id: String,
    pub requested_by: String,
    pub at: Ts,
}

impl Shared {
    pub(crate) fn live_project(&self, id: &str) -> Result<&Project, CoreError> {
        self.projects
            .get(id)
            .filter(|p| !p.deleted)
            .ok_or(CoreError::NotFound("project"))
    }

    pub(crate) fn live_task(&self, id: &str) -> Result<&Task, CoreError> {
        self.tasks
            .get(id)
            .filter(|t| t.is_live())
            .ok_or(CoreError::NotFound("task"))
    }

    /// A live task that a start, a resume or a continuation may take up. An archived one is refused before anything
    /// else about it is looked at, its state included: unarchiving is what it needs first.
    pub(crate) fn unarchived_task(&self, id: &str) -> Result<&Task, CoreError> {
        let task = self.live_task(id)?;
        if task.archived {
            return Err(CoreError::Conflict(ARCHIVED_TASK.into()));
        }
        Ok(task)
    }

    fn check_project_name(&self, name: &str, except: Option<&str>) -> Result<(), CoreError> {
        let folded = name.to_lowercase();
        let clash = self.projects.values().any(|p| {
            !p.deleted && Some(p.id.as_str()) != except && p.name.to_lowercase() == folded
        });
        if clash {
            return Err(CoreError::Conflict(format!(
                "a project named \"{name}\" already exists"
            )));
        }
        Ok(())
    }

    fn clean_project(
        &self,
        input: &ProjectInput,
        except: Option<&str>,
    ) -> Result<ProjectInput, CoreError> {
        let name = clean_text(&input.name, "Project name", MAX_PROJECT_NAME)?;
        self.check_project_name(&name, except)?;
        let client_zone = input.client_zone.as_deref().filter(|z| !z.is_empty());
        if let Some(z) = client_zone {
            parse_zone(z)?;
        }
        Ok(ProjectInput {
            name,
            color: clean_color(&input.color)?,
            billable: input.billable,
            budget_hours: input
                .budget_hours
                .map(|b| clean_non_negative(b, "Budget"))
                .transpose()?,
            client_zone: client_zone.map(str::to_owned),
            billing_type: input.billing_type,
            fixed_fee_cents: self.clean_fee(input)?,
            fee_currency: input
                .fee_currency
                .clone()
                .filter(|_| input.billing_type == BillingType::FixedFee),
        })
    }

    fn clean_fee(&self, input: &ProjectInput) -> Result<Option<i64>, CoreError> {
        if input.billing_type != BillingType::FixedFee {
            return Ok(None);
        }
        let Some(fee) = input.fixed_fee_cents else {
            return Err(CoreError::Validation("enter the fixed fee".into()));
        };
        if !(0..=1_000_000_000_000).contains(&fee) {
            return Err(CoreError::Validation("that fee is out of range".into()));
        }
        if !input.fee_currency.as_deref().is_some_and(is_currency) {
            return Err(CoreError::Validation(
                "the fee's currency must be EUR or USD".into(),
            ));
        }
        Ok(Some(fee))
    }

    pub fn create_project(
        &mut self,
        ctx: &Ctx<'_>,
        input: &ProjectInput,
    ) -> Result<String, CoreError> {
        let clean = self.clean_project(input, None)?;
        let id = new_id();
        self.projects.insert(
            id.clone(),
            Project {
                id: id.clone(),
                name: clean.name,
                color: clean.color,
                archived: false,
                deleted: false,
                billable: clean.billable,
                budget_hours: clean.budget_hours,
                client_zone: clean.client_zone,
                billing_type: clean.billing_type,
                fixed_fee_cents: clean.fixed_fee_cents,
                fee_currency: clean.fee_currency,
                created_at: ctx.now,
                stamp: ctx.stamp(),
                identity_stamp: Some(ctx.stamp()),
                billing_stamp: Some(ctx.stamp()),
                budget_stamp: Some(ctx.stamp()),
                archive_stamp: Some(ctx.stamp()),
            },
        );
        Ok(id)
    }

    pub fn update_project(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        input: &ProjectInput,
    ) -> Result<(), CoreError> {
        self.live_project(id)?;
        let clean = self.clean_project(input, Some(id))?;
        let p = self
            .projects
            .get_mut(id)
            .ok_or(CoreError::NotFound("project"))?;
        p.pin_clocks();
        // Each group has its own clock, so edits to different groups on two devices both survive.
        if (&p.name, &p.color, &p.client_zone) != (&clean.name, &clean.color, &clean.client_zone) {
            p.name = clean.name;
            p.color = clean.color;
            p.client_zone = clean.client_zone;
            p.identity_stamp = Some(ctx.next(p.identity_clock()));
        }
        let billing_changed = (p.billable, p.billing_type, p.fixed_fee_cents)
            != (clean.billable, clean.billing_type, clean.fixed_fee_cents)
            || p.fee_currency != clean.fee_currency;
        if billing_changed {
            p.billable = clean.billable;
            p.billing_type = clean.billing_type;
            p.fixed_fee_cents = clean.fixed_fee_cents;
            p.fee_currency = clean.fee_currency;
            p.billing_stamp = Some(ctx.next(p.billing_clock()));
        }
        if p.budget_hours != clean.budget_hours {
            p.budget_hours = clean.budget_hours;
            p.budget_stamp = Some(ctx.next(p.budget_clock()));
        }
        p.stamp = ctx.next(&p.stamp);
        Ok(())
    }

    #[must_use]
    pub fn project_has_tasks(&self, id: &str) -> bool {
        self.tasks
            .values()
            .any(|t| t.is_live() && t.project_id == id)
    }

    pub fn set_project_archived(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        archived: bool,
    ) -> Result<(), CoreError> {
        self.live_project(id)?;
        if archived {
            let running = self
                .tasks
                .values()
                .any(|t| t.is_live() && t.project_id == id && t.state == TaskState::Running);
            if running {
                return Err(CoreError::Conflict(
                    "pause or stop this project's running task before archiving it".into(),
                ));
            }
        }
        let p = self
            .projects
            .get_mut(id)
            .ok_or(CoreError::NotFound("project"))?;
        p.pin_clocks();
        if p.archived != archived {
            p.archived = archived;
            p.archive_stamp = Some(ctx.next(p.archive_clock()));
        }
        p.stamp = ctx.next(&p.stamp);
        Ok(())
    }

    /// Only a project without tasks can be deleted. The tombstone stops it coming back through sync.
    pub fn delete_project(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<(), CoreError> {
        self.live_project(id)?;
        if self.project_has_tasks(id) {
            return Err(CoreError::Conflict(
                "a project with tasks can only be archived".into(),
            ));
        }
        // A summary outlives the tasks it lists, voided or not, and it names its project.
        if self.summaries.values().any(|b| b.project_id == id) {
            return Err(CoreError::Conflict(
                "a project with billing summaries can only be archived".into(),
            ));
        }
        let p = self
            .projects
            .get_mut(id)
            .ok_or(CoreError::NotFound("project"))?;
        p.pin_clocks();
        p.deleted = true;
        p.stamp = ctx.next(&p.stamp);
        Ok(())
    }

    fn clean_task(
        &self,
        input: &TaskInput,
        previous_project: Option<&str>,
    ) -> Result<(String, String), CoreError> {
        let name = clean_text(&input.name, "Task name", MAX_NAME)?;
        if input.project_id.trim().is_empty() {
            return Err(CoreError::Validation("Project is required".into()));
        }
        let project = self.live_project(&input.project_id)?;
        if project.archived && previous_project != Some(project.id.as_str()) {
            return Err(CoreError::Validation(
                "this project is archived; restore it first".into(),
            ));
        }
        check_description(&input.description)?;
        Ok((name, project.id.clone()))
    }

    pub fn create_task(&mut self, ctx: &Ctx<'_>, input: &TaskInput) -> Result<String, CoreError> {
        let (name, project_id) = self.clean_task(input, None)?;
        self.check_tag_ids(&input.tags)?;
        // Continuing an archived task would carry on work that was put away.
        if let Some(source) = &input.continued_from {
            self.unarchived_task(source)?;
        }
        let id = new_id();
        self.tasks.insert(
            id.clone(),
            Task {
                id: id.clone(),
                name,
                name_stamp: ctx.stamp(),
                project_id,
                project_stamp: ctx.stamp(),
                description: subtasks::assign_ids(&input.description, None),
                description_stamp: ctx.stamp(),
                deleted: false,
                deleted_stamp: ctx.stamp(),
                discarded: None,
                continued_from: input.continued_from.clone(),
                created_at: ctx.now,
                state: TaskState::Draft,
                pause_reason: None,
                state_stamp: ctx.stamp(),
                stopped_at: None,
                tags: input.tags.clone(),
                tags_stamp: ctx.stamp(),
                active_subtask: None,
                active_subtask_stamp: ctx.stamp(),
                // A new task, a copy and a template's task start with every subtask on "Same as task".
                subtask_tags: BTreeMap::new(),
                archived: false,
                archived_stamp: None,
                restored_stamp: None,
                extra: Extra::new(),
            },
        );
        Ok(id)
    }

    /// Name, project and description stay editable in every state, including stopped.
    pub fn update_task(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        input: &TaskInput,
    ) -> Result<(), CoreError> {
        let previous = self.live_task(id)?.project_id.clone();
        let (name, project_id) = self.clean_task(input, Some(&previous))?;
        self.check_tag_ids(&input.tags)?;
        let t = self.tasks.get_mut(id).ok_or(CoreError::NotFound("task"))?;
        // Each field has its own clock, so edits to different fields on two devices both survive.
        if t.name != name {
            t.name = name;
            t.name_stamp = ctx.next(&t.name_stamp);
        }
        if t.project_id != project_id {
            t.project_id = project_id;
            t.project_stamp = ctx.next(&t.project_stamp);
        }
        let description = subtasks::assign_ids(&input.description, Some(&t.description));
        if t.description != description {
            t.description = description;
            t.description_stamp = ctx.next(&t.description_stamp);
            clear_missing_active(t, ctx);
        }
        // The subtasks' own lists stay as they are: every reader cuts them to these tags (`subtasks::effective`).
        if !input.tags.is_empty() && t.tags != input.tags {
            t.tags = input.tags.clone();
            t.tags_stamp = ctx.next(&t.tags_stamp);
        }
        Ok(())
    }

    /// Edits only the given fields, in any state. Never touches segments or the task's state.
    ///
    /// A field with an expected value is written only if the store still holds that value, or already
    /// holds what is being saved. Otherwise it is refused and named in the outcome, and the rest of the
    /// patch still goes. The comparison is by value and happens in the same step as the write, so
    /// nothing can land between them, and edits to other fields never count against a save.
    pub fn patch_task(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        patch: &TaskPatch,
        expected: &TaskExpected,
    ) -> Result<PatchOutcome, CoreError> {
        let current = self.live_task(id)?;
        let mut conflicts = Vec::new();
        let name = match patch.name.as_deref() {
            Some(n)
                if expected.name.as_deref().is_some_and(|e| e != current.name)
                    && n.trim() != current.name =>
            {
                conflicts.push(TaskField::Name);
                None
            }
            Some(n) => Some(clean_text(n, "Task name", MAX_NAME)?),
            None => None,
        };
        let previous = current.project_id.as_str();
        let project_id = match patch.project_id.as_deref() {
            Some(p)
                if p != previous
                    && expected
                        .project_id
                        .as_deref()
                        .is_some_and(|e| e != previous) =>
            {
                conflicts.push(TaskField::Project);
                None
            }
            Some(p) if p != previous => {
                let project = self.live_project(p)?;
                if project.archived {
                    return Err(CoreError::Validation(
                        "this project is archived; restore it first".into(),
                    ));
                }
                Some(project.id.clone())
            }
            _ => None,
        };
        let description = match &patch.description {
            Some(d)
                if expected
                    .description
                    .as_ref()
                    .is_some_and(|e| *e != current.description)
                    && subtasks::assign_ids(d, Some(&current.description))
                        != current.description =>
            {
                conflicts.push(TaskField::Description);
                None
            }
            Some(d) => {
                check_description(d)?;
                // Ids make a list longer, and what is too long with them could never be saved.
                let d = subtasks::assign_ids(d, Some(&current.description));
                check_description(&d)?;
                Some(d)
            }
            None => None,
        };
        let tags = match &patch.tags {
            Some(tags)
                if expected
                    .tags
                    .as_deref()
                    .is_some_and(|e| !same_tags(e, &current.tags))
                    && !same_tags(tags, &current.tags) =>
            {
                conflicts.push(TaskField::Tags);
                None
            }
            Some(tags) => {
                self.check_tag_ids(tags)?;
                Some(tags)
            }
            None => None,
        };
        let t = self.tasks.get_mut(id).ok_or(CoreError::NotFound("task"))?;
        if let Some(name) = name
            && t.name != name
        {
            t.name = name;
            t.name_stamp = ctx.next(&t.name_stamp);
        }
        if let Some(project_id) = project_id {
            t.project_id = project_id;
            t.project_stamp = ctx.next(&t.project_stamp);
        }
        if let Some(d) = description
            && t.description != d
        {
            t.description = d;
            t.description_stamp = ctx.next(&t.description_stamp);
            clear_missing_active(t, ctx);
        }
        // As in `update_task`, the subtasks' own lists stay as they are.
        if let Some(tags) = tags
            && t.tags != *tags
        {
            t.tags.clone_from(tags);
            t.tags_stamp = ctx.next(&t.tags_stamp);
        }
        Ok(PatchOutcome {
            conflicts,
            stored: StoredFields {
                name: t.name.clone(),
                project_id: t.project_id.clone(),
                description: t.description.clone(),
                tags: t.tags.clone(),
            },
        })
    }

    /// Gives a subtask some of its task's tags (`Some`, empty for "No tag") or puts it back on "Same as task"
    /// (`None`). The list is stored in the task's order.
    ///
    /// With `expected`, what the editor showed, the edit is written only if the subtask still shows that, or already
    /// shows what is asked. A tag the task no longer has is refused the same way, as the editor's view is out of date.
    /// A refusal writes nothing and says what the subtask shows now.
    pub fn set_subtask_tags(
        &mut self,
        ctx: &Ctx<'_>,
        task_id: &str,
        subtask_id: &str,
        tags: Option<&[String]>,
        expected: Option<&SubtaskTagsExpected>,
    ) -> Result<SubtaskTagsOutcome, CoreError> {
        let task = self.live_task(task_id)?;
        if subtask_id.is_empty()
            || !subtasks::items(&task.description)
                .iter()
                .any(|i| i.id == subtask_id)
        {
            return Err(CoreError::NotFound("subtask"));
        }
        let shown = subtasks::shown(task, subtask_id);
        let outcome = |task: &Task, conflict: bool| {
            let tags = subtasks::shown(task, subtask_id);
            SubtaskTagsOutcome {
                conflict,
                effective: subtasks::effective_owned(&task.tags, tags.as_deref()),
                tags,
            }
        };
        if tags.is_some_and(|list| list.iter().any(|t| !task.tags.contains(t))) {
            return Ok(outcome(task, true));
        }
        let wanted = tags.map(|list| subtasks::effective_owned(&task.tags, Some(list)));
        if same_override(shown.as_deref(), wanted.as_deref()) {
            return Ok(outcome(task, false));
        }
        if expected.is_some_and(|e| !same_override(shown.as_deref(), e.tags.as_deref())) {
            return Ok(outcome(task, true));
        }
        check_subtask_key(subtask_id)?;
        if !task.subtask_tags.contains_key(subtask_id)
            && task.subtask_tags.len() >= MAX_SUBTASK_TAG_ENTRIES
        {
            return Err(CoreError::Validation(
                "this task has too many subtasks with tags of their own".into(),
            ));
        }
        let t = self
            .tasks
            .get_mut(task_id)
            .ok_or(CoreError::NotFound("task"))?;
        match t.subtask_tags.get_mut(subtask_id) {
            // An entry from a later version keeps the fields this one doesn't know.
            Some(entry) => {
                entry.tags = wanted;
                entry.stamp = ctx.next(&entry.stamp);
            }
            None => {
                t.subtask_tags.insert(
                    subtask_id.to_owned(),
                    SubtaskTags {
                        tags: wanted,
                        stamp: ctx.stamp(),
                        extra: Extra::new(),
                    },
                );
            }
        }
        Ok(outcome(t, false))
    }

    pub fn delete_draft(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<(), CoreError> {
        let t = self.live_task(id)?;
        if t.state != TaskState::Draft {
            return Err(CoreError::Conflict("only a draft can be deleted".into()));
        }
        if self.segments.values().any(|s| s.task_id == id) {
            return Err(CoreError::Conflict(
                "this draft has time entered by hand; void that time first".into(),
            ));
        }
        let t = self.tasks.get_mut(id).ok_or(CoreError::NotFound("task"))?;
        t.deleted = true;
        t.deleted_stamp = ctx.next(&t.deleted_stamp);
        Ok(())
    }

    /// Deletes a task and everything logged on it, from every view on every device. The records stay
    /// in the file, so `restore_task` can bring the task back with all of it for 32 days
    /// (`RESTORE_WINDOW_SECS`); after that only a backup made before the delete can. `Task::is_live`
    /// keeps them from everything else, including time that only reaches a device afterwards.
    ///
    /// A timer on this device has to stop first. One on another device is no reason to wait, as that
    /// device may never come back: only it closes its segment, which `reconcile` does when the delete
    /// reaches it, and until then its time is hidden like any other.
    pub fn delete_task(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<(), CoreError> {
        let task = self.live_task(id)?;
        if !self.own_open_for(id, ctx.device).is_empty() {
            return Err(CoreError::Conflict(
                "this task is running; pause or stop it before deleting it".into(),
            ));
        }
        // A summary is frozen, so time it lists can't go, as with a correction.
        let on_summaries = self.summaries_listing(id);
        if let [one] = on_summaries.as_slice() {
            return Err(CoreError::Conflict(format!(
                "this task's time is on billing summary {one}; void that summary first"
            )));
        }
        if !on_summaries.is_empty() {
            return Err(CoreError::Conflict(format!(
                "this task's time is on billing summaries {}; void those summaries first",
                on_summaries.join(", ")
            )));
        }
        let before = serde_json::json!({
            "name": task.name,
            "project": self.projects.get(&task.project_id).map(|p| p.name.as_str()),
            "state": task.state,
            "segments": self.segments.values().filter(|s| s.task_id == id).count(),
            "pauses": self.pauses.values().filter(|p| p.task_id == id && !p.deleted).count(),
        });
        let t = self.tasks.get_mut(id).ok_or(CoreError::NotFound("task"))?;
        let stamp = ctx.next(&t.deleted_stamp);
        // `deleted` is all a build older than the marker can read. It hides a draft there, at least.
        t.deleted = true;
        t.deleted_stamp = stamp.clone();
        t.discarded = Some(stamp);
        self.audit(ctx, "task", id, "delete", "", before, Value::Null);
        Ok(())
    }

    /// Archives a task by hand, or puts it back. Nothing else about it changes, and its time counts as before,
    /// everywhere. A draft is refused whichever way (it is deleted instead), a running task only for archiving, and
    /// both before anything else. Setting what the task already is changes nothing and writes no audit entry.
    pub fn set_task_archived(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        archived: bool,
    ) -> Result<(), CoreError> {
        let task = self.live_task(id)?;
        if task.state == TaskState::Draft {
            return Err(CoreError::Conflict(
                "a draft can't be archived; delete the draft instead".into(),
            ));
        }
        if archived && task.state == TaskState::Running {
            return Err(CoreError::Conflict(
                "this task is running; pause or stop it before archiving it".into(),
            ));
        }
        if task.archived == archived {
            return Ok(());
        }
        let t = self.tasks.get_mut(id).ok_or(CoreError::NotFound("task"))?;
        set_archived(ctx, t, archived);
        let action = if archived { "archive" } else { "unarchive" };
        self.audit(
            ctx,
            "task",
            id,
            action,
            "",
            serde_json::json!({ "archived": !archived }),
            serde_json::json!({ "archived": archived }),
        );
        Ok(())
    }

    /// The end of the latest time that counts on each task, by task id, in one pass over the segments: of every segment
    /// not voided, by its corrected times, one still open ending at `end_of`. An end is never before its start. A task
    /// with no such time is left out. Deleted tasks are in it too: readers pick the tasks they show.
    #[must_use]
    pub(crate) fn last_worked(&self, end_of: &dyn Fn(&Segment) -> Ts) -> BTreeMap<&str, Ts> {
        let mut last_end: BTreeMap<&str, Ts> = BTreeMap::new();
        for seg in self.segments.values() {
            let Some((start, end)) = seg.effective() else {
                continue;
            };
            let end = end.unwrap_or_else(|| end_of(seg)).max(start);
            let last = last_end.entry(seg.task_id.as_str()).or_insert(end);
            *last = (*last).max(end);
        }
        last_end
    }

    /// The stopped tasks last worked before `before`, by id: live, not archived, and with their stop and the end of the
    /// latest time that counts on them (`end_of` for one still open) both earlier than `before`. `before` itself is not
    /// earlier. A task with neither a stop nor any such time has nothing to go by and is left as it is.
    #[must_use]
    pub fn archivable_before(&self, before: Ts, end_of: &dyn Fn(&Segment) -> Ts) -> Vec<String> {
        let last_end = self.last_worked(end_of);
        self.tasks
            .values()
            .filter(|t| t.is_live() && !t.archived && t.state == TaskState::Stopped)
            .filter(|t| {
                t.stopped_at
                    .max(last_end.get(t.id.as_str()).copied())
                    .is_some_and(|last| last < before)
            })
            .map(|t| t.id.clone())
            .collect()
    }

    /// Archives every task `archivable_before` names, as one change with one audit entry, `entity_id` empty, that says
    /// how many and which. When there are none nothing is written. Returns how many it archived.
    pub fn archive_tasks_before(
        &mut self,
        ctx: &Ctx<'_>,
        before: Ts,
        end_of: &dyn Fn(&Segment) -> Ts,
    ) -> usize {
        let due = self.archivable_before(before, end_of);
        if due.is_empty() {
            return 0;
        }
        for id in &due {
            if let Some(t) = self.tasks.get_mut(id) {
                set_archived(ctx, t, true);
            }
        }
        let after = serde_json::json!({
            "archivedBefore": before,
            "count": due.len(),
            "taskIds": first_ids_that_fit(&due, BULK_ARCHIVE_IDS_BYTES),
        });
        self.audit(ctx, "task", "", "archive", "", Value::Null, after);
        due.len()
    }

    /// Brings back a task deleted no more than `RESTORE_WINDOW_SECS` ago, as it was, with everything logged on it and
    /// its archive state. Its delete marker moves on with `deleted` cleared, which is all a draft needs. A task deleted
    /// with its time also gets a `restored_stamp` later than its `discarded`, which lifts the discard on every device
    /// that merges it. Both clocks move past the ones they replace, so the marker stays at or after the restore, and a
    /// delete after this one (`delete_task` moves on from the marker) is later than it and takes the task away again.
    ///
    /// Refused, in this order: an unknown task (`NotFound`), a live one (`NOT_DELETED`), a deletion older than the
    /// window (`DELETED_TOO_LONG_AGO`), and a task whose project is deleted (`PROJECT_DELETED`). An archived project is
    /// no reason: the task is there, and starting it waits for the project, as for any task of it.
    pub fn restore_task(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<(), CoreError> {
        let task = self.tasks.get(id).ok_or(CoreError::NotFound("task"))?;
        let Some((kind, at)) = deletion(task) else {
            return Err(CoreError::Conflict(NOT_DELETED.into()));
        };
        if !restorable(at, ctx.now) {
            return Err(CoreError::Conflict(DELETED_TOO_LONG_AGO.into()));
        }
        let Ok(project) = self.live_project(&task.project_id) else {
            return Err(CoreError::Conflict(PROJECT_DELETED.into()));
        };
        // What `delete_task` writes as its `before`, now as this entry's `after`.
        let after = serde_json::json!({
            "name": task.name,
            "project": project.name,
            "state": task.state,
            "segments": self.segments.values().filter(|s| s.task_id == id).count(),
            "pauses": self.pauses.values().filter(|p| p.task_id == id && !p.deleted).count(),
        });
        let t = self.tasks.get_mut(id).ok_or(CoreError::NotFound("task"))?;
        if kind == DeletedKind::WithTime {
            let last = t.discarded.clone().max(t.restored_stamp.clone());
            t.restored_stamp = Some(ctx.next(&last.unwrap_or_default()));
        }
        t.deleted = false;
        t.deleted_stamp = ctx.next(&t.deleted_stamp);
        self.audit(ctx, "task", id, "restore", "", Value::Null, after);
        Ok(())
    }

    /// "Recently deleted": the tasks deleted no more than `RESTORE_WINDOW_SECS` before `now`, newest first and by id
    /// for the same instant. A task deleted with its time says how much comes back: its segments as they count, voided
    /// ones not at all and one still open up to `end_of`, with no time away taken off. A draft has none to bring.
    #[must_use]
    pub fn recently_deleted(&self, now: Ts, end_of: &dyn Fn(&Segment) -> Ts) -> Vec<DeletedTask> {
        let deleted: Vec<(&Task, DeletedKind, Ts)> = self
            .tasks
            .values()
            .filter_map(|t| deletion(t).map(|(kind, at)| (t, kind, at)))
            .filter(|(_, _, at)| restorable(*at, now))
            .collect();
        let mut logged: BTreeMap<&str, i64> = deleted
            .iter()
            .filter(|(_, kind, _)| *kind == DeletedKind::WithTime)
            .map(|(t, _, _)| (t.id.as_str(), 0))
            .collect();
        if !logged.is_empty() {
            for seg in self.segments.values() {
                let Some(secs) = logged.get_mut(seg.task_id.as_str()) else {
                    continue;
                };
                let Some((start, end)) = seg.effective() else {
                    continue;
                };
                let end = end.unwrap_or_else(|| end_of(seg)).max(start);
                *secs += end.secs() - start.secs();
            }
        }
        let mut rows: Vec<DeletedTask> = deleted
            .into_iter()
            .map(|(t, kind, at)| DeletedTask {
                id: t.id.clone(),
                name: t.name.clone(),
                project_id: t.project_id.clone(),
                deleted_at: at,
                kind,
                logged_secs: logged.get(t.id.as_str()).copied().unwrap_or(0),
            })
            .collect();
        rows.sort_by(|a, b| {
            b.deleted_at
                .cmp(&a.deleted_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        rows
    }

    /// The open segments owned by this device.
    #[must_use]
    pub fn own_open_segments(&self, device: &str) -> Vec<String> {
        self.segments
            .values()
            .filter(|s| s.end.is_none() && s.device_id == device)
            .map(|s| s.id.clone())
            .collect()
    }

    pub(crate) fn close_segment(&mut self, id: &str, at: Ts) {
        if let Some(seg) = self.segments.get_mut(id) {
            // A clock that went backwards yields a zero-length segment, never a negative one.
            seg.end = Some(at.max(seg.start));
        }
    }

    pub(crate) fn set_state(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        state: TaskState,
        reason: Option<PauseReason>,
    ) {
        if let Some(t) = self.tasks.get_mut(id) {
            t.state = state;
            t.pause_reason = reason;
            t.state_stamp = ctx.next(&t.state_stamp);
        }
    }

    fn pause_local_running(&mut self, ctx: &Ctx<'_>, by_task: &str) -> Transition {
        let mut outcome = Transition::default();
        for seg_id in self.own_open_segments(ctx.device) {
            let Some(task_id) = self.segments.get(&seg_id).map(|s| s.task_id.clone()) else {
                continue;
            };
            self.close_segment(&seg_id, ctx.now);
            if task_id != by_task {
                self.set_state(
                    ctx,
                    &task_id,
                    TaskState::Paused,
                    Some(PauseReason::AutoPaused {
                        by_task_id: by_task.to_owned(),
                    }),
                );
                outcome.auto_paused_task_name = self.tasks.get(&task_id).map(|t| t.name.clone());
                outcome.auto_paused_task_id = Some(task_id);
            }
        }
        outcome
    }

    /// Starts at the time on the clock and nothing else. An earlier segment may end later than that, if the
    /// clock has been put back since, and starting from there would record nothing until it caught up.
    pub(crate) fn open_segment(&mut self, ctx: &Ctx<'_>, task_id: &str) {
        let subtask_id = self.tasks.get(task_id).and_then(|t| {
            // Merged state can hold an active id whose item is gone.
            t.active_subtask
                .clone()
                .filter(|a| subtasks::items(&t.description).iter().any(|i| i.id == *a))
        });
        let id = new_id();
        self.segments.insert(
            id.clone(),
            Segment {
                id,
                task_id: task_id.to_owned(),
                device_id: ctx.device.to_owned(),
                start: ctx.now,
                end: None,
                subtask_id,
                edit_stamp: ctx.stamp(),
                ..Segment::default()
            },
        );
    }

    /// This device's clock was put back while its timers ran. What ran so far ends at `last`, the last moment
    /// seen on the old clock, and each running task goes on in a new segment from the time the clock reads now.
    /// Closing it later on the new clock would leave it with no time at all. Returns the tasks' names.
    pub fn restart_after_clock_step(&mut self, ctx: &Ctx<'_>, last: Ts) -> Vec<String> {
        let mut names = Vec::new();
        for seg_id in self.own_open_segments(ctx.device) {
            let Some(seg) = self.segments.get(&seg_id) else {
                continue;
            };
            let (task_id, before) = (seg.task_id.clone(), crate::adjust::seg_json(seg));
            self.close_segment(&seg_id, last);
            let after = self
                .segments
                .get(&seg_id)
                .map_or(Value::Null, crate::adjust::seg_json);
            self.audit(ctx, "segment", &seg_id, "clockPutBack", "", before, after);
            let Some(task) = self
                .tasks
                .get(&task_id)
                .filter(|t| t.is_live() && t.state == TaskState::Running)
            else {
                continue;
            };
            names.push(task.name.clone());
            self.open_segment(ctx, &task_id);
        }
        names
    }

    fn check_startable(&self, t: &Task) -> Result<(), CoreError> {
        if t.name.trim().is_empty() {
            return Err(CoreError::Validation("Task name is required".into()));
        }
        let project = self
            .projects
            .get(&t.project_id)
            .filter(|p| !p.deleted)
            .ok_or_else(|| CoreError::Validation("Project is required".into()))?;
        if project.archived {
            return Err(CoreError::Validation(format!(
                "project \"{}\" is archived; restore it first",
                project.name
            )));
        }
        Ok(())
    }

    fn begin(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        required: TaskState,
        action: &'static str,
    ) -> Result<Transition, CoreError> {
        let task = self.unarchived_task(id)?;
        if task.state != required {
            return Err(CoreError::IllegalTransition {
                action,
                state: task.state.label(),
            });
        }
        self.check_startable(task)?;
        let outcome = self.pause_local_running(ctx, id);
        self.open_segment(ctx, id);
        self.set_state(ctx, id, TaskState::Running, None);
        Ok(outcome)
    }

    pub fn start(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<Transition, CoreError> {
        self.begin(ctx, id, TaskState::Draft, "start")
    }

    pub fn resume(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<Transition, CoreError> {
        self.begin(ctx, id, TaskState::Paused, "resume")
    }

    /// Time worked before a draft was ever started, entered by hand on it: a task added after the work, or
    /// one that already has time when its clock starts. The draft must be one that could start. Returns the
    /// new segment's id. The draft stays a draft: `after_draft_time` or `start` says what it becomes, in the
    /// same step, so a refusal of either leaves it as it was.
    pub fn add_draft_time(
        &mut self,
        ctx: &Ctx<'_>,
        input: &crate::adjust::ManualEntryInput,
    ) -> Result<String, CoreError> {
        let task = self.live_task(&input.task_id)?;
        if task.state != TaskState::Draft {
            return Err(CoreError::IllegalTransition {
                action: "add time before starting",
                state: task.state.label(),
            });
        }
        self.check_startable(task)?;
        self.add_manual_entry(ctx, input)
    }

    /// A draft that was given time by `add_draft_time` and is not started: it becomes paused, as if it had
    /// been timed and paused, or stopped when `finish`. No segment opens and the clock never runs, so
    /// nothing else that is running is paused.
    pub fn after_draft_time(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        finish: bool,
    ) -> Result<(), CoreError> {
        let task = self.live_task(id)?;
        if task.state != TaskState::Draft {
            return Err(CoreError::IllegalTransition {
                action: "save with time",
                state: task.state.label(),
            });
        }
        if !self.segments.values().any(|s| s.task_id == id) {
            return Err(CoreError::Validation(
                "enter the time worked before saving without starting".into(),
            ));
        }
        self.set_state(ctx, id, TaskState::Paused, Some(PauseReason::User));
        if finish {
            self.stop(ctx, id)?;
        }
        Ok(())
    }

    fn own_open_for(&self, task_id: &str, device: &str) -> Vec<String> {
        self.segments
            .values()
            .filter(|s| s.task_id == task_id && s.device_id == device && s.end.is_none())
            .map(|s| s.id.clone())
            .collect()
    }

    pub fn pause(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<(), CoreError> {
        let task = self.live_task(id)?;
        if task.state != TaskState::Running {
            return Err(CoreError::IllegalTransition {
                action: "pause",
                state: task.state.label(),
            });
        }
        let own = self.own_open_for(id, ctx.device);
        if own.is_empty() {
            let other = self
                .segments
                .values()
                .find(|s| s.task_id == id && s.is_open())
                .map(|s| s.device_id.clone());
            if let Some(device) = other {
                return Err(CoreError::RunningElsewhere(device));
            }
        }
        for seg in own {
            self.close_segment(&seg, ctx.now);
        }
        self.set_state(ctx, id, TaskState::Paused, Some(PauseReason::User));
        Ok(())
    }

    /// Allowed from running and paused. A segment open on another device is left to that device.
    pub fn stop(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<(), CoreError> {
        let task = self.live_task(id)?;
        if !matches!(task.state, TaskState::Running | TaskState::Paused) {
            return Err(CoreError::IllegalTransition {
                action: "stop",
                state: task.state.label(),
            });
        }
        for seg in self.own_open_for(id, ctx.device) {
            self.close_segment(&seg, ctx.now);
        }
        let last_end = self
            .segments
            .values()
            .filter(|s| s.task_id == id)
            .filter_map(|s| s.end)
            .max();
        let stopped_at = last_end.map_or(ctx.now, |e| e.max(ctx.now));
        self.set_state(ctx, id, TaskState::Stopped, None);
        if let Some(t) = self.tasks.get_mut(id) {
            t.stopped_at = Some(stopped_at);
        }
        Ok(())
    }

    /// Closes every open segment of this device at `at` and pauses their tasks. Returns task names.
    pub fn close_own_open(&mut self, ctx: &Ctx<'_>, at: Ts, reason: &PauseReason) -> Vec<String> {
        let mut names = Vec::new();
        for seg_id in self.own_open_segments(ctx.device) {
            let Some(task_id) = self.segments.get(&seg_id).map(|s| s.task_id.clone()) else {
                continue;
            };
            self.close_segment(&seg_id, at);
            let still_open = self
                .segments
                .values()
                .any(|s| s.task_id == task_id && s.is_open());
            let is_running = self
                .tasks
                .get(&task_id)
                .is_some_and(|t| t.state == TaskState::Running);
            if is_running && !still_open {
                self.set_state(ctx, &task_id, TaskState::Paused, Some(reason.clone()));
            }
            if let Some(t) = self.tasks.get(&task_id) {
                names.push(t.name.clone());
            }
        }
        names
    }

    /// The requests `reconcile` would act on now: one for each of this device's open segments that has
    /// any. Several devices may have asked: the earliest stands, which is also what `end_of` counts.
    #[must_use]
    pub fn pause_requests_due(&self, device: &str) -> Vec<PauseRequestDue> {
        let mut asked = std::collections::BTreeMap::<&str, &PauseRequest>::new();
        for q in self.pause_requests.values().filter(|q| {
            self.segments
                .get(&q.segment_id)
                .is_some_and(|s| s.end.is_none() && s.device_id == device)
        }) {
            asked
                .entry(q.segment_id.as_str())
                .and_modify(|first| {
                    if q.at < first.at {
                        *first = q;
                    }
                })
                .or_insert(q);
        }
        asked
            .into_values()
            .map(|q| PauseRequestDue {
                segment_id: q.segment_id.clone(),
                task_id: q.task_id.clone(),
                requested_by: q.requested_by.clone(),
                at: q.at,
            })
            .collect()
    }

    /// This device's open segments that `reconcile` closes as things stand: those it has been asked to
    /// pause, and those whose task isn't running any more.
    #[must_use]
    pub fn own_segments_to_close(&self, device: &str) -> Vec<String> {
        let due = self.pause_requests_due(device);
        self.own_open_segments(device)
            .into_iter()
            .filter(|id| {
                self.segments.get(id).is_some_and(|s| {
                    let running = self
                        .tasks
                        .get(&s.task_id)
                        .is_some_and(|t| t.is_live() && t.state == TaskState::Running);
                    !running
                        || due
                            .iter()
                            .any(|d| d.segment_id == s.id || d.task_id == s.task_id)
                })
            })
            .collect()
    }

    /// Restores local invariants after a merge. Only the raw times of this device's own segments are ever altered.
    /// Returns true when something changed.
    pub fn reconcile(&mut self, ctx: &Ctx<'_>) -> bool {
        let mut changed = false;
        let closing = self.own_segments_to_close(ctx.device);
        // A pause asked for from another device: this device closes its own segment, at the moment
        // of the request or at once if that has passed the segment's own start.
        for due in self.pause_requests_due(ctx.device) {
            self.close_segment(&due.segment_id, due.at.min(ctx.now));
            self.set_state(
                ctx,
                &due.task_id,
                TaskState::Paused,
                Some(PauseReason::RemoteRequest),
            );
            self.audit(
                ctx,
                "task",
                &due.task_id,
                "pausedByRequest",
                "",
                serde_json::Value::Null,
                serde_json::json!({"segmentId": due.segment_id, "at": due.at}),
            );
            changed = true;
        }
        for seg_id in closing {
            // One asked to pause has just closed, at the moment that was asked.
            if self.segments.get(&seg_id).is_some_and(|s| s.end.is_none()) {
                self.close_segment(&seg_id, ctx.now);
                changed = true;
            }
        }
        let orphaned: Vec<String> = self
            .tasks
            .values()
            .filter(|t| t.state == TaskState::Running)
            .filter(|t| {
                !self
                    .segments
                    .values()
                    .any(|s| s.task_id == t.id && s.is_open())
            })
            .map(|t| t.id.clone())
            .collect();
        for id in orphaned {
            self.set_state(
                ctx,
                &id,
                TaskState::Paused,
                Some(PauseReason::SyncReconciled),
            );
            changed = true;
        }
        changed
    }

    /// Saves a shift version. Re-saving the same `effective_from` edits that version, while a later
    /// date adds a new one, so analysis of earlier dates keeps using the earlier version.
    pub fn save_shift(&mut self, ctx: &Ctx<'_>, input: &ShiftInput) -> Result<String, CoreError> {
        let shift_id = input
            .shift_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(new_id);
        let existing = self
            .shifts
            .values()
            .filter(|v| {
                !v.deleted && v.shift_id == shift_id && v.effective_from == input.effective_from
            })
            .max_by(|a, b| stamp_order(&a.stamp, &a.id, &b.stamp, &b.id))
            .cloned();
        let id = existing.as_ref().map_or_else(new_id, |v| v.id.clone());
        let stamp = existing
            .as_ref()
            .map_or_else(|| ctx.stamp(), |v| ctx.next(&v.stamp));
        let mut weekdays = input.weekdays.clone();
        weekdays.sort_unstable();
        weekdays.dedup();
        let version = ShiftVersion {
            id: id.clone(),
            shift_id: shift_id.clone(),
            effective_from: input.effective_from.clone(),
            name: input.name.trim().to_owned(),
            color: input.color.to_ascii_lowercase(),
            start: input.start.clone(),
            end: input.end.clone(),
            weekdays,
            zone: input.zone.clone(),
            break_minutes: input.break_minutes,
            retired: input.retired,
            deleted: false,
            stamp,
        };
        check_shift(&version)?;
        self.shifts.insert(id, version);
        Ok(shift_id)
    }

    /// Removes one version, so the version before it applies again. A shift keeps at least one.
    pub fn revert_shift_version(
        &mut self,
        ctx: &Ctx<'_>,
        version_id: &str,
    ) -> Result<(), CoreError> {
        let shift_id = self
            .shifts
            .get(version_id)
            .filter(|v| !v.deleted)
            .ok_or(CoreError::NotFound("shift version"))?
            .shift_id
            .clone();
        let live = self
            .shifts
            .values()
            .filter(|v| v.shift_id == shift_id && !v.deleted)
            .count();
        if live < 2 {
            return Err(CoreError::Conflict(
                "this is the shift's only version; delete the shift instead".into(),
            ));
        }
        if let Some(v) = self.shifts.get_mut(version_id) {
            v.deleted = true;
            v.stamp = ctx.next(&v.stamp);
        }
        Ok(())
    }

    /// Asks the device that owns a running task's open segment to pause it. Nothing of that device's
    /// is changed here: it closes its own segment when the request reaches it.
    pub fn request_remote_pause(
        &mut self,
        ctx: &Ctx<'_>,
        task_id: &str,
    ) -> Result<String, CoreError> {
        self.live_task(task_id)?;
        let segment_id = self
            .segments
            .values()
            .find(|s| s.task_id == task_id && s.is_open() && s.device_id != ctx.device)
            .map(|s| s.id.clone())
            .ok_or_else(|| {
                CoreError::Conflict("this task isn't running on another device".into())
            })?;
        if let Some(open) = self
            .pause_requests
            .values()
            .find(|q| q.segment_id == segment_id)
        {
            return Ok(open.id.clone());
        }
        let id = new_id();
        self.pause_requests.insert(
            id.clone(),
            PauseRequest {
                id: id.clone(),
                task_id: task_id.to_owned(),
                segment_id: segment_id.clone(),
                requested_by: ctx.device.to_owned(),
                at: ctx.now,
                stamp: ctx.stamp(),
            },
        );
        self.audit(
            ctx,
            "task",
            task_id,
            "requestPause",
            "",
            Value::Null,
            serde_json::json!({"segmentId": segment_id, "at": ctx.now}),
        );
        Ok(id)
    }

    /// Removes every version of a shift (a tombstone on each, so sync does not resurrect them).
    pub fn delete_shift(&mut self, ctx: &Ctx<'_>, shift_id: &str) -> Result<(), CoreError> {
        let mut found = false;
        for v in self
            .shifts
            .values_mut()
            .filter(|v| v.shift_id == shift_id && !v.deleted)
        {
            v.deleted = true;
            v.stamp = ctx.next(&v.stamp);
            found = true;
        }
        if found {
            Ok(())
        } else {
            Err(CoreError::NotFound("shift"))
        }
    }

    /// Adds a rate version. Never rewrites earlier earnings unless the user confirmed a backdated change.
    pub fn set_rate(&mut self, ctx: &Ctx<'_>, input: &RateInput) -> Result<(), CoreError> {
        self.live_project(&input.project_id)?;
        let from = match &input.effective_from {
            None => ctx.now,
            Some(raw) => Ts::parse(raw)
                .ok_or_else(|| CoreError::Validation("invalid effective date".into()))?,
        };
        check_chosen_date(from, "the price's start date")?;
        if from < ctx.now && !input.confirm_retroactive {
            return Err(CoreError::Conflict(
                "a backdated price changes past earnings and needs confirmation".into(),
            ));
        }
        let existing = self
            .rates
            .values()
            .filter(|r| !r.deleted && r.project_id == input.project_id && r.effective_from == from)
            .max_by(|a, b| stamp_order(&a.stamp, &a.id, &b.stamp, &b.id))
            .cloned();
        let id = existing.as_ref().map_or_else(new_id, |r| r.id.clone());
        let stamp = existing
            .as_ref()
            .map_or_else(|| ctx.stamp(), |r| ctx.next(&r.stamp));
        let version = RateVersion {
            id: id.clone(),
            project_id: input.project_id.clone(),
            effective_from: from,
            rate_cents: input.rate_cents,
            currency: input.currency.clone(),
            deleted: false,
            stamp,
        };
        check_rate(&version)?;
        self.rates.insert(id, version);
        Ok(())
    }

    /// Takes one price version away, so the one before it applies again. Taking away one that has already
    /// started changes past earnings, so it needs the same confirmation as a backdated price. A summary
    /// keeps the amounts it was made with. The version stays as a tombstone, so sync does not bring it back.
    pub fn delete_rate_version(
        &mut self,
        ctx: &Ctx<'_>,
        id: &str,
        confirm_retroactive: bool,
    ) -> Result<(), CoreError> {
        let v = self
            .rates
            .get_mut(id)
            .filter(|v| !v.deleted)
            .ok_or(CoreError::NotFound("price version"))?;
        if v.effective_from < ctx.now && !confirm_retroactive {
            return Err(CoreError::Conflict(
                "taking away a price that has started changes past earnings and needs confirmation"
                    .into(),
            ));
        }
        v.deleted = true;
        v.stamp = ctx.next(&v.stamp);
        let before = serde_json::json!({
            "projectId": v.project_id,
            "effectiveFrom": v.effective_from,
            "rateCents": v.rate_cents,
            "currency": v.currency,
        });
        self.audit(ctx, "price", id, "removed", "", before, Value::Null);
        Ok(())
    }

    /// Adds a rounding version. `today` is the current date in the zone the user is looking at.
    pub fn set_rounding(
        &mut self,
        ctx: &Ctx<'_>,
        input: &RoundingInput,
        today: &str,
    ) -> Result<(), CoreError> {
        check_date(&input.effective_from, "Effective date")?;
        check_date(today, "Today")?;
        if input.effective_from.as_str() < today && !input.confirm_retroactive {
            return Err(CoreError::Conflict(
                "a backdated increment changes past reported figures and needs confirmation".into(),
            ));
        }
        let project_id = input.project_id.clone().filter(|p| !p.is_empty());
        if let Some(p) = &project_id {
            self.live_project(p)?;
        }
        let existing = self
            .rounding
            .values()
            .filter(|r| {
                !r.deleted && r.project_id == project_id && r.effective_from == input.effective_from
            })
            .max_by(|a, b| stamp_order(&a.stamp, &a.id, &b.stamp, &b.id))
            .cloned();
        let id = existing.as_ref().map_or_else(new_id, |r| r.id.clone());
        let stamp = existing
            .as_ref()
            .map_or_else(|| ctx.stamp(), |r| ctx.next(&r.stamp));
        let version = RoundingVersion {
            id: id.clone(),
            project_id,
            effective_from: input.effective_from.clone(),
            increment_minutes: input.increment_minutes,
            method: input.method,
            deleted: false,
            stamp,
        };
        check_rounding(&version)?;
        self.rounding.insert(id, version);
        Ok(())
    }

    pub fn delete_rounding(&mut self, ctx: &Ctx<'_>, id: &str) -> Result<(), CoreError> {
        let v = self
            .rounding
            .get_mut(id)
            .ok_or(CoreError::NotFound("rounding version"))?;
        v.deleted = true;
        v.stamp = ctx.next(&v.stamp);
        Ok(())
    }

    pub fn set_setting(&mut self, ctx: &Ctx<'_>, key: &str, value: Value) -> Result<(), CoreError> {
        check_setting(key, &value)?;
        let stamp = self
            .settings
            .get(key)
            .map_or_else(|| ctx.stamp(), |e| ctx.next(&e.stamp));
        self.settings
            .insert(key.to_owned(), SettingEntry { value, stamp });
        Ok(())
    }
}

/// An edit removed the active subtask's item: no subtask is active now.
pub(crate) fn clear_missing_active(t: &mut Task, ctx: &Ctx<'_>) {
    let gone = t
        .active_subtask
        .as_ref()
        .is_some_and(|a| !subtasks::items(&t.description).iter().any(|i| i.id == *a));
    if gone {
        t.active_subtask = None;
        t.active_subtask_stamp = ctx.next(&t.active_subtask_stamp);
    }
}

/// What a cold start needs. Tags join the list as soon as any exist.
#[must_use]
pub fn cold_required(shared: &Shared) -> Vec<RequiredField> {
    let mut out = COLD_REQUIRED.to_vec();
    if shared.tags.values().any(|t| !t.deleted) {
        out.push(RequiredField::Tags);
    }
    out
}

/// Allow-list of replicated settings. `null` clears a value.
pub fn check_setting(key: &str, value: &Value) -> Result<(), CoreError> {
    let invalid = || CoreError::Validation(format!("invalid value for {key}"));
    match key {
        "myZone" | "clientZone" | "activeZone" => {
            if !value.is_null() {
                parse_zone(value.as_str().ok_or_else(invalid)?)?;
            }
        }
        "showBoth" => {
            if !value.is_boolean() {
                return Err(invalid());
            }
        }
        "clientWorkStart" | "clientWorkEnd" => {
            if !value.is_null() {
                check_hhmm(value.as_str().ok_or_else(invalid)?, key)?;
            }
        }
        "remindPastShift" => {
            if !value.is_boolean() {
                return Err(invalid());
            }
        }
        // Whole minutes. `null` or 0 turns the feature off.
        "idleMinutes" | "longRunMinutes" => {
            if !value.is_null() && !value.as_i64().is_some_and(|m| (0..=10_080).contains(&m)) {
                return Err(invalid());
            }
        }
        "dailyTargetHours" | "weeklyTargetHours" => {
            if !value.is_null() {
                clean_non_negative(value.as_f64().ok_or_else(invalid)?, key)?;
            }
        }
        // The price a new project starts with, and that "apply to projects with no price" gives them (1.5).
        // `{ "rateCents": 6000, "currency": "EUR" }`, or `null` for none. It is only ever copied into a
        // project's own price versions, never read as a fallback, so every version works out the same earnings.
        "defaultRate" => {
            if !value.is_null() {
                let obj = value.as_object().ok_or_else(invalid)?;
                if obj.keys().any(|k| k != "rateCents" && k != "currency") {
                    return Err(invalid());
                }
                let cents = obj
                    .get("rateCents")
                    .and_then(Value::as_i64)
                    .ok_or_else(invalid)?;
                if !(0..=crate::validate::MAX_RATE_CENTS).contains(&cents) {
                    return Err(CoreError::Validation(
                        "price per hour must be between 0 and 10000.00".into(),
                    ));
                }
                let currency = obj
                    .get("currency")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?;
                if currency != "EUR" && currency != "USD" {
                    return Err(CoreError::Validation("currency must be EUR or USD".into()));
                }
            }
        }
        _ => return Err(CoreError::Validation(format!("unknown setting: {key}"))),
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub const DEV: &str = "device-a";

    pub fn ctx(iso: &str) -> Ctx<'static> {
        Ctx::at(Ts::parse(iso).unwrap(), DEV)
    }

    pub fn project_input(name: &str) -> ProjectInput {
        ProjectInput {
            name: name.into(),
            color: "#336699".into(),
            billable: true,
            budget_hours: None,
            client_zone: None,
            billing_type: Default::default(),
            fixed_fee_cents: None,
            fee_currency: None,
        }
    }

    pub fn task_input(name: &str, project: &str) -> TaskInput {
        TaskInput {
            name: name.into(),
            project_id: project.into(),
            description: Value::Null,
            continued_from: None,
            tags: Vec::new(),
        }
    }

    fn base() -> (Shared, String, String) {
        let mut s = Shared::default();
        let c = ctx("2026-01-01T08:00:00Z");
        let p = s.create_project(&c, &project_input("Alpha")).unwrap();
        let t = s.create_task(&c, &task_input("Write", &p)).unwrap();
        (s, p, t)
    }

    fn state(s: &Shared, id: &str) -> TaskState {
        s.tasks[id].state
    }

    #[test]
    fn full_lifecycle_records_segments_in_utc() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        assert_eq!(state(&s, &t), TaskState::Running);
        s.pause(&ctx("2026-01-01T09:30:00Z"), &t).unwrap();
        assert_eq!(state(&s, &t), TaskState::Paused);
        s.resume(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T10:15:00Z"), &t).unwrap();
        assert_eq!(state(&s, &t), TaskState::Stopped);
        let mut segs: Vec<_> = s.segments.values().collect();
        segs.sort_by_key(|x| x.start);
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].start.iso(), "2026-01-01T09:00:00Z");
        assert_eq!(segs[0].end.unwrap().iso(), "2026-01-01T09:30:00Z");
        assert_eq!(segs[1].end.unwrap().iso(), "2026-01-01T10:15:00Z");
        let total: i64 = segs
            .iter()
            .map(|x| x.end.unwrap().secs() - x.start.secs())
            .sum();
        assert_eq!(total, 45 * 60);
    }

    #[test]
    fn illegal_transitions_are_rejected_and_change_nothing() {
        let (mut s, _, t) = base();
        let c = ctx("2026-01-01T09:00:00Z");
        assert!(matches!(
            s.pause(&c, &t),
            Err(CoreError::IllegalTransition { .. })
        ));
        assert!(matches!(
            s.resume(&c, &t),
            Err(CoreError::IllegalTransition { .. })
        ));
        assert!(matches!(
            s.stop(&c, &t),
            Err(CoreError::IllegalTransition { .. })
        ));
        s.start(&c, &t).unwrap();
        assert!(matches!(
            s.start(&c, &t),
            Err(CoreError::IllegalTransition { .. })
        ));
        assert!(matches!(
            s.resume(&c, &t),
            Err(CoreError::IllegalTransition { .. })
        ));
        s.pause(&c, &t).unwrap();
        assert!(matches!(
            s.pause(&c, &t),
            Err(CoreError::IllegalTransition { .. })
        ));
        assert!(matches!(
            s.start(&c, &t),
            Err(CoreError::IllegalTransition { .. })
        ));
        s.stop(&c, &t).unwrap();
        for r in [
            s.start(&c, &t).map(|_| ()),
            s.resume(&c, &t).map(|_| ()),
            s.pause(&c, &t),
            s.stop(&c, &t),
        ] {
            assert!(matches!(r, Err(CoreError::IllegalTransition { .. })));
        }
        assert_eq!(state(&s, &t), TaskState::Stopped);
        assert_eq!(s.segments.len(), 1);
    }

    #[test]
    fn stop_from_paused_adds_no_time() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T09:10:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T12:00:00Z"), &t).unwrap();
        let seg = s.segments.values().next().unwrap();
        assert_eq!(seg.end.unwrap().iso(), "2026-01-01T09:10:00Z");
        assert_eq!(
            s.tasks[&t].stopped_at.unwrap().iso(),
            "2026-01-01T12:00:00Z"
        );
    }

    #[test]
    fn auto_pause_when_another_task_starts() {
        let (mut s, p, a) = base();
        let c = ctx("2026-01-01T09:00:00Z");
        let b = s.create_task(&c, &task_input("Review", &p)).unwrap();
        s.start(&c, &a).unwrap();
        let out = s.start(&ctx("2026-01-01T09:20:00Z"), &b).unwrap();
        assert_eq!(out.auto_paused_task_id.as_deref(), Some(a.as_str()));
        assert_eq!(out.auto_paused_task_name.as_deref(), Some("Write"));
        assert_eq!(state(&s, &a), TaskState::Paused);
        assert_eq!(state(&s, &b), TaskState::Running);
        assert!(matches!(
            s.tasks[&a].pause_reason,
            Some(PauseReason::AutoPaused { .. })
        ));
        assert_eq!(s.segments.values().filter(|x| x.end.is_none()).count(), 1);
        let out = s.resume(&ctx("2026-01-01T09:30:00Z"), &a).unwrap();
        assert_eq!(out.auto_paused_task_id.as_deref(), Some(b.as_str()));
        assert_eq!(state(&s, &b), TaskState::Paused);
    }

    #[test]
    fn backend_validates_task_and_project() {
        let (mut s, p, _) = base();
        let c = ctx("2026-01-01T09:00:00Z");
        assert!(matches!(
            s.create_task(&c, &task_input("  ", &p)),
            Err(CoreError::Validation(_))
        ));
        assert!(matches!(
            s.create_task(&c, &task_input("x", "")),
            Err(CoreError::Validation(_))
        ));
        assert!(matches!(
            s.create_task(&c, &task_input("x", "nope")),
            Err(CoreError::NotFound(_))
        ));
        assert!(matches!(
            s.create_project(&c, &project_input("alpha ")),
            Err(CoreError::Conflict(_))
        ));
        let mut bad_color = project_input("Beta");
        bad_color.color = "blue".into();
        assert!(s.create_project(&c, &bad_color).is_err());
        let mut img = task_input("x", &p);
        img.description = json!({"type":"doc","content":[{"type":"image"}]});
        assert!(s.create_task(&c, &img).is_err());
    }

    #[test]
    fn start_is_refused_when_file_has_blank_name_or_missing_project() {
        let (mut s, _, t) = base();
        let c = ctx("2026-01-01T09:00:00Z");
        s.tasks.get_mut(&t).unwrap().name = " ".into();
        assert!(matches!(s.start(&c, &t), Err(CoreError::Validation(_))));
        s.tasks.get_mut(&t).unwrap().name = "ok".into();
        s.tasks.get_mut(&t).unwrap().project_id = "gone".into();
        assert!(matches!(s.start(&c, &t), Err(CoreError::Validation(_))));
        assert!(s.segments.is_empty());
    }

    #[test]
    fn project_with_tasks_archives_instead_of_deleting() {
        let (mut s, p, t) = base();
        let c = ctx("2026-01-01T09:00:00Z");
        assert!(matches!(
            s.delete_project(&c, &p),
            Err(CoreError::Conflict(_))
        ));
        s.start(&c, &t).unwrap();
        assert!(s.set_project_archived(&c, &p, true).is_err());
        s.pause(&c, &t).unwrap();
        s.set_project_archived(&c, &p, true).unwrap();
        assert!(matches!(s.resume(&c, &t), Err(CoreError::Validation(_))));
        let empty = s.create_project(&c, &project_input("Empty")).unwrap();
        s.delete_project(&c, &empty).unwrap();
        assert!(s.projects[&empty].deleted);
        s.create_project(&c, &project_input("Empty")).unwrap();
    }

    #[test]
    fn a_patch_changes_only_the_fields_it_names() {
        let (mut s, _, t) = base();
        let c = ctx("2026-01-02T09:00:00Z");
        let before = s.tasks[&t].clone();
        let keep_name = TaskPatch {
            description: Some(Value::Null),
            ..TaskPatch::default()
        };
        s.patch_task(&c, &t, &keep_name, &TaskExpected::default())
            .unwrap();
        let after = &s.tasks[&t];
        assert_eq!(after.description, Value::Null);
        assert_eq!(
            after.name_stamp, before.name_stamp,
            "untouched field keeps its clock"
        );
        assert_eq!(after.project_stamp, before.project_stamp);
        let blank = TaskPatch {
            name: Some("  ".into()),
            ..TaskPatch::default()
        };
        assert!(
            s.patch_task(&c, &t, &blank, &TaskExpected::default())
                .is_err()
        );
        assert_eq!(s.tasks[&t].name, "Write");
        let parsed: TaskPatch = serde_json::from_str(r#"{"name":"N"}"#).unwrap();
        assert_eq!(
            parsed.description, None,
            "a missing description is left alone"
        );
        let parsed: TaskPatch = serde_json::from_str(r#"{"description":null}"#).unwrap();
        assert_eq!(parsed.description, Some(Value::Null), "null clears it");
    }

    /// The same table runs against the IPC mock, in src/mocks/patchTaskParity.test.ts.
    #[test]
    fn patch_task_follows_the_table_it_shares_with_the_mock() {
        const TABLE: &str = include_str!("../../../../fixtures/patch-task-parity.json");
        let c = ctx("2026-01-02T09:00:00Z");
        let (mut s, a, t) = base();
        s.seed_tags();
        let project =
            |s: &mut Shared, name: &str| s.create_project(&c, &project_input(name)).unwrap();
        let (b, other) = (project(&mut s, "B"), project(&mut s, "C"));
        let archived = project(&mut s, "Archived");
        s.projects.get_mut(&archived).unwrap().archived = true;
        let table = TABLE
            .replace("@ARCHIVED", &archived)
            .replace("@A", &a)
            .replace("@B", &b)
            .replace("@C", &other);
        let table: Value = serde_json::from_str(&table).unwrap();
        let stored = &table["stored"];
        {
            let task = s.tasks.get_mut(&t).unwrap();
            task.name = stored["name"].as_str().unwrap().to_owned();
            task.description = stored["description"].clone();
            task.tags = serde_json::from_value(stored["tags"].clone()).unwrap();
        }
        let holds = |task: &Task, field: &str, want: &Value| match field {
            "name" => task.name == want.as_str().unwrap(),
            "projectId" => task.project_id == want.as_str().unwrap(),
            "description" => task.description == *want,
            "tags" => serde_json::to_value(&task.tags).unwrap() == *want,
            other => panic!("unknown field {other}"),
        };
        for case in table["cases"].as_array().unwrap() {
            let what = case["name"].as_str().unwrap();
            let mut s = s.clone();
            let patch: TaskPatch = serde_json::from_value(case["patch"].clone()).unwrap();
            let expected: TaskExpected = case
                .get("expected")
                .map_or_else(TaskExpected::default, |e| {
                    serde_json::from_value(e.clone()).unwrap()
                });
            match s.patch_task(&c, &t, &patch, &expected) {
                Ok(out) => {
                    assert!(case.get("error").is_none(), "{what}: should have failed");
                    let conflicts = serde_json::to_value(&out.conflicts).unwrap();
                    let want = case.get("conflicts").cloned().unwrap_or(json!([]));
                    assert_eq!(conflicts, want, "{what}");
                }
                Err(e) => assert_eq!(json!(e.code()), case["error"], "{what}: {e}"),
            }
            for (field, want) in case["after"].as_object().unwrap() {
                assert!(holds(&s.tasks[&t], field, want), "{what}: {field}");
            }
        }
    }

    fn cas_doc(text: &str) -> Value {
        json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]})
    }

    #[test]
    fn a_patch_with_a_stale_expected_value_is_refused_field_by_field() {
        let (mut s, p, t) = base();
        s.seed_tags();
        let other = s
            .create_project(&ctx("2026-01-01T09:00:00Z"), &project_input("Other"))
            .unwrap();
        let c = ctx("2026-01-02T09:00:00Z");
        s.tasks.get_mut(&t).unwrap().name = "Newer name".into();
        s.tasks.get_mut(&t).unwrap().description = cas_doc("Newer text");
        let before = s.tasks[&t].clone();
        let out = s
            .patch_task(
                &c,
                &t,
                &TaskPatch {
                    name: Some("Mine".into()),
                    project_id: Some(other.clone()),
                    description: Some(cas_doc("My words")),
                    tags: Some(vec!["tag-admin".into()]),
                },
                &TaskExpected {
                    name: Some("Write".into()),
                    project_id: Some(p.clone()),
                    description: Some(before.description.clone()),
                    tags: Some(before.tags.clone()),
                },
            )
            .unwrap();
        assert_eq!(out.conflicts, vec![TaskField::Name]);
        assert_eq!(out.stored.name, "Newer name");
        let after = &s.tasks[&t];
        assert_eq!(after.name, "Newer name");
        assert_eq!(after.name_stamp, before.name_stamp, "refused: no new clock");
        assert_eq!(after.project_id, other, "the rest of the patch still goes");
        assert_eq!(after.description, cas_doc("My words"));
        assert_eq!(after.tags, vec!["tag-admin".to_owned()]);
        assert_eq!(out.stored.project_id, other);
        assert_eq!(out.stored.description, cas_doc("My words"));
    }

    #[test]
    fn every_field_can_be_refused_and_gives_back_what_is_stored() {
        let (mut s, p, t) = base();
        s.seed_tags();
        let other = s
            .create_project(&ctx("2026-01-01T09:00:00Z"), &project_input("Other"))
            .unwrap();
        let third = s
            .create_project(&ctx("2026-01-01T09:00:00Z"), &project_input("Third"))
            .unwrap();
        let c = ctx("2026-01-02T09:00:00Z");
        let t0 = s.tasks[&t].clone();
        {
            let task = s.tasks.get_mut(&t).unwrap();
            task.name = "Newer".into();
            task.project_id.clone_from(&other);
            task.description = cas_doc("Newer text");
            task.tags = vec!["tag-concept".into()];
        }
        let before = s.tasks[&t].clone();
        let out = s
            .patch_task(
                &c,
                &t,
                &TaskPatch {
                    name: Some("Mine".into()),
                    project_id: Some(third),
                    description: Some(cas_doc("Mine")),
                    tags: Some(vec!["tag-admin".into()]),
                },
                &TaskExpected {
                    name: Some(t0.name),
                    project_id: Some(p),
                    description: Some(t0.description),
                    tags: Some(t0.tags),
                },
            )
            .unwrap();
        assert_eq!(
            out.conflicts,
            vec![
                TaskField::Name,
                TaskField::Project,
                TaskField::Description,
                TaskField::Tags
            ]
        );
        assert_eq!(s.tasks[&t], before, "nothing moved, not even a clock");
        assert_eq!(out.stored.name, "Newer");
        assert_eq!(out.stored.project_id, other);
        assert_eq!(out.stored.description, cas_doc("Newer text"));
        assert_eq!(out.stored.tags, vec!["tag-concept".to_owned()]);
    }

    #[test]
    fn a_stored_value_equal_to_what_is_being_saved_is_success() {
        let (mut s, p, t) = base();
        s.seed_tags();
        let other = s
            .create_project(&ctx("2026-01-01T09:00:00Z"), &project_input("Other"))
            .unwrap();
        let c = ctx("2026-01-02T09:00:00Z");
        {
            let task = s.tasks.get_mut(&t).unwrap();
            task.name = "Same".into();
            task.project_id.clone_from(&other);
            task.description = cas_doc("Same text");
            task.tags = vec!["tag-admin".into(), "tag-concept".into()];
        }
        let before = s.tasks[&t].clone();
        let out = s
            .patch_task(
                &c,
                &t,
                &TaskPatch {
                    name: Some("  Same ".into()),
                    project_id: Some(other),
                    description: Some(cas_doc("Same text")),
                    tags: Some(vec!["tag-concept".into(), "tag-admin".into()]),
                },
                &TaskExpected {
                    name: Some("Old".into()),
                    project_id: Some(p),
                    description: Some(cas_doc("Old")),
                    tags: Some(Vec::new()),
                },
            )
            .unwrap();
        assert_eq!(out.conflicts, Vec::new());
        assert_eq!(s.tasks[&t].name_stamp, before.name_stamp);
        assert_eq!(s.tasks[&t].description_stamp, before.description_stamp);
    }

    #[test]
    fn a_list_saved_without_ids_equals_the_stored_one_that_has_them() {
        let (mut s, _, t) = base();
        let c = ctx("2026-01-02T09:00:00Z");
        let list = |id: Option<&str>| json!({"type":"doc","content":[{"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":false,"subtaskId":id},"content":[{"type":"paragraph","content":[{"type":"text","text":"One"}]}]}]}]});
        s.tasks.get_mut(&t).unwrap().description = list(Some("st-1"));
        let out = s
            .patch_task(
                &c,
                &t,
                &TaskPatch {
                    description: Some(list(None)),
                    ..TaskPatch::default()
                },
                &TaskExpected {
                    description: Some(cas_doc("Old")),
                    ..TaskExpected::default()
                },
            )
            .unwrap();
        assert_eq!(out.conflicts, Vec::new());
        assert_eq!(out.stored.description, list(Some("st-1")));
    }

    #[test]
    fn edits_to_other_fields_and_a_heartbeat_never_conflict() {
        let (mut s, _, t) = base();
        let start = ctx("2026-01-01T10:00:00Z");
        s.start(&start, &t).unwrap();
        // What the editor showed when it opened.
        let shown = s.tasks[&t].description.clone();
        s.tasks.get_mut(&t).unwrap().name = "Renamed elsewhere".into();
        s.tasks.get_mut(&t).unwrap().tags = vec!["tag-admin".into()];
        let out = s
            .patch_task(
                &ctx("2026-01-01T10:05:00Z"),
                &t,
                &TaskPatch {
                    description: Some(cas_doc("My words")),
                    ..TaskPatch::default()
                },
                &TaskExpected {
                    description: Some(shown),
                    ..TaskExpected::default()
                },
            )
            .unwrap();
        assert_eq!(out.conflicts, Vec::new());
        assert_eq!(s.tasks[&t].description, cas_doc("My words"));
        assert_eq!(s.tasks[&t].state, TaskState::Running);
        assert_eq!(s.tasks[&t].name, "Renamed elsewhere");
        assert_eq!(out.stored.name, "Renamed elsewhere");
    }

    #[test]
    fn an_expected_value_can_be_no_description_at_all() {
        let (mut s, _, t) = base();
        let c = ctx("2026-01-02T09:00:00Z");
        s.tasks.get_mut(&t).unwrap().description = Value::Null;
        let parsed: TaskExpected = serde_json::from_str(r#"{"description":null}"#).unwrap();
        assert_eq!(parsed.description, Some(Value::Null));
        let patch = TaskPatch {
            description: Some(cas_doc("Mine")),
            ..TaskPatch::default()
        };
        assert_eq!(
            s.patch_task(&c, &t, &patch, &parsed).unwrap().conflicts,
            Vec::new()
        );
        assert_eq!(
            s.patch_task(
                &c,
                &t,
                &TaskPatch {
                    description: Some(cas_doc("Later")),
                    ..TaskPatch::default()
                },
                &parsed
            )
            .unwrap()
            .conflicts,
            vec![TaskField::Description]
        );
    }

    #[test]
    fn a_refused_value_is_not_validated_but_one_that_goes_is() {
        let (mut s, _, t) = base();
        let c = ctx("2026-01-02T09:00:00Z");
        // A task can never become nameless, with or without an expected value.
        let blank = TaskPatch {
            name: Some("   ".into()),
            ..TaskPatch::default()
        };
        assert!(
            s.patch_task(
                &c,
                &t,
                &blank,
                &TaskExpected {
                    name: Some("Write".into()),
                    ..TaskExpected::default()
                }
            )
            .is_err()
        );
        assert_eq!(s.tasks[&t].name, "Write");
        let out = s
            .patch_task(
                &c,
                &t,
                &blank,
                &TaskExpected {
                    name: Some("Older".into()),
                    ..TaskExpected::default()
                },
            )
            .unwrap();
        assert_eq!(out.conflicts, vec![TaskField::Name]);
        assert_eq!(s.tasks[&t].name, "Write");
        // Nor unassigned: an unknown project is refused when it would go.
        let nowhere = TaskPatch {
            project_id: Some("no-such-project".into()),
            ..TaskPatch::default()
        };
        assert!(
            s.patch_task(&c, &t, &nowhere, &TaskExpected::default())
                .is_err()
        );
    }

    #[test]
    fn a_missing_expected_value_keeps_the_last_writer_behaviour() {
        let (mut s, _, t) = base();
        let c = ctx("2026-01-02T09:00:00Z");
        s.tasks.get_mut(&t).unwrap().description = cas_doc("Newer text");
        let out = s
            .patch_task(
                &c,
                &t,
                &TaskPatch {
                    description: Some(cas_doc("Mine")),
                    ..TaskPatch::default()
                },
                &TaskExpected::default(),
            )
            .unwrap();
        assert_eq!(out.conflicts, Vec::new());
        assert_eq!(s.tasks[&t].description, cas_doc("Mine"));
    }

    #[test]
    fn stopped_task_stays_editable() {
        let (mut s, p, t) = base();
        let c = ctx("2026-01-01T09:00:00Z");
        s.start(&c, &t).unwrap();
        s.stop(&c, &t).unwrap();
        s.update_task(&c, &t, &task_input("Renamed", &p)).unwrap();
        assert_eq!(s.tasks[&t].name, "Renamed");
        assert!(s.update_task(&c, &t, &task_input("", &p)).is_err());
    }

    #[test]
    fn clock_going_backwards_never_gives_negative_durations() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        let seg = s.segments.values().next().unwrap();
        assert_eq!(seg.end, Some(seg.start));
        s.resume(&ctx("2026-01-01T08:00:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T07:00:00Z"), &t).unwrap();
        for x in s.segments.values() {
            assert!(x.end.unwrap() >= x.start);
        }
        // The state edit still beats the version it was based on despite the earlier clock.
        assert!(s.tasks[&t].state_stamp.at > Ts::parse("2026-01-01T10:00:00Z").unwrap());
    }

    #[test]
    fn r4_a_new_segment_starts_at_the_time_on_the_clock_whatever_the_last_one_ended_at() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T10:30:00Z"), &t).unwrap();
        s.resume(&ctx("2026-01-01T09:10:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T09:50:00Z"), &t).unwrap();
        let mut times: Vec<_> = s
            .segments
            .values()
            .map(|x| (x.start.iso(), x.end.unwrap().iso()))
            .collect();
        times.sort();
        assert_eq!(
            times,
            vec![
                (
                    "2026-01-01T09:10:00Z".to_owned(),
                    "2026-01-01T09:50:00Z".to_owned()
                ),
                (
                    "2026-01-01T10:00:00Z".to_owned(),
                    "2026-01-01T10:30:00Z".to_owned()
                ),
            ]
        );
    }

    #[test]
    fn remote_segment_is_not_altered() {
        let (mut s, _, t) = base();
        s.start(
            &Ctx::at(Ts::parse("2026-01-01T09:00:00Z").unwrap(), "device-b"),
            &t,
        )
        .unwrap();
        let c = ctx("2026-01-01T09:10:00Z");
        assert!(matches!(
            s.pause(&c, &t),
            Err(CoreError::RunningElsewhere(_))
        ));
        s.stop(&c, &t).unwrap();
        assert!(s.segments.values().next().unwrap().end.is_none());
        assert_eq!(state(&s, &t), TaskState::Stopped);
    }

    #[test]
    fn editing_leaves_segments_and_state_alone_in_every_state() {
        let (mut s, p, t) = base();
        let c = ctx("2026-01-01T09:00:00Z");
        s.update_task(&c, &t, &task_input("Draft edit", &p))
            .unwrap();
        s.start(&c, &t).unwrap();
        let open = s.segments.clone();
        s.update_task(
            &ctx("2026-01-01T09:30:00Z"),
            &t,
            &task_input("Running edit", &p),
        )
        .unwrap();
        assert_eq!(s.segments, open);
        assert_eq!(state(&s, &t), TaskState::Running);
        s.pause(&c, &t).unwrap();
        s.update_task(&c, &t, &task_input("Paused edit", &p))
            .unwrap();
        assert_eq!(state(&s, &t), TaskState::Paused);
        s.stop(&c, &t).unwrap();
        let closed = s.segments.clone();
        let mut described = task_input("Stopped edit", &p);
        described.description = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]});
        s.update_task(&c, &t, &described).unwrap();
        assert_eq!(s.segments, closed);
        assert_eq!(state(&s, &t), TaskState::Stopped);
        assert_eq!(s.tasks[&t].name, "Stopped edit");
        // The description can be cleared after start, and a blank name is refused.
        s.update_task(&c, &t, &task_input("Stopped edit", &p))
            .unwrap();
        assert!(s.tasks[&t].description.is_null());
        assert!(s.update_task(&c, &t, &task_input("  ", &p)).is_err());
        assert_eq!(s.tasks[&t].name, "Stopped edit");
    }

    #[test]
    fn only_changed_fields_get_a_new_clock() {
        let (mut s, p, t) = base();
        let before = s.tasks[&t].clone();
        let mut edit = task_input("Write", &p);
        edit.description = json!({"type":"doc","content":[]});
        s.update_task(&ctx("2026-01-01T10:00:00Z"), &t, &edit)
            .unwrap();
        let after = &s.tasks[&t];
        assert_eq!(after.name_stamp, before.name_stamp);
        assert_eq!(after.project_stamp, before.project_stamp);
        assert_ne!(after.description_stamp, before.description_stamp);
    }

    #[test]
    fn r10_only_the_groups_an_edit_changes_get_a_new_clock() {
        let (mut s, p, _) = base();
        let made = s.projects[&p].clone();
        assert_eq!(made.identity_stamp.as_ref(), Some(&made.stamp));
        assert_eq!(made.billing_stamp.as_ref(), Some(&made.stamp));
        assert_eq!(made.budget_stamp.as_ref(), Some(&made.stamp));
        assert_eq!(made.archive_stamp.as_ref(), Some(&made.stamp));
        let c = ctx("2026-01-01T10:00:00Z");
        let mut edit = project_input(&made.name);
        edit.budget_hours = Some(40.0);
        s.update_project(&c, &p, &edit).unwrap();
        let after = s.projects[&p].clone();
        assert_eq!(after.budget_hours, Some(40.0));
        assert_eq!(after.budget_stamp, Some(c.stamp()));
        assert_eq!(after.stamp, c.stamp());
        assert_eq!(after.identity_stamp, made.identity_stamp);
        assert_eq!(after.billing_stamp, made.billing_stamp);
        assert_eq!(after.archive_stamp, made.archive_stamp);
        // Each of the others in turn.
        let c = ctx("2026-01-01T11:00:00Z");
        edit.name = "Renamed".into();
        s.update_project(&c, &p, &edit).unwrap();
        let renamed = s.projects[&p].clone();
        assert_eq!(renamed.identity_stamp, Some(c.stamp()));
        assert_eq!(renamed.budget_stamp, after.budget_stamp);
        let c = ctx("2026-01-01T12:00:00Z");
        edit.billing_type = BillingType::FixedFee;
        edit.fixed_fee_cents = Some(500_000);
        edit.fee_currency = Some("EUR".into());
        s.update_project(&c, &p, &edit).unwrap();
        assert_eq!(s.projects[&p].billing_stamp, Some(c.stamp()));
        assert_eq!(s.projects[&p].identity_stamp, renamed.identity_stamp);
        let c = ctx("2026-01-01T13:00:00Z");
        s.set_project_archived(&c, &p, true).unwrap();
        assert_eq!(s.projects[&p].archive_stamp, Some(c.stamp()));
        assert_eq!(s.projects[&p].stamp, c.stamp());
        assert_eq!(s.projects[&p].identity_stamp, renamed.identity_stamp);
    }

    /// With no clocks written out, the rename here would make the fee it never touched look as new as itself.
    #[test]
    fn r10_editing_a_record_from_an_older_file_leaves_its_other_groups_as_old_as_they_were() {
        let (mut s, p, _) = base();
        let older = s.projects.get_mut(&p).unwrap();
        older.identity_stamp = None;
        older.billing_stamp = None;
        older.budget_stamp = None;
        older.archive_stamp = None;
        let stamp_then = older.stamp.clone();
        let name = older.name.clone();
        let mut there = s.clone();
        let mut fee = project_input(&name);
        fee.billing_type = BillingType::FixedFee;
        fee.fixed_fee_cents = Some(500_000);
        fee.fee_currency = Some("EUR".into());
        there
            .update_project(
                &Ctx::at(Ts::parse("2026-01-01T10:00:00Z").unwrap(), "device-b"),
                &p,
                &fee,
            )
            .unwrap();
        s.update_project(
            &ctx("2026-01-01T11:00:00Z"),
            &p,
            &project_input("Renamed here"),
        )
        .unwrap();
        assert_eq!(s.projects[&p].billing_stamp.as_ref(), Some(&stamp_then));
        for m in [
            crate::merge::merge(&s, &there),
            crate::merge::merge(&there, &s),
        ] {
            assert_eq!(m.projects[&p].name, "Renamed here");
            assert_eq!(m.projects[&p].fixed_fee_cents, Some(500_000));
        }
    }

    #[test]
    fn real_text_is_needed_for_a_description_to_count() {
        assert!(!doc_has_text(&Value::Null));
        assert!(!doc_has_text(
            &json!({"type":"doc","content":[{"type":"paragraph"}]})
        ));
        assert!(!doc_has_text(
            &json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"  \n "}]}]})
        ));
        assert!(!doc_has_text(
            &json!({"type":"doc","content":[{"type":"orderedList","content":[{"type":"listItem","content":[{"type":"paragraph"}]}]}]})
        ));
        assert!(doc_has_text(
            &json!({"type":"doc","content":[{"type":"orderedList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"a"}]}]}]}]})
        ));
    }

    #[test]
    fn a_clock_ahead_on_another_device_does_not_swallow_work_here() {
        let (mut s, _, t) = base();
        let b = |iso: &str| Ctx::at(Ts::parse(iso).unwrap(), "device-b");
        s.start(&b("2026-01-01T09:00:00Z"), &t).unwrap();
        s.pause(&b("2026-01-01T09:10:00Z"), &t).unwrap();
        s.resume(&ctx("2026-01-01T09:01:00Z"), &t).unwrap();
        let mine = s.segments.values().find(|x| x.device_id == DEV).unwrap();
        assert_eq!(mine.start.iso(), "2026-01-01T09:01:00Z");
    }

    #[test]
    fn shift_versions_are_date_effective() {
        let mut s = Shared::default();
        let c = ctx("2026-01-01T09:00:00Z");
        let input = ShiftInput {
            shift_id: None,
            effective_from: "2026-01-01".into(),
            name: "Night".into(),
            color: "#123456".into(),
            start: "22:00".into(),
            end: "06:00".into(),
            weekdays: vec![1, 2, 2, 3],
            zone: "Europe/Lisbon".into(),
            break_minutes: 30,
            retired: false,
        };
        let id = s.save_shift(&c, &input).unwrap();
        let mut later = input.clone();
        later.shift_id = Some(id.clone());
        later.effective_from = "2026-06-01".into();
        later.start = "21:00".into();
        s.save_shift(&c, &later).unwrap();
        assert_eq!(s.shifts.len(), 2);
        let first = s
            .shifts
            .values()
            .find(|v| v.effective_from == "2026-01-01")
            .unwrap();
        assert_eq!(first.start, "22:00");
        assert_eq!(first.weekdays, vec![1, 2, 3]);
        // Saving the same date edits that version in place.
        later.start = "20:00".into();
        s.save_shift(&c, &later).unwrap();
        assert_eq!(s.shifts.len(), 2);
        let mut bad = input.clone();
        bad.start = "25:00".into();
        assert!(s.save_shift(&c, &bad).is_err());
        s.delete_shift(&c, &id).unwrap();
        assert!(s.shifts.values().all(|v| v.deleted));
    }

    #[test]
    fn settings_are_allow_listed() {
        let mut s = Shared::default();
        let c = ctx("2026-01-01T09:00:00Z");
        s.set_setting(&c, "clientZone", json!("America/Chicago"))
            .unwrap();
        assert!(s.set_setting(&c, "clientZone", json!("Nope/Zone")).is_err());
        assert!(s.set_setting(&c, "evil", json!(1)).is_err());
        assert!(s.set_setting(&c, "dailyTargetHours", json!(-1)).is_err());
        s.set_setting(&c, "dailyTargetHours", Value::Null).unwrap();
    }

    #[test]
    fn a_default_rate_is_a_price_and_a_currency_or_nothing() {
        let (mut s, _, _) = base();
        let c = ctx("2026-01-01T00:00:00Z");
        s.set_setting(
            &c,
            "defaultRate",
            json!({"rateCents": 6000, "currency": "EUR"}),
        )
        .unwrap();
        s.set_setting(
            &c,
            "defaultRate",
            json!({"rateCents": 0, "currency": "USD"}),
        )
        .unwrap();
        s.set_setting(&c, "defaultRate", Value::Null).unwrap();
        for bad in [
            json!({"rateCents": -1, "currency": "EUR"}),
            json!({"rateCents": 1_000_001, "currency": "EUR"}),
            json!({"rateCents": 60.5, "currency": "EUR"}),
            json!({"rateCents": 6000, "currency": "GBP"}),
            json!({"rateCents": 6000}),
            json!({"rateCents": 6000, "currency": "EUR", "extra": 1}),
            json!(6000),
        ] {
            assert!(
                s.set_setting(&c, "defaultRate", bad.clone()).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn nothing_can_be_done_to_a_task_deleted_with_its_time() {
        use crate::adjust::{CorrectionInput, ManualEntryInput, PauseInput};
        use crate::model::{GapDecision, GapKind};
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        let seg = s.segments.keys().next().unwrap().clone();
        let c = ctx("2026-01-01T11:00:00Z");
        let (start, end) = (Ts::parse("2026-01-01T09:00:00Z").unwrap(), c.now);
        let gap = s
            .add_gap(
                &c,
                &seg,
                start,
                Ts::parse("2026-01-01T09:10:00Z").unwrap(),
                GapKind::Idle,
            )
            .unwrap();
        let pause = s
            .mark_billable_pause(
                &c,
                &PauseInput {
                    task_id: t.clone(),
                    start: Ts::parse("2026-01-01T10:00:00Z").unwrap(),
                    end,
                    note: String::new(),
                },
            )
            .unwrap();
        s.delete_task(&c, &t).unwrap();
        let p = s.tasks[&t].project_id.clone();
        let mut gone = vec![
            s.start(&c, &t).map(drop),
            s.resume(&c, &t).map(drop),
            s.pause(&c, &t),
            s.stop(&c, &t),
            s.update_task(&c, &t, &task_input("New", &p)),
            s.patch_task(&c, &t, &TaskPatch::default(), &TaskExpected::default())
                .map(drop),
            s.delete_draft(&c, &t),
            s.delete_task(&c, &t),
            s.set_active_subtask(&c, &t, None),
            s.request_remote_pause(&c, &t).map(drop),
            s.decide_gap(&c, &gap, GapDecision::Keep),
            s.unmark_billable_pause(&c, &pause),
        ];
        gone.push(
            s.add_manual_entry(
                &c,
                &ManualEntryInput {
                    task_id: t.clone(),
                    start,
                    end,
                    reason: String::new(),
                    subtask_id: None,
                    allow_overlap: true,
                },
            )
            .map(drop),
        );
        gone.push(
            s.mark_billable_pause(
                &c,
                &PauseInput {
                    task_id: t.clone(),
                    start,
                    end,
                    note: String::new(),
                },
            )
            .map(drop),
        );
        gone.push(s.correct_segment(
            &c,
            &CorrectionInput {
                segment_id: seg.clone(),
                start,
                end,
                reason: String::new(),
                allow_overlap: true,
            },
        ));
        gone.push(s.void_segment(&c, &seg, ""));
        gone.push(s.restore_segment(&c, &seg, ""));
        gone.push(
            s.create_task(
                &c,
                &TaskInput {
                    continued_from: Some(t.clone()),
                    ..task_input("Next", &p)
                },
            )
            .map(drop),
        );
        for (i, outcome) in gone.into_iter().enumerate() {
            assert!(
                matches!(outcome, Err(CoreError::NotFound("task"))),
                "step {i}: {outcome:?}"
            );
        }
    }

    #[test]
    fn deleting_a_task_beats_the_clock_it_is_stamped_against() {
        let (mut s, _, t) = base();
        let stamp = s.tasks[&t].deleted_stamp.clone();
        // A clock set back: the delete still outranks what it was based on.
        s.delete_task(&ctx("2020-01-01T00:00:00Z"), &t).unwrap();
        let task = &s.tasks[&t];
        assert!(task.deleted_stamp.at > stamp.at);
        assert_eq!(task.discarded.as_ref(), Some(&task.deleted_stamp));
    }

    #[test]
    fn r1_a_price_date_no_reader_would_take_is_refused_when_it_is_entered() {
        let (mut s, p, _) = base();
        let c = ctx("2026-03-02T09:00:00Z");
        let rate = |raw: &str| RateInput {
            project_id: p.clone(),
            rate_cents: Some(5000),
            currency: "EUR".into(),
            effective_from: Some(raw.to_owned()),
            confirm_retroactive: true,
        };
        for raw in [
            "2206-03-02T00:00:00Z",
            "2100-01-01T00:00:01Z",
            "1999-12-31T23:59:59Z",
            "0026-01-01T00:00:00Z",
        ] {
            let e = s.set_rate(&c, &rate(raw)).unwrap_err();
            assert_eq!(e.code(), "validation", "{raw}");
            assert!(e.to_string().contains("2000-01-01"), "{raw}: {e}");
        }
        assert!(s.rates.is_empty());
        // Both ends of the range are open to a price, and to the reader: the same bound decides.
        for raw in ["2100-01-01T00:00:00Z", "2000-01-01T00:00:00Z"] {
            s.set_rate(&c, &rate(raw)).unwrap();
        }
        assert_eq!(s.rates.len(), 2);
        crate::validate::check_shared(&s, c.now).unwrap();
    }

    #[test]
    fn r3_a_patch_ids_would_take_past_the_limit_is_refused_before_it_is_stored() {
        let (mut s, _, t) = base();
        let c = ctx("2026-03-02T09:00:00Z");
        let item = json!({"type":"taskItem","attrs":{"checked":false},"content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]});
        let count = (500 * 1024) / item.to_string().len();
        let list =
            json!({"type":"doc","content":[{"type":"taskList","content": vec![item; count]}]});
        check_description(&list).unwrap();
        let before = s.tasks[&t].description.clone();
        let patch = TaskPatch {
            description: Some(list),
            ..TaskPatch::default()
        };
        let got = s.patch_task(&c, &t, &patch, &TaskExpected::default());
        let e = got.expect_err("too large with its ids");
        assert!(e.to_string().contains("too large"), "{e}");
        assert_eq!(s.tasks[&t].description, before);
    }

    #[test]
    fn the_segments_reconcile_will_close_are_the_ones_it_closes() {
        let mut s = Shared::default();
        let c = ctx("2026-03-02T09:00:00Z");
        let p = s.create_project(&c, &project_input("P")).unwrap();
        let running = |name: &str, s: &mut Shared| {
            let t = s.create_task(&c, &task_input(name, &p)).unwrap();
            s.tasks.get_mut(&t).unwrap().state = TaskState::Running;
            s.open_segment(&c, &t);
            t
        };
        let (keep, asked, stopped, paused, gone) = (
            running("Keep", &mut s),
            running("Asked", &mut s),
            running("Stopped", &mut s),
            running("Paused", &mut s),
            running("Gone", &mut s),
        );
        let seg_of = |s: &Shared, t: &str| {
            s.segments
                .values()
                .find(|x| x.task_id == t)
                .unwrap()
                .id
                .clone()
        };
        let asked_seg = seg_of(&s, &asked);
        // A second one on the same task, which stops running when the first is asked to pause.
        s.open_segment(&c, &asked);
        s.pause_requests.insert(
            "q".into(),
            PauseRequest {
                id: "q".into(),
                task_id: asked.clone(),
                segment_id: asked_seg,
                requested_by: "other".into(),
                at: c.now,
                stamp: c.stamp(),
            },
        );
        s.tasks.get_mut(&stopped).unwrap().state = TaskState::Stopped;
        s.tasks.get_mut(&paused).unwrap().state = TaskState::Paused;
        s.tasks.get_mut(&gone).unwrap().discarded = Some(c.stamp());
        let mut will: Vec<String> = s.own_segments_to_close(DEV);
        will.sort();
        let open_before = s.own_open_segments(DEV);
        assert_eq!(open_before.len(), 6);
        assert!(!will.contains(&seg_of(&s, &keep)));
        s.reconcile(&c);
        let still_open = s.own_open_segments(DEV);
        let mut closed: Vec<String> = open_before
            .into_iter()
            .filter(|x| !still_open.contains(x))
            .collect();
        closed.sort();
        assert_eq!(closed, will);
        assert_eq!(still_open, vec![seg_of(&s, &keep)]);
    }

    // ------------------------------------------------------------------ subtask tags (1.4)

    const TAG_IDS: [&str; 5] = ["tag-a", "tag-b", "tag-c", "tag-d", "tag-x"];

    /// A store holding one live task shaped as a case of the shared table says, with every tag the table names.
    fn subtask_world(case: &Value) -> (Shared, String) {
        let (mut s, _, t) = base();
        for id in TAG_IDS {
            s.tags.insert(
                id.to_owned(),
                crate::model::Tag {
                    id: id.to_owned(),
                    name: id.to_owned(),
                    color: "#336699".into(),
                    deleted: false,
                    stamp: Stamp::default(),
                },
            );
        }
        let shaped = subtasks::tests::task_of(case);
        let task = s.tasks.get_mut(&t).unwrap();
        task.description = shaped.description;
        task.tags = shaped.tags;
        task.subtask_tags = shaped.subtask_tags;
        (s, t)
    }

    fn lists_of(task: &Task) -> Value {
        task.subtask_tags
            .iter()
            .map(|(id, e)| (id.clone(), json!(e.tags)))
            .collect::<serde_json::Map<_, _>>()
            .into()
    }

    fn strings(v: &Value) -> Vec<String> {
        serde_json::from_value(v.clone()).unwrap()
    }

    /// The same table is meant for the IPC mock. Both ways a task's tags change leave the lists alike.
    #[test]
    fn a_change_to_the_tasks_tags_leaves_the_lists_as_the_shared_table_says() {
        let table: Value = serde_json::from_str(subtasks::tests::PARITY).unwrap();
        let c = ctx("2026-11-05T09:00:00Z");
        for case in table["prune"].as_array().unwrap() {
            let what = case["name"].as_str().unwrap();
            let new_tags = strings(&case["newTaskTags"]);
            let (base_store, t) = subtask_world(case);
            let mut by_patch = base_store.clone();
            let patch = TaskPatch {
                tags: Some(new_tags.clone()),
                ..TaskPatch::default()
            };
            by_patch
                .patch_task(&c, &t, &patch, &TaskExpected::default())
                .unwrap();
            let mut runs = vec![("patch", by_patch)];
            // `update_task` keeps the tags when it is sent none, so it can only be asked for a list that has some.
            if !new_tags.is_empty() {
                let mut by_update = base_store.clone();
                let before = &base_store.tasks[&t];
                let input = TaskInput {
                    name: before.name.clone(),
                    project_id: before.project_id.clone(),
                    description: before.description.clone(),
                    continued_from: None,
                    tags: new_tags.clone(),
                };
                by_update.update_task(&c, &t, &input).unwrap();
                runs.push(("update", by_update));
            }
            for (how, after) in runs {
                let (old, new) = (&base_store.tasks[&t], &after.tasks[&t]);
                assert_eq!(new.tags, new_tags, "{what} ({how})");
                assert_eq!(lists_of(new), case["expectOverrides"], "{what} ({how})");
                let moved: Vec<&str> = new
                    .subtask_tags
                    .iter()
                    .filter(|(id, e)| old.subtask_tags[*id].stamp != e.stamp)
                    .map(|(id, _)| id.as_str())
                    .collect();
                assert_eq!(json!(moved), case["restamped"], "{what} ({how})");
                assert_eq!(
                    new.subtask_tags, old.subtask_tags,
                    "{what} ({how}): every entry as it was"
                );
                // What each subtask shows, as the view gives it for every item of the description.
                let shown: serde_json::Map<String, Value> = subtasks::items(&new.description)
                    .into_iter()
                    .map(|i| (i.id.clone(), json!(subtasks::shown(new, &i.id))))
                    .collect();
                assert_eq!(Value::Object(shown), case["expectShown"], "{what} ({how})");
            }
        }
    }

    /// Device A takes tag-x off the task at 10:00 while device B, offline, gives subtask s1 tag-b and tag-x, before
    /// (09:00) or after (11:00) it. Whichever way the copies merge, B's choice stands with its own clock, cut to the
    /// task's tags as they are now: a change to the task's tags is not an edit of the subtask's.
    #[test]
    fn a_change_to_the_tasks_tags_never_outranks_a_subtasks_tags_set_on_another_device() {
        let case = json!({
            "name": "two devices", "taskTags": ["tag-a", "tag-b", "tag-x"], "subtasks": ["s1"],
            "overrides": {"s1": ["tag-a", "tag-x"]},
        });
        let (base, t) = subtask_world(&case);
        let kept = strings(&json!(["tag-a", "tag-b"]));
        let chosen = strings(&json!(["tag-b", "tag-x"]));
        for b_at in ["2026-11-05T09:00:00Z", "2026-11-05T11:00:00Z"] {
            let mut on_a = base.clone();
            let patch = TaskPatch {
                tags: Some(kept.clone()),
                ..TaskPatch::default()
            };
            on_a.patch_task(
                &Ctx::at(Ts::parse("2026-11-05T10:00:00Z").unwrap(), "device-a"),
                &t,
                &patch,
                &TaskExpected::default(),
            )
            .unwrap();
            let mut on_b = base.clone();
            let b = Ctx::at(Ts::parse(b_at).unwrap(), "device-b");
            let set = on_b
                .set_subtask_tags(&b, &t, "s1", Some(&chosen), None)
                .unwrap();
            assert!(!set.conflict);
            let choice = on_b.tasks[&t].subtask_tags["s1"].clone();
            for (order, m) in [
                ("A then B", crate::merge::merge(&on_a, &on_b)),
                ("B then A", crate::merge::merge(&on_b, &on_a)),
            ] {
                let task = &m.tasks[&t];
                assert_eq!(task.tags, kept, "{b_at}, {order}: A's change to the task");
                assert_eq!(
                    task.subtask_tags["s1"], choice,
                    "{b_at}, {order}: B's choice"
                );
                assert_eq!(
                    subtasks::shown(task, "s1"),
                    Some(strings(&json!(["tag-b"]))),
                    "{b_at}, {order}: B's list cut to the task's tags"
                );
            }
        }
    }

    mod no_change_to_the_tasks_tags_outranks_a_choice {
        use super::*;
        use proptest::prelude::*;

        /// The tag ids whose bits are set, in the table's order.
        fn pick(mask: u8) -> Vec<String> {
            TAG_IDS
                .iter()
                .enumerate()
                .filter(|(i, _)| mask & (1 << i) != 0)
                .map(|(_, t)| (*t).to_owned())
                .collect()
        }

        proptest! {
            /// Any change to the task's tags on device A, and any choice for subtask s1 on device B, offline, at any
            /// two clocks: A's change leaves the entry as it was, and in both orders the merge keeps what B left (its
            /// choice, or the entry as it was when the choice was already shown), cut to the task's tags.
            #[test]
            fn at_any_clocks(
                on_task in 0u8..32,
                stored in prop::option::of(prop::option::of(0u8..32)),
                new_tags in 0u8..32,
                chosen in prop::option::of(0u8..32),
                a_secs in 0i64..7200,
                b_secs in 0i64..7200,
            ) {
                let task_tags = pick(on_task);
                let overrides = match stored {
                    None => json!({}),
                    Some(list) => json!({"s1": list.map(pick)}),
                };
                let case = json!({"taskTags": task_tags, "subtasks": ["s1"], "overrides": overrides});
                let (base, t) = subtask_world(&case);
                let first = Ts::parse("2026-11-05T09:00:00Z").unwrap();
                let mut on_a = base.clone();
                let patch = TaskPatch { tags: Some(pick(new_tags)), ..TaskPatch::default() };
                let a = Ctx::at(first.later(a_secs), "device-a");
                on_a.patch_task(&a, &t, &patch, &TaskExpected::default()).unwrap();
                prop_assert_eq!(&on_a.tasks[&t].subtask_tags, &base.tasks[&t].subtask_tags);
                let mut on_b = base.clone();
                // Only tags on the task: one that is not is refused as a stale view, which writes nothing.
                let chosen: Option<Vec<String>> =
                    chosen.map(|m| pick(m).into_iter().filter(|g| task_tags.contains(g)).collect());
                let b = Ctx::at(first.later(b_secs), "device-b");
                let reply = on_b.set_subtask_tags(&b, &t, "s1", chosen.as_deref(), None).unwrap();
                prop_assert!(!reply.conflict);
                let left = on_b.tasks[&t].subtask_tags.get("s1").cloned();
                for m in [crate::merge::merge(&on_a, &on_b), crate::merge::merge(&on_b, &on_a)] {
                    let task = &m.tasks[&t];
                    prop_assert_eq!(&task.tags, &on_a.tasks[&t].tags);
                    prop_assert_eq!(task.subtask_tags.get("s1"), left.as_ref());
                    let list = left.as_ref().and_then(|e| e.tags.as_deref());
                    prop_assert_eq!(
                        subtasks::shown(task, "s1"),
                        list.map(|l| subtasks::effective_owned(&task.tags, Some(l)))
                    );
                }
            }
        }
    }

    #[test]
    fn setting_a_subtasks_tags_follows_the_shared_table() {
        let table: Value = serde_json::from_str(subtasks::tests::PARITY).unwrap();
        let c = ctx("2026-11-05T09:00:00Z");
        for case in table["set"].as_array().unwrap() {
            let what = case["name"].as_str().unwrap();
            let (mut s, t) = subtask_world(case);
            let before = s.tasks[&t].clone();
            let req = &case["request"];
            let tags: Option<Vec<String>> = serde_json::from_value(req["tags"].clone()).unwrap();
            let expected: Option<SubtaskTagsExpected> = req
                .get("expected")
                .map(|e| serde_json::from_value(e.clone()).unwrap());
            let got = s.set_subtask_tags(
                &c,
                &t,
                req["subtask"].as_str().unwrap(),
                tags.as_deref(),
                expected.as_ref(),
            );
            if let Some(err) = case.get("expectError") {
                assert_eq!(json!(got.unwrap_err().to_string()), *err, "{what}");
                assert_eq!(s.tasks[&t], before, "{what}: nothing written");
                continue;
            }
            let got = got.unwrap();
            let want = &case["expect"];
            assert_eq!(json!(got.conflict), want["conflict"], "{what}");
            assert_eq!(json!(got.tags), want["tags"], "{what}");
            assert_eq!(json!(got.effective), want["effective"], "{what}");
            let after = &s.tasks[&t];
            assert_eq!(lists_of(after), want["stored"], "{what}");
            assert_eq!(json!(*after != before), want["written"], "{what}");
            // Only that subtask's entry moves, past its old clock, and nothing else of the task changes.
            let only_lists = Task {
                subtask_tags: before.subtask_tags.clone(),
                ..after.clone()
            };
            assert_eq!(only_lists, before, "{what}");
            if *after != before {
                let id = req["subtask"].as_str().unwrap();
                let old = before.subtask_tags.get(id).map(|e| e.stamp.clone());
                assert!(
                    old.is_none_or(|o| after.subtask_tags[id].stamp.at > o.at),
                    "{what}"
                );
            }
        }
    }

    #[test]
    fn a_subtasks_tags_need_a_live_task_and_a_key_every_reader_takes() {
        let (mut s, _, t) = base();
        s.seed_tags();
        let c = ctx("2026-11-05T09:00:00Z");
        s.tasks.get_mut(&t).unwrap().description = subtasks::tests::list_of(&["s1"]);
        s.tasks.get_mut(&t).unwrap().tags = vec!["tag-admin".into()];
        let none: &[String] = &[];
        assert!(matches!(
            s.set_subtask_tags(&c, "nope", "s1", Some(none), None),
            Err(CoreError::NotFound("task"))
        ));
        assert!(matches!(
            s.set_subtask_tags(&c, &t, "", Some(none), None),
            Err(CoreError::NotFound("subtask"))
        ));
        // An id no description may hold, from a damaged one: refused, as a reader would refuse the entry.
        let mut damaged = s.clone();
        let long = "x".repeat(65);
        damaged.tasks.get_mut(&t).unwrap().description = subtasks::tests::list_of(&[&long]);
        assert!(matches!(
            damaged.set_subtask_tags(&c, &t, &long, Some(none), None),
            Err(CoreError::Validation(_))
        ));
        s.set_subtask_tags(&c, &t, "s1", Some(none), None).unwrap();
        let task = s.tasks[&t].clone();
        crate::validate::check_shared(&s, c.now).unwrap();
        // A deleted task can't be given any.
        s.delete_task(&c, &t).unwrap();
        assert!(matches!(
            s.set_subtask_tags(&c, &t, "s1", None, None),
            Err(CoreError::NotFound("task"))
        ));
        assert_eq!(task.subtask_override("s1"), Some(none));
    }

    /// Q5: a copy, a continued task and a template's task start with every subtask on "Same as task".
    #[test]
    fn a_task_made_from_another_starts_on_same_as_task() {
        let (mut s, p, t) = base();
        s.seed_tags();
        let c = ctx("2026-11-05T09:00:00Z");
        let doc = subtasks::tests::list_of(&["s1", "s2"]);
        s.tasks.get_mut(&t).unwrap().description = doc.clone();
        s.tasks.get_mut(&t).unwrap().tags = vec!["tag-admin".into(), "tag-concept".into()];
        s.set_subtask_tags(&c, &t, "s1", Some(&["tag-admin".to_owned()]), None)
            .unwrap();
        let copy = s
            .create_task(
                &c,
                &TaskInput {
                    name: "Copy".into(),
                    project_id: p,
                    description: subtasks::reset(&doc),
                    continued_from: Some(t.clone()),
                    tags: s.tasks[&t].tags.clone(),
                },
            )
            .unwrap();
        let copy = &s.tasks[&copy];
        assert!(copy.subtask_tags.is_empty());
        let ids: Vec<String> = subtasks::items(&copy.description)
            .into_iter()
            .map(|i| i.id)
            .collect();
        assert!(
            !ids.contains(&"s1".to_owned()),
            "the copy's subtasks are new ones"
        );
        assert!(subtasks::EffectiveTags::of(copy).uniform());
    }

    fn conflict(r: Result<impl std::fmt::Debug, CoreError>) -> String {
        match r {
            Err(CoreError::Conflict(m)) => m,
            other => panic!("not a conflict: {other:?}"),
        }
    }

    /// The audit entries about `id`, as (action, before, after), by action.
    fn audit_of(s: &Shared, id: &str) -> Vec<(String, Value, Value)> {
        let mut out: Vec<_> = s
            .audit_log
            .values()
            .filter(|a| a.entity == "task" && a.entity_id == id)
            .map(|a| (a.action.clone(), a.before.clone(), a.after.clone()))
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    #[test]
    fn archive_refuses_running_task() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        let before = s.clone();
        assert_eq!(
            conflict(s.set_task_archived(&ctx("2026-01-01T09:30:00Z"), &t, true)),
            "this task is running; pause or stop it before archiving it"
        );
        assert_eq!(s, before, "nothing changed");

        // Unarchiving is allowed whatever the state: a task archived while another device was timing it comes back
        // running from that device.
        s.pause(&ctx("2026-01-01T09:30:00Z"), &t).unwrap();
        s.set_task_archived(&ctx("2026-01-01T09:31:00Z"), &t, true)
            .unwrap();
        s.tasks.get_mut(&t).unwrap().state = TaskState::Running;
        s.set_task_archived(&ctx("2026-01-01T09:32:00Z"), &t, false)
            .unwrap();
        assert!(!s.tasks[&t].archived);
    }

    #[test]
    fn archive_refuses_draft() {
        let (mut s, _, t) = base();
        let before = s.clone();
        // Whichever way: the draft check comes before "already so".
        for archived in [true, false] {
            assert_eq!(
                conflict(s.set_task_archived(&ctx("2026-01-01T09:00:00Z"), &t, archived)),
                "a draft can't be archived; delete the draft instead",
                "archived: {archived}"
            );
        }
        assert_eq!(s, before, "nothing changed");
        assert!(matches!(
            s.set_task_archived(&ctx("2026-01-01T09:00:00Z"), "nope", true),
            Err(CoreError::NotFound("task"))
        ));
    }

    #[test]
    fn archiving_writes_the_flag_with_its_clock_and_one_audit_entry_each_way() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T09:30:00Z"), &t).unwrap();
        let untouched = s.tasks[&t].clone();
        s.set_task_archived(&ctx("2026-01-01T10:00:00Z"), &t, true)
            .unwrap();
        let archived = s.tasks[&t].clone();
        assert!(archived.archived);
        let clock = archived.archived_stamp.clone().unwrap();
        assert_eq!(
            (clock.at.iso().as_str(), clock.by.as_str()),
            ("2026-01-01T10:00:00Z", DEV)
        );
        // Nothing else about the task changes.
        assert_eq!(
            Task {
                archived: false,
                archived_stamp: None,
                ..archived.clone()
            },
            untouched
        );
        assert_eq!(
            audit_of(&s, &t),
            vec![(
                "archive".to_owned(),
                json!({ "archived": false }),
                json!({ "archived": true })
            )]
        );

        // Asking for what it already is changes nothing, and writes no entry.
        let same = s.clone();
        s.set_task_archived(&ctx("2026-01-01T10:05:00Z"), &t, true)
            .unwrap();
        assert_eq!(s, same);

        // An unarchive moves the clock past the archive's, even with the wall clock behind it.
        s.set_task_archived(&ctx("2026-01-01T09:59:00Z"), &t, false)
            .unwrap();
        let back = &s.tasks[&t];
        assert!(!back.archived);
        assert!(back.archived_stamp.clone().unwrap() > clock);
        assert_eq!(
            audit_of(&s, &t),
            vec![
                (
                    "archive".to_owned(),
                    json!({ "archived": false }),
                    json!({ "archived": true })
                ),
                (
                    "unarchive".to_owned(),
                    json!({ "archived": true }),
                    json!({ "archived": false })
                ),
            ]
        );
    }

    #[test]
    fn an_archived_task_is_not_started_resumed_or_continued() {
        let (mut s, p, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T09:30:00Z"), &t).unwrap();
        let paused = s
            .create_task(&ctx("2026-01-01T09:40:00Z"), &task_input("Later", &p))
            .unwrap();
        s.start(&ctx("2026-01-01T09:40:00Z"), &paused).unwrap();
        s.pause(&ctx("2026-01-01T09:50:00Z"), &paused).unwrap();
        let c = ctx("2026-01-01T10:00:00Z");
        s.set_task_archived(&c, &t, true).unwrap();
        s.set_task_archived(&c, &paused, true).unwrap();
        let mut next = task_input("Next", &p);
        next.continued_from = Some(t.clone());
        let before = s.clone();

        // Before the state is looked at: a stopped task couldn't start anyway, and says it is archived.
        assert_eq!(conflict(s.start(&c, &t)), ARCHIVED_TASK);
        assert_eq!(conflict(s.resume(&c, &paused)), ARCHIVED_TASK);
        assert_eq!(conflict(s.create_task(&c, &next)), ARCHIVED_TASK);
        assert_eq!(s, before, "nothing changed");

        // Unarchived, each goes by its state again.
        s.set_task_archived(&c, &t, false).unwrap();
        s.set_task_archived(&c, &paused, false).unwrap();
        assert!(matches!(
            s.start(&c, &t),
            Err(CoreError::IllegalTransition {
                action: "start",
                state: "stopped"
            })
        ));
        s.resume(&ctx("2026-01-01T10:05:00Z"), &paused).unwrap();
        let continued = s.create_task(&c, &next).unwrap();
        assert_eq!(
            s.tasks[&continued].continued_from.as_deref(),
            Some(t.as_str())
        );
    }

    /// A stopped task with no time yet: `seg` gives it what it has.
    fn stopped_task(s: &mut Shared, p: &str, name: &str, stopped: Option<&str>) -> String {
        let t = s
            .create_task(&ctx("2026-03-01T08:00:00Z"), &task_input(name, p))
            .unwrap();
        let task = s.tasks.get_mut(&t).unwrap();
        task.state = TaskState::Stopped;
        task.stopped_at = stopped.map(|at| Ts::parse(at).unwrap());
        t
    }

    fn edit_segment(s: &mut Shared, id: &str, start: &str, end: &str, voided: bool) {
        s.segments.get_mut(id).unwrap().edit = Some(crate::model::SegmentEdit {
            start: Ts::parse(start).unwrap(),
            end: Ts::parse(end).unwrap(),
            voided,
            reason: "test".into(),
            settled: false,
        });
    }

    /// `before` as the page sends it: the local midnight of the chosen day, 10 March 2026 in New York (EDT, -04:00),
    /// which is 04:00 UTC. A task is archived when its stop and the end of its latest time that counts are both earlier.
    #[test]
    fn archive_tasks_before_takes_the_stopped_tasks_last_worked_before_the_instant() {
        use crate::billing::tests::seg;
        let mut s = Shared::default();
        let p = s
            .create_project(&ctx("2026-03-01T08:00:00Z"), &project_input("Alpha"))
            .unwrap();
        let before = Ts::parse("2026-03-10T00:00:00-04:00").unwrap();
        assert_eq!(before.iso(), "2026-03-10T04:00:00Z");

        // 21:00 on the 9th in New York, though already the 10th in UTC.
        let evening = stopped_task(&mut s, &p, "Evening", Some("2026-03-10T01:00:00Z"));
        seg(
            &mut s,
            &evening,
            "s-evening",
            "2026-03-10T00:00:00Z",
            "2026-03-10T01:00:00Z",
        );
        let just_before = stopped_task(&mut s, &p, "Just before", Some("2026-03-10T03:59:59Z"));
        seg(
            &mut s,
            &just_before,
            "s-just",
            "2026-03-10T03:00:00Z",
            "2026-03-10T03:59:59Z",
        );
        // Exactly at midnight is not before it.
        let at_midnight = stopped_task(&mut s, &p, "At midnight", Some("2026-03-10T04:00:00Z"));
        seg(
            &mut s,
            &at_midnight,
            "s-midnight",
            "2026-03-10T03:00:00Z",
            "2026-03-10T04:00:00Z",
        );
        // Stopped before, with time that ends after (entered or merged later).
        let later_time = stopped_task(&mut s, &p, "Later time", Some("2026-03-09T12:00:00Z"));
        seg(
            &mut s,
            &later_time,
            "s-later",
            "2026-03-10T04:30:00Z",
            "2026-03-10T05:00:00Z",
        );
        // The same, voided: it counts for nothing.
        let voided = stopped_task(&mut s, &p, "Voided", Some("2026-03-09T12:00:00Z"));
        seg(
            &mut s,
            &voided,
            "s-voided",
            "2026-03-10T04:30:00Z",
            "2026-03-10T05:00:00Z",
        );
        edit_segment(
            &mut s,
            "s-voided",
            "2026-03-10T04:30:00Z",
            "2026-03-10T05:00:00Z",
            true,
        );
        // Corrected to end earlier: the correction is what counts.
        let corrected = stopped_task(&mut s, &p, "Corrected", Some("2026-03-09T12:00:00Z"));
        seg(
            &mut s,
            &corrected,
            "s-corrected",
            "2026-03-10T04:30:00Z",
            "2026-03-10T05:00:00Z",
        );
        edit_segment(
            &mut s,
            "s-corrected",
            "2026-03-09T11:00:00Z",
            "2026-03-09T11:30:00Z",
            false,
        );
        // Still open on another device: it runs to where `end_of` says, here now.
        let open_elsewhere =
            stopped_task(&mut s, &p, "Open elsewhere", Some("2026-03-09T12:00:00Z"));
        seg(
            &mut s,
            &open_elsewhere,
            "s-open",
            "2026-03-09T11:00:00Z",
            "",
        );
        s.segments.get_mut("s-open").unwrap().device_id = "other".into();
        // A stop and no time at all: the stop is what it goes by.
        let no_time = stopped_task(&mut s, &p, "No time", Some("2026-03-05T10:00:00Z"));
        // Neither a stop nor any time: nothing to go by.
        let nothing = stopped_task(&mut s, &p, "Nothing", None);
        // Only stopped tasks, only live ones, and only those not archived yet.
        let paused = stopped_task(&mut s, &p, "Paused", None);
        s.tasks.get_mut(&paused).unwrap().state = TaskState::Paused;
        seg(
            &mut s,
            &paused,
            "s-paused",
            "2026-03-02T09:00:00Z",
            "2026-03-02T10:00:00Z",
        );
        let draft = s
            .create_task(&ctx("2026-03-01T08:00:00Z"), &task_input("Draft", &p))
            .unwrap();
        let deleted = stopped_task(&mut s, &p, "Deleted", Some("2026-03-02T10:00:00Z"));
        s.delete_task(&ctx("2026-03-03T08:00:00Z"), &deleted)
            .unwrap();
        let already = stopped_task(&mut s, &p, "Already", Some("2026-03-02T10:00:00Z"));
        s.set_task_archived(&ctx("2026-03-03T08:00:00Z"), &already, true)
            .unwrap();
        let already_clock = s.tasks[&already].archived_stamp.clone();

        let now = Ts::parse("2026-03-12T00:00:00Z").unwrap();
        let end_of = |x: &Segment| x.end.unwrap_or(now);
        let mut expected = vec![evening, just_before, voided, corrected, no_time];
        expected.sort();
        assert_eq!(s.archivable_before(before, &end_of), expected);
        let entries = s.audit_log.len();

        let c = ctx("2026-03-12T00:00:00Z");
        assert_eq!(s.archive_tasks_before(&c, before, &end_of), 5);
        for id in &expected {
            let t = &s.tasks[id];
            assert!(t.archived, "{}", t.name);
            assert_eq!(
                t.archived_stamp,
                Some(c.next(&Stamp::default())),
                "{}",
                t.name
            );
        }
        for id in [
            &at_midnight,
            &later_time,
            &open_elsewhere,
            &nothing,
            &paused,
            &draft,
            &deleted,
        ] {
            assert!(!s.tasks[id].archived, "{}", s.tasks[id].name);
        }
        assert_eq!(
            s.tasks[&already].archived_stamp, already_clock,
            "left as it was"
        );
        // One entry for all of them.
        assert_eq!(s.audit_log.len(), entries + 1);
        let bulk: Vec<_> = s
            .audit_log
            .values()
            .filter(|a| a.entity_id.is_empty())
            .collect();
        assert_eq!(bulk.len(), 1);
        let a = bulk[0];
        assert_eq!(
            (a.entity.as_str(), a.action.as_str(), a.reason.as_str()),
            ("task", "archive", "")
        );
        assert_eq!(a.before, Value::Null);
        assert_eq!(
            a.after,
            json!({ "archivedBefore": "2026-03-10T04:00:00Z", "count": 5, "taskIds": expected })
        );

        // Nothing left to archive: nothing is written.
        let unchanged = s.clone();
        assert_eq!(
            s.archive_tasks_before(&ctx("2026-03-12T01:00:00Z"), before, &end_of),
            0
        );
        assert_eq!(s, unchanged);
    }

    /// However many tasks one archive takes, its audit entry stays one every device reads: the list of ids stops short
    /// of the size a reader leaves out, and the count has them all.
    #[test]
    fn a_bulk_archive_of_thousands_of_tasks_still_writes_an_entry_every_device_reads() {
        let mut s = Shared::default();
        let p = s
            .create_project(&ctx("2026-03-01T08:00:00Z"), &project_input("Alpha"))
            .unwrap();
        let many = 3000;
        for i in 0..many {
            stopped_task(
                &mut s,
                &p,
                &format!("Task {i}"),
                Some("2026-03-02T10:00:00Z"),
            );
        }
        let now = Ts::parse("2026-03-12T00:00:00Z").unwrap();
        let before = Ts::parse("2026-03-10T00:00:00Z").unwrap();
        let count = s.archive_tasks_before(&ctx("2026-03-12T00:00:00Z"), before, &|x| {
            x.end.unwrap_or(now)
        });
        assert_eq!(count, many);
        assert!(s.tasks.values().all(|t| t.archived));
        let entry = s.audit_log.values().next().unwrap();
        assert_eq!(entry.after["count"], json!(many));
        let listed: Vec<&str> = entry.after["taskIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        // The first ones, in order, as many as fit.
        let ids: Vec<&str> = s.tasks.keys().map(String::as_str).collect();
        assert!(
            listed.len() > 1000 && listed.len() < many,
            "{}",
            listed.len()
        );
        assert_eq!(listed, ids[..listed.len()]);
        assert!(
            serde_json::to_vec(&entry.after).unwrap().len()
                <= crate::validate::MAX_AUDIT_VALUE_BYTES
        );
        crate::validate::check_shared(&s, now).unwrap();
    }

    #[test]
    fn the_ids_that_fit_are_counted_as_json_writes_them() {
        let ids = vec!["ab".to_owned(), "c\"d".to_owned(), "e".to_owned()];
        // 2 bytes for the brackets, then each id as JSON with a comma: `"ab",` 5, `"c\"d",` 7, `"e",` 4.
        assert_eq!(first_ids_that_fit(&ids, 2), Vec::<&str>::new());
        assert_eq!(first_ids_that_fit(&ids, 7), vec!["ab"]);
        assert_eq!(first_ids_that_fit(&ids, 13), vec!["ab"]);
        assert_eq!(first_ids_that_fit(&ids, 14), vec!["ab", "c\"d"]);
        assert_eq!(first_ids_that_fit(&ids, 18), vec!["ab", "c\"d", "e"]);
        assert!(
            serde_json::to_vec(&first_ids_that_fit(&ids, 18))
                .unwrap()
                .len()
                <= 18
        );
    }

    fn at(iso: &str) -> Ts {
        Ts::parse(iso).unwrap()
    }

    /// The segment of `t` that started at `start`.
    fn segment_from(s: &Shared, t: &str, start: &str) -> String {
        s.segments
            .values()
            .find(|x| x.task_id == t && x.start == at(start))
            .unwrap()
            .id
            .clone()
    }

    /// The audit entries about `id`, oldest first.
    fn entries_about<'a>(s: &'a Shared, id: &str) -> Vec<&'a crate::model::AuditEntry> {
        let mut out: Vec<_> = s.audit_log.values().filter(|e| e.entity_id == id).collect();
        out.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
        out
    }

    #[test]
    fn restore_deleted_draft() {
        let (mut s, _, t) = base();
        s.delete_draft(&ctx("2026-01-02T09:00:00Z"), &t).unwrap();
        let gone = s.tasks[&t].clone();
        assert!(!gone.is_live());
        assert_eq!(
            deletion(&gone),
            Some((DeletedKind::Draft, at("2026-01-02T09:00:00Z")))
        );

        s.restore_task(&ctx("2026-01-03T09:00:00Z"), &t).unwrap();
        let back = &s.tasks[&t];
        assert!(back.is_live());
        assert_eq!(back.state, TaskState::Draft);
        assert!(!back.deleted);
        assert!(
            back.deleted_stamp > gone.deleted_stamp,
            "the marker moves on"
        );
        assert_eq!(
            (&back.discarded, &back.restored_stamp),
            (&None, &None),
            "a draft only moves its marker"
        );
        assert_eq!(deletion(back), None);
        let entry = entries_about(&s, &t).pop().unwrap();
        assert_eq!(
            (entry.entity.as_str(), entry.action.as_str(), &entry.before),
            ("task", "restore", &Value::Null)
        );
        assert_eq!(
            entry.after,
            json!({"name": "Write", "project": "Alpha", "state": "draft", "segments": 0, "pauses": 0})
        );
        // Once: it isn't deleted now. And it can go again as a draft, and come back again.
        assert_eq!(
            conflict(s.restore_task(&ctx("2026-01-03T10:00:00Z"), &t)),
            NOT_DELETED
        );
        s.delete_draft(&ctx("2026-01-04T09:00:00Z"), &t).unwrap();
        assert!(!s.tasks[&t].is_live());
        s.restore_task(&ctx("2026-01-04T09:00:00Z"), &t).unwrap();
        assert!(s.tasks[&t].is_live());
    }

    /// The restore moves the delete marker past its own clock, so a delete straight after it, even in the same
    /// second, issues a `discarded` later than the restore and the task is gone again. Without the marker moving, that
    /// delete would be stamped equal to the restore, which keeps the task.
    #[test]
    fn restore_then_delete_again() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        s.delete_task(&ctx("2026-01-02T09:00:00Z"), &t).unwrap();
        let deleted = s.tasks[&t].clone();
        assert!(deleted.is_discarded());

        let now = ctx("2026-01-03T09:00:00Z");
        s.restore_task(&now, &t).unwrap();
        let task = s.tasks[&t].clone();
        assert!(task.is_live() && !task.is_discarded() && !task.deleted);
        assert_eq!(
            task.discarded, deleted.discarded,
            "the marker of the delete stays"
        );
        let restored = task.restored_stamp.clone().unwrap();
        assert!(Some(&restored) > task.discarded.as_ref());
        assert!(
            task.deleted_stamp >= restored,
            "the marker is never behind the restore"
        );
        assert_eq!(task.state, TaskState::Stopped, "nothing else changes");
        assert_eq!(
            entries_about(&s, &t)
                .iter()
                .map(|e| e.action.as_str())
                .collect::<Vec<_>>(),
            ["delete", "restore"]
        );
        assert_eq!(
            entries_about(&s, &t)[1].after,
            json!({"name": "Write", "project": "Alpha", "state": "stopped", "segments": 1, "pauses": 0})
        );

        s.delete_task(&now, &t).unwrap();
        let again = &s.tasks[&t];
        assert!(!again.is_live() && again.is_discarded());
        assert!(again.discarded.as_ref() > Some(&restored));
        assert_eq!(deletion(again).map(|d| d.0), Some(DeletedKind::WithTime));
        // And back once more, in the same second.
        s.restore_task(&now, &t).unwrap();
        assert!(s.tasks[&t].is_live());
    }

    /// A delete stamped by a clock ahead of this one is lifted too: the restore moves past the delete's own stamp, not
    /// only to this clock, and the window counts a deletion dated ahead as recent.
    #[test]
    fn a_restore_beats_a_delete_from_a_clock_ahead() {
        let (mut s, _, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        s.delete_task(&Ctx::at(at("2026-01-02T12:00:00Z"), "device-b"), &t)
            .unwrap();
        s.restore_task(&ctx("2026-01-02T09:00:00Z"), &t).unwrap();
        let task = &s.tasks[&t];
        assert!(task.is_live());
        assert_eq!(
            task.restored_stamp.as_ref().map(|r| r.at),
            Some(at("2026-01-02T12:00:01Z"))
        );
        assert!(task.deleted_stamp >= *task.restored_stamp.as_ref().unwrap());
    }

    /// R3: an unknown task, then one that isn't deleted, then the 32 days, then the project. An archived project is
    /// no reason to refuse. A refusal writes nothing.
    #[test]
    fn restore_refused_when_project_deleted() {
        let (mut s, p, t) = base();
        let c = ctx("2026-01-02T09:00:00Z");
        assert!(matches!(
            s.restore_task(&c, "no-such-task"),
            Err(CoreError::NotFound("task"))
        ));
        assert_eq!(conflict(s.restore_task(&c, &t)), NOT_DELETED);
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        s.delete_task(&c, &t).unwrap();
        // With its last task gone the project can be deleted, and then the task can't come back to it.
        s.delete_project(&ctx("2026-01-02T10:00:00Z"), &p).unwrap();
        let before = s.clone();
        assert_eq!(
            conflict(s.restore_task(&ctx("2026-01-03T09:00:00Z"), &t)),
            PROJECT_DELETED
        );
        // 33 days on, the deletion is too old first, whatever its project.
        assert_eq!(
            conflict(s.restore_task(&ctx("2026-02-04T09:00:00Z"), &t)),
            DELETED_TOO_LONG_AGO
        );
        assert_eq!(s, before, "nothing written");

        // Into an archived project: allowed, and the project stays archived.
        let (mut s, p, t) = base();
        let other = s
            .create_task(&ctx("2026-01-01T08:00:00Z"), &task_input("Other", &p))
            .unwrap();
        s.delete_draft(&c, &t).unwrap();
        s.set_project_archived(&ctx("2026-01-02T10:00:00Z"), &p, true)
            .unwrap();
        s.restore_task(&ctx("2026-01-03T09:00:00Z"), &t).unwrap();
        assert!(s.tasks[&t].is_live() && s.tasks[&other].is_live());
        assert!(s.projects[&p].archived);
    }

    /// The window is 32 days to the second for both kinds, counted from the latest deletion, and nothing is purged.
    #[test]
    fn a_deletion_is_restorable_for_32_days_to_the_second() {
        let none: &dyn Fn(&Segment) -> Ts = &|x| x.start;
        for draft in [true, false] {
            let (mut s, _, t) = base();
            let deleted_at = at("2026-01-02T09:00:00Z");
            if draft {
                s.delete_draft(&Ctx::at(deleted_at, DEV), &t).unwrap();
            } else {
                s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
                s.stop(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
                s.delete_task(&Ctx::at(deleted_at, DEV), &t).unwrap();
            }
            let last = deleted_at.later(RESTORE_WINDOW_SECS);
            assert_eq!(s.recently_deleted(last, none).len(), 1, "draft {draft}");
            assert!(s.recently_deleted(last.later(1), none).is_empty());
            let kept = s.clone();
            assert_eq!(
                conflict(s.restore_task(&Ctx::at(last.later(1), DEV), &t)),
                DELETED_TOO_LONG_AGO
            );
            assert_eq!(s, kept, "refused, and the records are all still there");
            s.restore_task(&Ctx::at(last, DEV), &t).unwrap();
            assert!(s.tasks[&t].is_live(), "draft {draft}");
        }
    }

    /// R5: what a task deleted with its time brings back is its segments as they count: a correction's times, voided
    /// ones not at all, one still open up to `end_of`, and no time away taken off. A draft brings none. Newest first,
    /// and by id for the same instant.
    #[test]
    fn recently_deleted_is_newest_first_with_the_time_that_comes_back() {
        let (mut s, p, t) = base();
        s.start(&ctx("2026-01-01T09:00:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T10:00:00Z"), &t).unwrap();
        s.resume(&ctx("2026-01-01T11:00:00Z"), &t).unwrap();
        s.pause(&ctx("2026-01-01T11:30:00Z"), &t).unwrap();
        s.resume(&ctx("2026-01-01T12:00:00Z"), &t).unwrap();
        s.stop(&ctx("2026-01-01T12:20:00Z"), &t).unwrap();
        let c = ctx("2026-01-01T13:00:00Z");
        let first = segment_from(&s, &t, "2026-01-01T09:00:00Z");
        s.void_segment(
            &c,
            &segment_from(&s, &t, "2026-01-01T11:00:00Z"),
            "not work",
        )
        .unwrap();
        s.correct_segment(
            &c,
            &crate::adjust::CorrectionInput {
                segment_id: segment_from(&s, &t, "2026-01-01T12:00:00Z"),
                start: at("2026-01-01T12:00:00Z"),
                end: at("2026-01-01T12:10:00Z"),
                reason: "shorter".into(),
                allow_overlap: true,
            },
        )
        .unwrap();
        let gap = s
            .add_gap(
                &c,
                &first,
                at("2026-01-01T09:10:00Z"),
                at("2026-01-01T09:20:00Z"),
                crate::model::GapKind::Idle,
            )
            .unwrap();
        s.gaps.get_mut(&gap).unwrap().decision = crate::model::GapDecision::Drop;
        // Another device's segment, still open: it counts as far as `end_of` says.
        let mut open = s.segments[&first].clone();
        open.id = "seg-elsewhere".into();
        open.device_id = "device-b".into();
        open.start = at("2026-01-01T14:00:00Z");
        open.end = None;
        open.manual = false;
        s.segments.insert(open.id.clone(), open);
        s.delete_task(&ctx("2026-01-02T09:00:00Z"), &t).unwrap();

        // Three drafts, two deleted in the same second.
        let draft = |s: &mut Shared, name: &str| {
            s.create_task(&ctx("2026-01-01T08:00:00Z"), &task_input(name, &p))
                .unwrap()
        };
        let (d1, d2, d3) = (
            draft(&mut s, "D1"),
            draft(&mut s, "D2"),
            draft(&mut s, "D3"),
        );
        s.delete_draft(&ctx("2026-01-01T15:00:00Z"), &d1).unwrap();
        // Time entered by hand on D1 elsewhere, merged after its delete: a draft is still listed with none (R5).
        let mut by_hand = s.segments[&first].clone();
        by_hand.id = "seg-on-draft".into();
        by_hand.task_id = d1.clone();
        s.segments.insert(by_hand.id.clone(), by_hand);
        for d in [&d2, &d3] {
            s.delete_draft(&ctx("2026-01-03T09:00:00Z"), d).unwrap();
        }
        let end_of = |x: &Segment| x.start.later(900);
        let rows = s.recently_deleted(at("2026-01-04T09:00:00Z"), &end_of);
        let (lo, hi) = if d2 < d3 { (&d2, &d3) } else { (&d3, &d2) };
        let row = |id: &str, name: &str, deleted_at: &str, kind, logged_secs| DeletedTask {
            id: id.to_owned(),
            name: name.to_owned(),
            project_id: p.clone(),
            deleted_at: at(deleted_at),
            kind,
            logged_secs,
        };
        let name_of = |id: &str| s.tasks[id].name.clone();
        assert_eq!(
            rows,
            vec![
                row(
                    lo,
                    &name_of(lo),
                    "2026-01-03T09:00:00Z",
                    DeletedKind::Draft,
                    0
                ),
                row(
                    hi,
                    &name_of(hi),
                    "2026-01-03T09:00:00Z",
                    DeletedKind::Draft,
                    0
                ),
                // 1 h, the voided half hour not at all, the 20 minutes corrected to 10, the open one's 15 minutes;
                // the 10 minutes away dropped from the first hour are not taken off.
                row(
                    &t,
                    "Write",
                    "2026-01-02T09:00:00Z",
                    DeletedKind::WithTime,
                    3600 + 600 + 900
                ),
                row(&d1, "D1", "2026-01-01T15:00:00Z", DeletedKind::Draft, 0),
            ]
        );
        assert_eq!(
            serde_json::to_value(&rows[2]).unwrap(),
            json!({"id": t, "name": "Write", "projectId": p, "deletedAt": "2026-01-02T09:00:00Z", "kind": "withTime", "loggedSecs": 5100})
        );
        assert_eq!(serde_json::to_value(&rows[0]).unwrap()["kind"], "draft");
    }
}
