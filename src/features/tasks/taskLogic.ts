// Pure rules for the task panel: form validation, which controls a card enables, and the wording of
// pause reasons. Kept free of React so it is easy to test.
import { docHasText } from '../../lib/docText';
import type { LaunchState, PauseReason, PauseRequest, Project, RequiredField, RichDoc, Segment, Tag, Task } from '../../lib/types';

export interface TaskDraft {
  name: string;
  projectId: string;
  description: RichDoc;
  /** Chosen tag ids. Missing means none. */
  tags?: readonly string[];
}

export interface TaskErrors {
  name: string | null;
  project: string | null;
  description: string | null;
  tags: string | null;
  /** Required fields still empty, in the order the form shows them (name, project, description, tags). */
  missing: RequiredField[];
  /** Everything needed to Start is present. */
  ok: boolean;
  /** Name and project are present, which is all a draft needs. */
  draftOk: boolean;
}

/** Fields that must be filled before Start: name and project always, the rest as the launch requires. */
export function requiredToStart(launch: Pick<LaunchState, 'warm' | 'coldRequired'>): RequiredField[] {
  return launch.warm ? ['name', 'project'] : [...new Set<RequiredField>(['name', 'project', ...launch.coldRequired])];
}

/** The order the form lists its required fields in, which is also the order of the backend's list. */
const REQUIRED_ORDER: readonly RequiredField[] = ['name', 'project', 'description', 'tags'];

/** How a missing field reads in "To start, enter ...". */
const FIELD_NOUN: Record<RequiredField, string> = { name: 'a task name', project: 'a project', description: 'a description', tags: 'at least one tag' };

/** A tag counts only while it is live: a deleted tag is no tag. */
const liveCount = (ids: readonly string[], tags: readonly Pick<Tag, 'id' | 'deleted'>[]): number => ids.filter((id) => tags.some((t) => t.id === id && !t.deleted)).length;

export function validateTask(
  draft: TaskDraft,
  projects: readonly Project[],
  allowArchivedId: string | null = null,
  required: readonly RequiredField[] = ['name', 'project'],
  tags: readonly Pick<Tag, 'id' | 'deleted'>[] = [],
): TaskErrors {
  const name = draft.name.trim() === '' ? 'Enter a task name.' : null;
  let project: string | null = null;
  if (draft.projectId === '') project = 'Choose a project.';
  else {
    const p = projects.find((x) => x.id === draft.projectId);
    if (!p) project = 'Choose a project.';
    else if (p.archived && p.id !== allowArchivedId) project = `Project "${p.name}" is archived. Restore it or pick another.`;
  }
  const description = required.includes('description') && !docHasText(draft.description) ? 'Describe the task. A blank or spaces-only description does not count.' : null;
  const tagError = required.includes('tags') && liveCount(draft.tags ?? [], tags) === 0 ? 'Choose at least one tag.' : null;
  const missing = REQUIRED_ORDER.filter((f) => (f === 'name' ? name : f === 'project' ? project : f === 'description' ? description : tagError) !== null);
  return { name, project, description, tags: tagError, missing, ok: missing.length === 0, draftOk: name === null && project === null };
}

/** Names of the fields still missing for Start, in the form's order. */
export function missingText(e: Pick<TaskErrors, 'missing'>): string {
  const parts = e.missing.map((f) => FIELD_NOUN[f]);
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** Required fields a stored task still lacks, for a cold launch. */
export function coldMissing(task: Task, launch: Pick<LaunchState, 'warm' | 'coldRequired'>, tags: readonly Pick<Tag, 'id' | 'deleted'>[] = []): RequiredField[] {
  if (launch.warm) return [];
  return requiredToStart(launch).filter((f) => (f === 'name' ? task.name.trim() === '' : f === 'project' ? task.projectId === '' : f === 'description' ? !docHasText(task.description) : liveCount(task.tags, tags) === 0));
}

export interface Control {
  enabled: boolean;
  why: string | null;
}

export interface Controls {
  start: Control;
  pause: Control;
  resume: Control;
  stop: Control;
}

const on: Control = { enabled: true, why: null };
const off = (why: string): Control => ({ enabled: false, why });

/**
 * Why an archived task can't be started or resumed, in the card's words. The backend refuses it first of all, whatever the state, with
 * `this task is archived; unarchive it first`, and a continuation of it the same way.
 */
export const ARCHIVED_WHY = 'This task is archived. Unarchive it first.';

/** Exactly one of the four buttons set is live per state, as the spec lays out. */
export function controlsFor(
  task: Task,
  project: Project | undefined,
  launch: Pick<LaunchState, 'warm' | 'coldRequired'> = { warm: true, coldRequired: [] },
  tags: readonly Pick<Tag, 'id' | 'deleted'>[] = [],
): Controls {
  const projectBlock = !project ? 'This task has no project.' : project.archived ? `Project "${project.name}" is archived. Restore it first.` : null;
  const archivedBlock = task.archived ? ARCHIVED_WHY : null;
  const wrongState = (needs: string) => off(`Only available when the task is ${needs}.`);
  switch (task.state) {
    case 'draft': {
      const missing = coldMissing(task, launch, tags);
      const coldBlock = missing.length > 0 ? `The first start after launch needs ${missing.join(', ')}. Edit the task to add ${missing.length > 1 || missing[0] === 'tags' ? 'them' : 'it'}.` : null;
      const startBlock = archivedBlock ?? projectBlock ?? coldBlock;
      return { start: startBlock ? off(startBlock) : on, pause: wrongState('running'), resume: wrongState('paused'), stop: off('Start the task first.') };
    }
    case 'running':
      if (task.runningElsewhere) {
        return { start: wrongState('a draft'), pause: off(`Running on ${task.runningElsewhere}. Pause it there, or ask for a pause from here.`), resume: wrongState('paused'), stop: on };
      }
      return { start: wrongState('a draft'), pause: on, resume: wrongState('paused'), stop: on };
    case 'paused':
      // Cold: Resume opens a form for a new linked task, so the old project does not matter. An archived task is put away, so neither way is open to it.
      return { start: wrongState('a draft'), pause: wrongState('running'), resume: archivedBlock ? off(archivedBlock) : !launch.warm ? on : projectBlock ? off(projectBlock) : on, stop: on };
    case 'stopped':
      return { start: off('This task is finished.'), pause: off('This task is finished.'), resume: off('This task is finished.'), stop: off('This task is finished.') };
  }
}

/** A task that can be archived: stopped or paused, and not archived already. A draft is deleted instead, and a running task is paused or stopped first. */
export const canArchive = (task: Pick<Task, 'state' | 'archived'>): boolean => !task.archived && (task.state === 'stopped' || task.state === 'paused');

/**
 * A task the rail keeps under "Archived" instead of in its list: archived, and stopped or paused. An archived task that is running (another
 * computer started it after this one archived it) stays in view with its timer, and a draft never is archived.
 */
export const inArchiveSection = (task: Pick<Task, 'state' | 'archived'>): boolean => task.archived && (task.state === 'stopped' || task.state === 'paused');

export function pauseReasonText(reason: PauseReason | null, tasks: ReadonlyMap<string, Task>): string | null {
  if (!reason) return null;
  switch (reason.kind) {
    case 'user':
      return 'Paused by you.';
    case 'autoPaused': {
      const by = tasks.get(reason.byTaskId);
      return `Auto-paused because "${by?.name ?? 'another task'}" was started.`;
    }
    case 'appQuit':
      return 'Paused when the app was closed. Time stopped at that moment.';
    case 'crashRecovery':
      return 'Paused after the app closed unexpectedly. Time counts up to the last moment the app was seen running.';
    case 'syncReconciled':
      return 'Paused while merging with another device.';
    case 'backupRestored':
      return 'Paused: the restored backup held this running. Time stopped at the last moment the backup knows about.';
    case 'remoteRequest':
      return 'Paused because another device asked for it. Time stopped at the moment of the request.';
  }
}

export const STATE_LABEL: Record<Task['state'], string> = { draft: 'Draft', running: 'Running', paused: 'Paused', stopped: 'Stopped' };

/**
 * The pause request that is still waiting for a task running on another device, or null. A request belongs to
 * one open segment: when the other device has stopped and started again, an older request no longer counts.
 */
export function waitingPauseRequest(task: Task, requests: readonly PauseRequest[], segments: readonly Pick<Segment, 'id' | 'segmentId' | 'taskId' | 'end'>[]): PauseRequest | null {
  if (!task.runningElsewhere) return null;
  const mine = requests.filter((r) => r.taskId === task.id);
  if (mine.length === 0) return null;
  const open = segments.filter((x) => x.taskId === task.id && x.end === null).flatMap((x) => [x.id, x.segmentId ?? x.id]);
  // With the other device's open segment on screen, only a request about it counts; without it, the newest does.
  const matching = open.length > 0 ? mine.filter((r) => open.includes(r.segmentId)) : mine;
  return matching.reduce<PauseRequest | null>((best, r) => (best === null || r.at > best.at ? r : best), null);
}
