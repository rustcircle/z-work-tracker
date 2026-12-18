//! 1.4 and 1.3.3 sharing one folder (plan C1). The fixtures under `tests/fixtures/cloud-1.4.0-mixed/` hold Studio's
//! file as 1.4 wrote it after giving three subtasks tags of their own, and Office PC's as 1.3.3 itself (fd51d79) wrote
//! it after reading Studio's: renamed task, a tag taken off it, half an hour on a subtask, and no `subtaskTags`, which
//! 1.3.3 drops. Office PC's edit of the task's tags is later than every clock in Studio's file, so a merge that let the
//! task's clocks decide the subtasks' tags would lose them here.
//!
//! The `c4_` tests run the same folder through 1.6's own keys (plan C4): a task archived by hand, and what 1.4 and 1.3.3
//! make of it. 1.4 keeps the keys it doesn't know and merges them by their clocks; 1.3.3 drops them.

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use crate::cloud_roundtrip_tests::{MappedIo, copy_tree, device_path, fixture, lock, read_device};
use crate::merge::merge;
use crate::model::{DeviceFile, SyncProvider, SyncTarget, Task};
use crate::persist::MAIN_FILE;
use crate::scenario_versions_tests::{
    ADDED_IN_1_6, KEYS_OF_1_5, as_held_by_1_5, assert_has_no_new_key, merged_by_1_5,
};
use crate::service::Service;
use crate::subtasks::EffectiveTags;
use crate::sync::run_cycle_within;
use crate::testkit::tinput;
use crate::time::{ManualClock, Ts};

const VIRTUAL_ROOT: &str = "/cloud/OneDrive";
const FOLDER: &str = "cloud-1.4.0-mixed";
/// Studio, on 1.4.
const STUDIO: &str = "494df668-3488-4f75-9100-8e12ce3c6f80";
/// Office PC, on 1.3.3.
const OFFICE: &str = "ddf1d96b-c78e-4b66-91f5-bbd6e1fa5d4a";
/// After Office PC's last write.
const NOW: &str = "2026-03-03T12:00:00Z";
const LIMIT: Duration = Duration::from_secs(20);
const RENAMED: &str = "Design review (renamed on 1.3.3)";

fn the_task(file: &DeviceFile) -> &Task {
    file.data
        .tasks
        .values()
        .find(|t| t.name.starts_with("Design review"))
        .expect("the task")
}

/// Subtask ids by their text.
fn subtask(task: &Task, text: &str) -> String {
    crate::subtasks::items(&task.description)
        .into_iter()
        .find(|i| i.text == text)
        .expect("the subtask")
        .id
}

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

/// A 1.4 device on a copy of the folder, read and written once.
struct Run {
    svc: Mutex<Service>,
    cloud: tempfile::TempDir,
    _dir: tempfile::TempDir,
}

impl Run {
    /// Studio's next start, from its identity: its data comes from the folder, its own file and Office PC's.
    fn studio() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::copy(
            fixture("cloud-1.4.0-mixed.identity.json"),
            dir.path().join(MAIN_FILE),
        )
        .unwrap();
        let svc =
            Service::open(dir.path(), Arc::new(ManualClock::at(NOW)), "Studio (1.4)").unwrap();
        assert!(svc.awaiting_cloud());
        assert_eq!(svc.file().device_id, STUDIO);
        Self::sync(svc, dir)
    }

    /// A computer new to the folder, on 1.4.
    fn newcomer() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut svc =
            Service::open(dir.path(), Arc::new(ManualClock::at(NOW)), "Laptop (1.4)").unwrap();
        svc.add_sync_target(SyncTarget {
            provider: SyncProvider::Custom,
            root: VIRTUAL_ROOT.to_owned(),
        })
        .unwrap();
        Self::sync(svc, dir)
    }

    fn sync(svc: Service, dir: tempfile::TempDir) -> Self {
        let cloud = tempfile::tempdir().unwrap();
        copy_tree(&fixture(FOLDER), cloud.path());
        let svc = Mutex::new(svc);
        let io = MappedIo {
            virtual_root: PathBuf::from(VIRTUAL_ROOT),
            real: cloud.path().to_path_buf(),
        };
        assert!(
            run_cycle_within(&svc, &io, LIMIT),
            "the folder's data arrived"
        );
        assert_eq!(lock(&svc).target_status_mut(VIRTUAL_ROOT).last_error, None);
        Self {
            svc,
            cloud,
            _dir: dir,
        }
    }

    /// Another read and write of the folder, as the next sync does. Whether the merge changed what Studio holds.
    fn cycle(&self) -> bool {
        let io = MappedIo {
            virtual_root: PathBuf::from(VIRTUAL_ROOT),
            real: self.cloud.path().to_path_buf(),
        };
        let changed = run_cycle_within(&self.svc, &io, LIMIT);
        assert_eq!(
            lock(&self.svc).target_status_mut(VIRTUAL_ROOT).last_error,
            None
        );
        changed
    }

    fn task(&self) -> Task {
        let s = lock(&self.svc);
        s.file()
            .data
            .tasks
            .values()
            .find(|t| t.name.starts_with("Design review"))
            .unwrap()
            .clone()
    }

    fn written(&self, id: &str) -> (DeviceFile, Vec<u8>) {
        read_device(self.cloud.path(), id)
    }
}

/// What the rest rests on: each file is what its README says, and reads and writes back byte for byte on 1.4.
#[test]
fn c1_the_fixtures_hold_what_each_version_wrote() {
    let folder = fixture(FOLDER);
    let (studio, studio_bytes) = read_device(&folder, STUDIO);
    let (office, office_bytes) = read_device(&folder, OFFICE);
    assert_eq!(serde_json::to_vec(&studio).unwrap(), studio_bytes);
    assert_eq!(serde_json::to_vec(&office).unwrap(), office_bytes);
    let (s, o) = (the_task(&studio), the_task(&office));
    assert_eq!(s.id, o.id);
    assert_eq!(s.subtask_tags.len(), 3, "Studio's subtasks");
    assert!(o.subtask_tags.is_empty() && o.extra.is_empty());
    let raw: Value = serde_json::from_slice(&office_bytes).unwrap();
    assert!(raw["data"]["tasks"][&o.id].get("subtaskTags").is_none());
    assert_eq!(o.name, RENAMED);
    assert_eq!(o.tags, strings(&["tag-concept", "tag-revision"]));
    let newest_of_studio = studio.data.newest_stamp().unwrap();
    assert!(
        o.tags_stamp.at > newest_of_studio.at,
        "1.3.3's tag edit is later than everything Studio wrote"
    );
    let on_wireframes = |f: &DeviceFile| {
        f.data
            .segments
            .values()
            .filter(|g| g.subtask_id.as_deref() == Some(subtask(s, "Wireframes").as_str()))
            .count()
    };
    assert_eq!((on_wireframes(&studio), on_wireframes(&office)), (1, 2));
}

/// The named test of the plan: Studio set the subtasks' tags on 1.4, Office PC rewrote the task on 1.3.3 without
/// them, and after Studio reads Office PC's file every entry is there with its clock, next to Office PC's edits, in
/// Studio's data and in the file it writes back.
#[test]
fn c1_an_override_written_by_1_4_survives_a_sync_round_trip_through_1_3_3() {
    let (studio, _) = read_device(&fixture(FOLDER), STUDIO);
    let (office, office_bytes) = read_device(&fixture(FOLDER), OFFICE);
    let run = Run::studio();
    let task = run.task();
    assert_eq!(task.subtask_tags, the_task(&studio).subtask_tags);
    assert_eq!(task.name, RENAMED, "Office PC's rename arrived");
    assert_eq!(task.tags, the_task(&office).tags, "and its tags");
    assert_eq!(
        lock(&run.svc)
            .file()
            .data
            .segments
            .values()
            .filter(|g| g.task_id == task.id)
            .count(),
        4,
        "and its half hour"
    );
    let (written, _) = run.written(STUDIO);
    assert_eq!(the_task(&written).subtask_tags, task.subtask_tags);
    assert_eq!(the_task(&written).name, RENAMED);
    assert_eq!(
        fs::read(device_path(run.cloud.path(), OFFICE)).unwrap(),
        office_bytes,
        "nobody writes Office PC's file but Office PC"
    );
}

/// A 1.4 computer that joins later sees both files, and gets the subtasks' tags and Office PC's edits alike, in
/// whichever order the merge takes them.
#[test]
fn c1_a_1_4_device_new_to_the_folder_gets_the_overrides_and_the_1_3_3_edits() {
    let (studio, _) = read_device(&fixture(FOLDER), STUDIO);
    let (office, _) = read_device(&fixture(FOLDER), OFFICE);
    let run = Run::newcomer();
    let task = run.task();
    assert_eq!(task.subtask_tags, the_task(&studio).subtask_tags);
    assert_eq!(task.name, RENAMED);
    for merged in [
        merge(&studio.data, &office.data),
        merge(&office.data, &studio.data),
    ] {
        let t = &merged.tasks[&task.id];
        assert_eq!(t.subtask_tags, task.subtask_tags);
        assert_eq!((t.name.as_str(), &t.tags), (RENAMED, &task.tags));
    }
}

/// 1.3.3 took tag-admin off the task and couldn't touch Copy's list, which held only that tag: Copy counts as No tag,
/// not as back on "Same as task". Wireframes keeps its own tag, for Office PC's half hour too, and Sign-off follows the
/// task. A change to the task's tags on 1.4 rewrites no list either: Copy keeps tag-admin, unseen, and counts under it
/// again once the task has it back.
#[test]
fn c1_a_tag_taken_off_the_task_on_1_3_3_drops_out_of_the_subtasks_that_held_it() {
    let run = Run::studio();
    let task = run.task();
    let (wire, copy, sign) = (
        subtask(&task, "Wireframes"),
        subtask(&task, "Copy"),
        subtask(&task, "Sign-off"),
    );
    assert_eq!(
        task.subtask_override(&copy),
        Some(&strings(&["tag-admin"])[..])
    );
    let tags = EffectiveTags::of(&task);
    assert_eq!(tags.of_subtask(Some(&wire)), ["tag-concept"]);
    assert_eq!(tags.of_subtask(Some(&copy)), [] as [&str; 0]);
    assert_eq!(
        tags.of_subtask(Some(&sign)),
        ["tag-concept", "tag-revision"]
    );
    assert_eq!(tags.of_subtask(None), ["tag-concept", "tag-revision"]);
    let mut s = lock(&run.svc);
    let shown: Vec<(String, Option<Vec<String>>)> = s
        .snapshot()
        .tasks
        .into_iter()
        .find(|t| t.id == task.id)
        .unwrap()
        .subtasks
        .into_iter()
        .map(|v| (v.text, v.tags))
        .collect();
    assert_eq!(
        shown,
        [
            ("Wireframes".to_owned(), Some(strings(&["tag-concept"]))),
            ("Copy".to_owned(), Some(Vec::new())),
            ("Sign-off".to_owned(), None),
        ]
    );
    let mut retag = |tags: &[&str]| {
        let patch = crate::machine::TaskPatch {
            tags: Some(strings(tags)),
            ..Default::default()
        };
        s.patch_task(&task.id, &patch, &crate::machine::TaskExpected::default())
            .unwrap();
        s.file().data.tasks[&task.id].clone()
    };
    let after = retag(&["tag-concept", "tag-revision", "tag-client-call"]);
    assert_eq!(
        after.subtask_tags, task.subtask_tags,
        "every list and clock as it was"
    );
    assert_eq!(
        EffectiveTags::of(&after).of_subtask(Some(&copy)),
        [] as [&str; 0]
    );
    let back = retag(&["tag-concept", "tag-revision", "tag-admin"]);
    assert_eq!(back.subtask_tags, task.subtask_tags);
    let tags = EffectiveTags::of(&back);
    assert_eq!(tags.of_subtask(Some(&copy)), ["tag-admin"]);
    assert_eq!(tags.of_subtask(Some(&wire)), ["tag-concept"]);
}

// 1.6's archive in a folder 1.4 and 1.3.3 share (plan C4).

/// A second 1.4 computer, which reads Studio's file and writes its own.
const LAPTOP_14: &str = "1a2b3c4d-0000-4000-8000-0000000000a4";
/// A later version's computer.
const TABLET_17: &str = "1a2b3c4d-0000-4000-8000-0000000000b7";

fn raw_file(run: &Run, id: &str) -> Value {
    serde_json::from_slice(&run.written(id).1).unwrap()
}

fn raw_tasks(file: &Value) -> Vec<(&str, &Value)> {
    file["data"]["tasks"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(id, t)| (id.as_str(), t))
        .collect()
}

/// Studio's written file as another computer's, its tasks edited by `edit`.
fn plant(run: &Run, id: &str, name: &str, edit: impl Fn(&mut Task)) {
    let (mut file, _) = run.written(STUDIO);
    file.device_id = id.to_owned();
    file.device_name = name.to_owned();
    file.data.tasks.values_mut().for_each(edit);
    fs::write(
        device_path(run.cloud.path(), id),
        serde_json::to_vec(&file).unwrap(),
    )
    .unwrap();
}

/// Studio reads the folder with the 1.4 task in it, archives it and writes the folder again: the archive is two new keys
/// on that task and nothing else changes in the file, the task 1.4 gave subtask tags keeps them, and a task nobody
/// archived is written with the keys 1.4 wrote, before and after. Office PC's file is nobody's to write but its own, and
/// the copy it wrote on 1.3.3, without the keys and with the clocks of before the archive, doesn't undo it in any cycle.
#[test]
fn c4_a_folder_synced_with_one_archived_task_writes_the_others_with_no_new_keys() {
    let (_, office_bytes) = read_device(&fixture(FOLDER), OFFICE);
    let run = Run::studio();
    let task = run.task();
    let project = task.project_id.clone();
    let first = raw_file(&run, STUDIO);
    for (_, t) in raw_tasks(&first) {
        assert_has_no_new_key(t);
    }
    let other = lock(&run.svc)
        .create_task(&tinput("Second task", &project))
        .unwrap();
    run.cycle();
    assert!(!run.task().archived);

    lock(&run.svc).set_task_archived(&task.id, true).unwrap();
    run.cycle();
    run.cycle();
    let file = raw_file(&run, STUDIO);
    assert_eq!(file["schemaVersion"], json!(2));
    assert_eq!(file["data"]["tasks"].as_object().unwrap().len(), 2);
    let archived = &file["data"]["tasks"][&task.id];
    assert_eq!(archived["archived"], json!(true));
    assert!(archived["archivedStamp"]["at"].is_string());
    assert!(archived.get("restoredStamp").is_none());
    let extra: Vec<_> = archived
        .as_object()
        .unwrap()
        .keys()
        .filter(|k| !KEYS_OF_1_5.contains(&k.as_str()))
        .collect();
    assert_eq!(
        extra,
        ["archived", "archivedStamp"],
        "the archive's two keys"
    );
    assert_eq!(
        archived["name"],
        json!(RENAMED),
        "Office PC's rename is still in"
    );
    assert_eq!(
        archived["subtaskTags"].as_object().unwrap().len(),
        3,
        "and 1.4's subtask tags"
    );
    let untouched = &file["data"]["tasks"][&other];
    assert_has_no_new_key(untouched);
    for key in ADDED_IN_1_6 {
        assert!(untouched.get(key).is_none(), "{key}");
    }
    assert_eq!(
        file["data"].as_object().unwrap().len(),
        15,
        "no collection of 1.6's own"
    );
    let on_this_build = run.task();
    assert!(on_this_build.archived && on_this_build.is_live());
    assert_eq!(
        fs::read(device_path(run.cloud.path(), OFFICE)).unwrap(),
        office_bytes,
        "nobody writes Office PC's file but Office PC"
    );
}

/// A 1.4 computer reads Studio's archive and writes it back, in `extra`, as it came. Studio then unarchives: the older
/// archive in that file doesn't bring it back, in this cycle or the next, and a 1.4 build merging the two files agrees.
#[test]
fn c4_an_unarchive_beats_the_archive_a_1_4_computer_kept() {
    let run = Run::studio();
    let task = run.task();
    lock(&run.svc).set_task_archived(&task.id, true).unwrap();
    run.cycle();
    let archived = run.task();
    assert!(archived.archived);
    let read_by_1_4 = |t: &mut Task| {
        let before = serde_json::to_value(&*t).unwrap();
        *t = as_held_by_1_5(t);
        assert_eq!(
            serde_json::to_value(&*t).unwrap(),
            before,
            "1.4 writes the keys back as they came"
        );
    };
    plant(&run, LAPTOP_14, "Laptop (1.4)", read_by_1_4);
    assert!(!run.cycle(), "reading its copy changes nothing");
    assert!(run.task().archived);
    let kept = {
        let (file, _) = read_device(run.cloud.path(), LAPTOP_14);
        file.data.tasks[&task.id].clone()
    };
    assert!(kept.archived);

    lock(&run.svc).set_task_archived(&task.id, false).unwrap();
    run.cycle();
    let unarchived = run.task();
    assert!(!unarchived.archived && unarchived.archived_stamp > kept.archived_stamp);
    let file = raw_file(&run, STUDIO);
    let t = &file["data"]["tasks"][&task.id];
    assert!(
        t.get("archived").is_none(),
        "the unarchive is the clock alone"
    );
    assert!(t["archivedStamp"]["at"].is_string());
    let (_, read) = merged_by_1_5(&kept, &unarchived);
    assert_eq!(read, unarchived, "1.4 merging the copies agrees");
    let settled = run.written(STUDIO).1;
    run.cycle();
    assert_eq!(
        run.written(STUDIO).1,
        settled,
        "the next cycle writes the same file"
    );
    assert!(!run.task().archived);
}

/// A key from a later version, beside an archive made on that version's computer, comes through Studio's merge and
/// back out unchanged with the archive, and stays through the next cycle.
#[test]
fn c4_a_later_versions_key_beside_the_archive_comes_through_the_folder_unchanged() {
    let run = Run::studio();
    let task = run.task();
    let future = json!({"pinned": {"slot": 3, "tags": ["a", {"b": null}]}, "pinnedStamp": {"at": "2026-03-03T11:00:00Z", "by": TABLET_17}});
    let stamp = |at: &str| crate::model::Stamp {
        at: Ts::parse(at).unwrap(),
        by: TABLET_17.to_owned(),
    };
    plant(&run, TABLET_17, "Tablet (1.7)", |t| {
        t.archived = true;
        t.archived_stamp = Some(stamp("2026-03-03T11:00:00Z"));
        for (k, v) in future.as_object().unwrap() {
            t.extra.insert(k.clone(), v.clone());
        }
    });
    assert!(run.cycle(), "the tablet's archive and key arrived");
    let mine = run.task();
    assert!(mine.archived);
    let file = raw_file(&run, STUDIO);
    let t = &file["data"]["tasks"][&task.id];
    for (k, v) in future.as_object().unwrap() {
        assert_eq!(&t[k], v, "{k}");
    }
    assert_eq!(t["archived"], json!(true));
    assert_eq!(t["name"], json!(RENAMED));
    let settled = run.written(STUDIO).1;
    run.cycle();
    assert_eq!(run.written(STUDIO).1, settled);
}
