// set_task_archived, archive_tasks_before and restore_task in the mock, held to the rules and the exact words of the Rust core, so that a
// page test that passes on the mock says something about the real backend. An archived task stays live: it counts everywhere and only can't be
// started. A deleted task comes back for 32 days: a draft by its delete marker moving on, a task deleted with its time by a `restoredStamp`
// later than its `discarded`. Nothing is purged: after 32 days a deletion is only hidden, and a restore is refused.
import { describe, expect, it } from 'vitest';

import { parseIso, toIso } from '../lib/tz';
import type { ArchiveBeforeResult, AuditEntry, Snapshot, Stamp, TaskState, TransitionResult, WithId } from '../lib/types';
import { DEVICE_ID, RECENTLY_DELETED_DAYS, captureData, emptyState, handle, isDiscarded, type MockState } from './ipcMock';

const NOW = '2026-03-12T12:00:00Z';
const DAY = 86_400;

const call = <T,>(s: MockState, cmd: string, a: Record<string, unknown> = {}) => handle(s, cmd, a) as T;
const snap = (s: MockState) => call<Snapshot>(s, 'get_snapshot');
const fails = (s: MockState, cmd: string, a: Record<string, unknown>) => {
  try {
    handle(s, cmd, a);
  } catch (e) {
    return e as { code: string; message: string };
  }
  throw new Error(`${cmd} did not fail`);
};

/**
 * A store at 12 March 2026 with one project and no task. The launch is warm, so a start or a resume asks for no fields. The project has a
 * budget, because only a project with one (or a fixed fee) has figures to show.
 */
function world(): { s: MockState; project: string } {
  const s = emptyState(NOW);
  s.warm = true;
  const project = call<WithId>(s, 'create_project', { input: { name: 'Alpha', color: '#2563eb', billable: true, budgetHours: 40, clientZone: null } }).id;
  return { s, project };
}

interface Seed {
  /** `stopped` unless said. */
  state?: TaskState;
  stoppedAt?: string;
  /** Time entered by hand, as [start, end]. */
  time?: [string, string][];
}

/** A task as the seed says, with its time entered by hand. */
function addTask(s: MockState, project: string, name: string, seed: Seed = {}): string {
  const { id } = call<WithId>(s, 'create_task', { input: { name, projectId: project, description: null } });
  const t = stored(s, id);
  t.state = seed.state ?? 'stopped';
  t.pauseReason = t.state === 'paused' ? { kind: 'user' } : null;
  t.stoppedAt = seed.stoppedAt ?? null;
  for (const [start, end] of seed.time ?? []) call(s, 'add_manual_entry', { input: { taskId: id, start, end, reason: 'seed', allowOverlap: true } });
  return id;
}

/** Two hand-entered stretches on 10 March, 1 h and 30 min, and the stop after them. */
const WORKED: Seed = { stoppedAt: '2026-03-10T12:00:00Z', time: [['2026-03-10T09:00:00Z', '2026-03-10T10:00:00Z'], ['2026-03-10T10:30:00Z', '2026-03-10T11:00:00Z']] };
const WORKED_SECS = 5_400;

const stored = (s: MockState, id: string) => {
  const t = s.tasks.find((x) => x.id === id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
};
const shown = (s: MockState, id: string) => snap(s).tasks.find((t) => t.id === id);
const exactSecs = (s: MockState, project: string): number => snap(s).projects.find((p) => p.id === project)?.figures.exactSecs ?? -1;
const listed = (s: MockState) => snap(s).recentlyDeleted;
const actions = (s: MockState, id: string): string[] => call<AuditEntry[]>(s, 'get_audit', { entityId: id }).filter((e) => e.entity === 'task').map((e) => e.action).sort();
const secsOf = (st: Stamp | undefined): number => {
  if (!st) throw new Error('no stamp');
  return parseIso(st.at);
};
const shows = (s: MockState, taskId: string): string[] => {
  const v = snap(s);
  return [
    v.tasks.some((t) => t.id === taskId) && 'tasks',
    v.segments.some((x) => x.taskId === taskId) && 'segments',
    v.rawSegments.some((x) => x.taskId === taskId) && 'raw segments',
    v.gaps.some((x) => x.taskId === taskId) && 'time away',
    v.pauses.some((x) => x.taskId === taskId) && 'billable pauses',
    v.pauseRequests.some((x) => x.taskId === taskId) && 'pause requests',
  ].filter((x): x is string => x !== false);
};

/** What the backend keeps in the file for a task and never sends: the clocks of archiving, deleting and restoring, and the subtasks' own tags. */
const BOOKKEEPING = ['archivedStamp', 'restoredStamp', 'deletedStamp', 'discarded', 'subtaskTags', 'restored'];

const ARCHIVED = 'this task is archived; unarchive it first';
const NOT_DELETED = "this task isn't deleted";
const TOO_OLD = 'deleted more than 32 days ago; restore a backup instead';
const PROJECT_GONE = "its project was deleted; this task can't be restored";

describe('set_task_archived', () => {
  it('refuses a draft either way and a running task to archive, in the backend’s words, and changes nothing', () => {
    const { s, project } = world();
    const draft = addTask(s, project, 'Draft', { state: 'draft' });
    const running = addTask(s, project, 'Running', { state: 'draft' });
    call(s, 'start_task', { id: running });
    const away = addTask(s, project, 'Running elsewhere', { state: 'running' });
    stored(s, away).runningElsewhere = 'Office PC';
    const before = JSON.stringify(s);
    const draftRefusal = { code: 'conflict', message: "a draft can't be archived; delete the draft instead" };
    expect(fails(s, 'set_task_archived', { id: draft, archived: true })).toEqual(draftRefusal);
    // The words are about archiving, but the refusal is of any call on a draft, as the contract reads: there is nothing to put back either.
    expect(fails(s, 'set_task_archived', { id: draft, archived: false })).toEqual(draftRefusal);
    const runningRefusal = { code: 'conflict', message: 'this task is running; pause or stop it before archiving it' };
    expect(fails(s, 'set_task_archived', { id: running, archived: true })).toEqual(runningRefusal);
    // A task running on another computer is running too.
    expect(fails(s, 'set_task_archived', { id: away, archived: true })).toEqual(runningRefusal);
    expect(fails(s, 'set_task_archived', { id: 'nowhere', archived: true })).toEqual({ code: 'not_found', message: 'task not found' });
    expect(JSON.stringify(s)).toBe(before);
    expect(snap(s).tasks.filter((t) => t.archived)).toEqual([]);
  });

  it('archives a stopped or a paused task, and unarchives in any state, with an audit entry for each change', () => {
    const { s, project } = world();
    const stopped = addTask(s, project, 'Stopped', WORKED);
    const paused = addTask(s, project, 'Paused', { state: 'paused', time: [['2026-03-10T09:00:00Z', '2026-03-10T10:00:00Z']] });
    for (const id of [stopped, paused]) {
      const out = call<Snapshot>(s, 'set_task_archived', { id, archived: true });
      expect(out.tasks.find((t) => t.id === id)?.archived).toBe(true);
    }
    expect(shown(s, stopped)?.state).toBe('stopped');
    expect(shown(s, paused)?.state).toBe('paused');
    expect(actions(s, stopped)).toEqual(['archive']);
    // Unarchiving is allowed whatever the state is, a running one included: another computer may have started it since.
    stored(s, paused).state = 'running';
    for (const id of [stopped, paused]) expect(call<Snapshot>(s, 'set_task_archived', { id, archived: false }).tasks.find((t) => t.id === id)?.archived).toBe(false);
    expect(actions(s, stopped)).toEqual(['archive', 'unarchive']);
    expect(s.audit.filter((e) => e.entity === 'task' && e.entityId === stopped).every((e) => e.by === DEVICE_ID)).toBe(true);
  });

  it('is idempotent: setting what a task already is writes no stamp and no audit entry, and still answers with the snapshot', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Stopped', WORKED);
    expect(call<Snapshot>(s, 'set_task_archived', { id, archived: false }).tasks.find((t) => t.id === id)?.archived).toBe(false);
    expect(stored(s, id).archivedStamp, 'never archived: no clock yet').toBeUndefined();
    expect(actions(s, id)).toEqual([]);

    call(s, 'set_task_archived', { id, archived: true });
    const first = stored(s, id).archivedStamp;
    const entries = s.audit.length;
    const again = call<Snapshot>(s, 'set_task_archived', { id, archived: true });
    expect(again.tasks.find((t) => t.id === id)?.archived).toBe(true);
    expect(stored(s, id).archivedStamp).toEqual(first);
    expect(s.audit).toHaveLength(entries);

    call(s, 'set_task_archived', { id, archived: false });
    const second = stored(s, id).archivedStamp;
    expect(secsOf(second), 'each change moves the clock on, even within a second').toBeGreaterThan(secsOf(first));
    call(s, 'set_task_archived', { id, archived: false });
    expect(stored(s, id).archivedStamp).toEqual(second);
    expect(actions(s, id)).toEqual(['archive', 'unarchive']);
  });

  it('keeps an archived task in the snapshot with its time counting, and hides the backend’s clocks', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Dieline', WORKED);
    const other = addTask(s, project, 'Other', { stoppedAt: '2026-03-09T12:00:00Z', time: [['2026-03-09T09:00:00Z', '2026-03-09T09:20:00Z']] });
    const before = snap(s);
    const out = call<Snapshot>(s, 'set_task_archived', { id, archived: true });
    expect(out.tasks.find((t) => t.id === id)).toMatchObject({ archived: true, unbilledSecs: WORKED_SECS, billedSecs: 0 });
    expect(out.projects.find((p) => p.id === project)?.figures).toEqual(before.projects.find((p) => p.id === project)?.figures);
    expect(out.segments).toEqual(before.segments);
    expect(out.rawSegments).toEqual(before.rawSegments);
    expect(out.tasks.find((t) => t.id === other)).toEqual(before.tasks.find((t) => t.id === other));
    expect(before.tasks.every((t) => t.archived === false)).toBe(true);
    expect(Object.keys(out.tasks.find((t) => t.id === id) ?? {}).filter((k) => BOOKKEEPING.includes(k))).toEqual([]);
  });
});

describe('an archived task', () => {
  it('can’t be started, resumed or continued, and can again once it is unarchived', () => {
    const { s, project } = world();
    const paused = addTask(s, project, 'Paused', { state: 'paused', time: [['2026-03-10T09:00:00Z', '2026-03-10T10:00:00Z']] });
    const stopped = addTask(s, project, 'Stopped', WORKED);
    for (const id of [paused, stopped]) call(s, 'set_task_archived', { id, archived: true });
    const before = JSON.stringify(s);
    const refusal = { code: 'conflict', message: ARCHIVED };
    expect(fails(s, 'resume_task', { id: paused })).toEqual(refusal);
    // Whatever its state: an archived task is never a draft, so "cannot start a task that is stopped" would be the wrong thing to say.
    expect(fails(s, 'start_task', { id: stopped })).toEqual(refusal);
    expect(fails(s, 'start_task', { id: paused })).toEqual(refusal);
    // Continuing is a new task that carries on from the old one.
    expect(fails(s, 'create_task', { input: { name: 'Next', projectId: project, description: null, continuedFrom: stopped } })).toEqual(refusal);
    expect(JSON.stringify(s), 'a refusal changes nothing, not even the ids handed out').toBe(before);
    expect(shown(s, paused)?.state).toBe('paused');

    call(s, 'set_task_archived', { id: paused, archived: false });
    expect(call<TransitionResult>(s, 'resume_task', { id: paused }).snapshot.tasks.find((t) => t.id === paused)?.state).toBe('running');
    call(s, 'set_task_archived', { id: stopped, archived: false });
    const next = call<WithId>(s, 'create_task', { input: { name: 'Next', projectId: project, description: null, continuedFrom: stopped } });
    expect(next.snapshot.tasks.find((t) => t.id === next.id)?.continuedFrom).toBe(stopped);
  });

  it('can be paused, stopped and deleted, and is still archived when it comes back', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Dieline', { ...WORKED, state: 'paused' });
    call(s, 'set_task_archived', { id, archived: true });
    expect(call<Snapshot>(s, 'stop_task', { id }).tasks.find((t) => t.id === id)).toMatchObject({ state: 'stopped', archived: true });
    expect(shown(s, id)).toBeDefined();
    call(s, 'delete_task', { id });
    expect(shown(s, id)).toBeUndefined();
    expect(call<Snapshot>(s, 'restore_task', { id }).tasks.find((t) => t.id === id)).toMatchObject({ state: 'stopped', archived: true });
    expect(fails(s, 'resume_task', { id })).toEqual({ code: 'conflict', message: ARCHIVED });
  });
});

describe('archive_tasks_before', () => {
  const BEFORE = '2026-03-01T00:00:00Z';
  interface Case {
    name: string;
    seed: Seed;
    archives: boolean;
    /** Everything entered by hand is voided after the seed. */
    voided?: boolean;
  }
  const old = (end: string): [string, string] => [`${end.slice(0, 11)}08:00:00Z`, end];
  const cases: Case[] = [
    { name: 'stopped long before', seed: { stoppedAt: '2026-02-20T10:00:00Z', time: [old('2026-02-20T09:30:00Z')] }, archives: true },
    { name: 'stopped a second before', seed: { stoppedAt: '2026-02-28T23:59:59Z' }, archives: true },
    { name: 'with no time, stopped before', seed: { stoppedAt: '2026-02-01T10:00:00Z' }, archives: true },
    { name: 'stopped exactly at the instant', seed: { stoppedAt: BEFORE }, archives: false },
    { name: 'time ending exactly at the instant', seed: { stoppedAt: '2026-02-10T10:00:00Z', time: [['2026-02-28T22:00:00Z', BEFORE]] }, archives: false },
    { name: 'stopped before, time added later for after it', seed: { stoppedAt: '2026-02-10T10:00:00Z', time: [old('2026-03-02T09:00:00Z')] }, archives: false },
    { name: 'stopped before, the later time voided', seed: { stoppedAt: '2026-02-10T10:00:00Z', time: [old('2026-03-02T09:00:00Z')] }, archives: true, voided: true },
    { name: 'stopped after', seed: { stoppedAt: '2026-03-05T10:00:00Z', time: [old('2026-03-05T09:00:00Z')] }, archives: false },
    { name: 'paused and old', seed: { state: 'paused', time: [old('2026-02-01T09:00:00Z')] }, archives: false },
    { name: 'draft', seed: { state: 'draft' }, archives: false },
    { name: 'running', seed: { state: 'running' }, archives: false },
  ];

  function seeded() {
    const { s, project } = world();
    const ids = new Map<string, string>();
    for (const c of cases) {
      const id = addTask(s, project, c.name, c.seed);
      ids.set(c.name, id);
      if (c.voided) for (const seg of s.segments.filter((x) => x.taskId === id)) call(s, 'void_segment', { id: seg.id, reason: 'entered twice' });
    }
    // Not for the bulk: archived already, and deleted.
    const already = addTask(s, project, 'archived already', { stoppedAt: '2026-02-01T10:00:00Z' });
    call(s, 'set_task_archived', { id: already, archived: true });
    const gone = addTask(s, project, 'deleted', { stoppedAt: '2026-02-01T10:00:00Z' });
    call(s, 'delete_task', { id: gone });
    const idOf = (name: string): string => ids.get(name) ?? '';
    return { s, project, idOf, already, gone };
  }

  it('archives exactly the stopped tasks last worked before the instant, which does not itself qualify', () => {
    const { s, idOf, already, gone } = seeded();
    const alreadyStamp = stored(s, already).archivedStamp;
    const entries = s.audit.length;
    const result = call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: BEFORE });
    const want = cases.filter((c) => c.archives).map((c) => idOf(c.name));
    expect(want).toHaveLength(4);
    expect(result.count).toBe(4);
    expect(result.snapshot.tasks.filter((t) => t.archived).map((t) => t.id).sort()).toEqual([...want, already].sort());
    for (const c of cases) expect(shown(s, idOf(c.name))?.archived, c.name).toBe(c.archives);
    expect(stored(s, already).archivedStamp, 'one that is archived keeps its clock').toEqual(alreadyStamp);
    // One change, one audit entry for all of it.
    const bulk = s.audit.slice(entries);
    expect(bulk).toHaveLength(1);
    expect(bulk[0]).toMatchObject({ entity: 'task', action: 'archive', by: DEVICE_ID });
    expect(bulk[0]?.after).toMatchObject({ count: 4 });
    // A deleted task is not live, so it is not archived; it comes back as it was.
    expect(call<Snapshot>(s, 'restore_task', { id: gone }).tasks.find((t) => t.id === gone)?.archived).toBe(false);
  });

  it('counts nothing and writes nothing the second time, or when nothing qualifies', () => {
    const { s } = seeded();
    call(s, 'archive_tasks_before', { before: BEFORE });
    const entries = s.audit.length;
    const stamps = JSON.stringify(s.tasks.map((t) => t.archivedStamp));
    const again = call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: BEFORE });
    expect(again.count).toBe(0);
    expect(again.snapshot.tasks.filter((t) => t.archived)).toHaveLength(5);
    expect(call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: '2000-01-01T00:00:00Z' }).count).toBe(0);
    expect(s.audit).toHaveLength(entries);
    expect(JSON.stringify(s.tasks.map((t) => t.archivedStamp))).toBe(stamps);
  });

  it('takes the task at the boundary with the instant one second later', () => {
    const { s, idOf } = seeded();
    call(s, 'archive_tasks_before', { before: BEFORE });
    const exact = idOf('stopped exactly at the instant');
    expect(shown(s, exact)?.archived).toBe(false);
    expect(call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: '2026-03-01T00:00:01Z' }).count).toBe(2);
    expect(shown(s, exact)?.archived).toBe(true);
    // The other one is "time ending exactly at the instant": its last time end is the instant, which now is before.
    expect(shown(s, idOf('time ending exactly at the instant'))?.archived).toBe(true);
  });

  it('archives a task stopped through the commands only after the instant it stopped at', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Run', { state: 'draft' });
    call(s, 'start_task', { id });
    s.now += 3_600;
    call(s, 'stop_task', { id });
    const stoppedAt = toIso(s.now);
    expect(call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: stoppedAt }).count, 'at the stop itself').toBe(0);
    expect(call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: toIso(s.now + 1) }).count).toBe(1);
    expect(shown(s, id)?.archived).toBe(true);
  });

  it('refuses an instant it can’t read, and changes nothing', () => {
    const { s } = seeded();
    const before = JSON.stringify(s);
    expect(fails(s, 'archive_tasks_before', { before: 'yesterday' })).toMatchObject({ code: 'validation' });
    expect(fails(s, 'archive_tasks_before', {})).toMatchObject({ code: 'validation' });
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe('restore_task', () => {
  it('brings a deleted draft back as it was, by moving its delete marker on, with no restore clock', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Social templates', { state: 'draft' });
    call(s, 'delete_draft', { id });
    expect(shown(s, id)).toBeUndefined();
    expect(listed(s)).toEqual([{ id, name: 'Social templates', projectId: project, deletedAt: NOW, kind: 'draft', loggedSecs: 0 }]);
    const marker = s.deletedTasks[0]?.task.deletedStamp;

    const out = call<Snapshot>(s, 'restore_task', { id });
    expect(out.tasks.find((t) => t.id === id)).toMatchObject({ name: 'Social templates', projectId: project, state: 'draft', archived: false });
    expect(out.recentlyDeleted).toEqual([]);
    expect(s.deletedTasks).toEqual([]);
    const back = stored(s, id);
    expect(secsOf(back.deletedStamp), 'deleted=false comes with a newer stamp').toBeGreaterThan(secsOf(marker));
    expect(back.restoredStamp, 'only a task deleted with its time needs one').toBeUndefined();
    expect(back.discarded).toBeUndefined();
    expect(actions(s, id)).toEqual(['restore']);
    // And it can be deleted and restored again.
    call(s, 'delete_draft', { id });
    expect(listed(s).map((x) => x.id)).toEqual([id]);
    expect(call<Snapshot>(s, 'restore_task', { id }).tasks.some((t) => t.id === id)).toBe(true);
  });

  it('brings a task deleted with its time back, and the time counts again', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Dieline', WORKED);
    // A third stretch that was voided does not come back as time, and is not in the count of what was logged.
    call(s, 'add_manual_entry', { input: { taskId: id, start: '2026-03-10T11:10:00Z', end: '2026-03-10T11:30:00Z', reason: 'seed', allowOverlap: true } });
    const voidedSeg = s.segments.filter((x) => x.taskId === id).at(-1);
    if (!voidedSeg) throw new Error('seed');
    call(s, 'void_segment', { id: voidedSeg.id, reason: 'entered twice' });
    const live = snap(s);
    const segments = live.segments.filter((x) => x.taskId === id);
    expect(exactSecs(s, project)).toBe(WORKED_SECS);
    expect(live.tasks.find((t) => t.id === id)?.unbilledSecs).toBe(WORKED_SECS);

    call(s, 'delete_task', { id });
    expect(shows(s, id)).toEqual([]);
    expect(exactSecs(s, project), 'its time is out of the project too').toBe(0);
    expect(listed(s)).toEqual([{ id, name: 'Dieline', projectId: project, deletedAt: NOW, kind: 'withTime', loggedSecs: WORKED_SECS }]);

    const out = call<Snapshot>(s, 'restore_task', { id });
    expect(out.recentlyDeleted).toEqual([]);
    expect(out.tasks.find((t) => t.id === id)).toMatchObject({ state: 'stopped', stoppedAt: '2026-03-10T12:00:00Z', unbilledSecs: WORKED_SECS, billedSecs: 0 });
    expect(out.segments.filter((x) => x.taskId === id)).toEqual(segments);
    expect(out.projects.find((p) => p.id === project)?.figures.exactSecs).toBe(WORKED_SECS);
    expect(shows(s, id)).toEqual(expect.arrayContaining(['tasks', 'segments', 'raw segments']));
    expect(s.segments.filter((x) => x.taskId === id)).toHaveLength(3);
    expect(actions(s, id)).toEqual(['delete', 'restore']);
    expect(call<AuditEntry[]>(s, 'get_audit', { entityId: id }).find((e) => e.action === 'restore')).toMatchObject({ entity: 'task', by: DEVICE_ID, before: null, after: { name: 'Dieline', project: 'Alpha', state: 'stopped', segments: 3 } });
  });

  it('puts back everything that went with the task, and the link of the tasks that continue it', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Dieline', WORKED);
    const next = addTask(s, project, 'Dieline, again', { state: 'draft' });
    stored(s, next).continuedFrom = id;
    const seg = s.segments.find((x) => x.taskId === id);
    if (!seg) throw new Error('seed');
    const stamp = { at: '2026-03-10T12:30:00Z', by: DEVICE_ID };
    s.pauses.push({ id: 'pause-1', taskId: id, start: '2026-03-10T12:00:00Z', end: '2026-03-10T12:30:00Z', note: '', deleted: false, stamp });
    s.pauseRequests.push({ id: 'request-1', taskId: id, segmentId: seg.id, requestedBy: DEVICE_ID, at: '2026-03-10T12:30:00Z', stamp });
    s.gaps.push({ id: 'gap-1', segmentId: seg.id, taskId: id, deviceId: DEVICE_ID, start: '2026-03-10T09:10:00Z', end: '2026-03-10T09:20:00Z', kind: 'idle', decision: 'keep', decisionStamp: stamp });
    const all = ['tasks', 'segments', 'raw segments', 'time away', 'billable pauses', 'pause requests'];
    expect(shows(s, id)).toEqual(all);

    call(s, 'delete_task', { id });
    expect(shows(s, id)).toEqual([]);
    expect(shown(s, next)?.continuedFrom, 'a task deleted with its time leaves no trace, not even "an earlier task"').toBeNull();

    call(s, 'restore_task', { id });
    expect(shows(s, id)).toEqual(all);
    expect(shown(s, next)?.continuedFrom).toBe(id);
  });

  it('holds the backend’s clocks: discarded only while later than restoredStamp, and a delete after a restore is later again', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Dieline', WORKED);
    call(s, 'delete_task', { id });
    const gone = s.deletedTasks[0]?.task;
    if (!gone) throw new Error('not kept');
    expect(isDiscarded(gone)).toBe(true);
    expect(gone.discarded).toEqual(gone.deletedStamp);
    expect(gone.restoredStamp).toBeUndefined();

    call(s, 'restore_task', { id });
    const back = stored(s, id);
    expect(isDiscarded(back), 'discarded is still there, and older than the restore').toBe(false);
    expect(secsOf(back.restoredStamp)).toBeGreaterThan(secsOf(back.discarded));
    expect(secsOf(back.deletedStamp)).toBeGreaterThan(secsOf(back.discarded));
    expect(back).not.toHaveProperty('restored');
    // It has all of its clocks now, and the page sees none of them.
    expect(back.archivedStamp).toBeUndefined();
    expect(Object.keys(back).filter((k) => BOOKKEEPING.includes(k)).sort()).toEqual(['deletedStamp', 'discarded', 'restoredStamp']);
    expect(Object.keys(shown(s, id) ?? {}).filter((k) => BOOKKEEPING.includes(k))).toEqual([]);

    call(s, 'delete_task', { id });
    const again = s.deletedTasks[0]?.task;
    if (!again) throw new Error('not kept');
    expect(isDiscarded(again)).toBe(true);
    expect(secsOf(again.discarded)).toBeGreaterThan(secsOf(again.restoredStamp));
    expect(listed(s).map((x) => [x.id, x.kind])).toEqual([[id, 'withTime']]);
    expect(parseIso(listed(s)[0]?.deletedAt ?? '')).toBeGreaterThan(parseIso(NOW));
    call(s, 'restore_task', { id });
    expect(isDiscarded(stored(s, id))).toBe(false);
    expect(actions(s, id)).toEqual(['delete', 'delete', 'restore', 'restore']);
  });

  it('counts a draft deleted after it was restored as a draft again, because discarded is older than the restore', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Not started', { state: 'draft' });
    call(s, 'delete_task', { id });
    expect(listed(s)).toMatchObject([{ id, kind: 'withTime', loggedSecs: 0 }]);
    call(s, 'restore_task', { id });
    call(s, 'delete_draft', { id });
    expect(listed(s)).toMatchObject([{ id, kind: 'draft', loggedSecs: 0 }]);
    const gone = s.deletedTasks[0]?.task;
    if (!gone) throw new Error('not kept');
    expect(isDiscarded(gone)).toBe(false);
    expect(call<Snapshot>(s, 'restore_task', { id }).tasks.find((t) => t.id === id)?.state).toBe('draft');
  });

  it('refuses a task that is not deleted, and one that is not there, in the backend’s words', () => {
    const { s, project } = world();
    const id = addTask(s, project, 'Dieline', WORKED);
    const before = JSON.stringify(s);
    expect(fails(s, 'restore_task', { id })).toEqual({ code: 'conflict', message: NOT_DELETED });
    expect(fails(s, 'restore_task', { id: 'nowhere' })).toEqual({ code: 'not_found', message: 'task not found' });
    expect(fails(s, 'restore_task', {})).toMatchObject({ code: 'not_found' });
    expect(JSON.stringify(s)).toBe(before);
    // Restored once, it is not deleted any more.
    call(s, 'delete_task', { id });
    call(s, 'restore_task', { id });
    expect(fails(s, 'restore_task', { id })).toEqual({ code: 'conflict', message: NOT_DELETED });
  });

  it('refuses a task whose project was deleted, and allows one whose project is archived', () => {
    for (const kind of ['draft', 'withTime'] as const) {
      // A paused task, so that resuming it gets as far as the project: a stopped one is refused for its state first.
      const seed: Seed = kind === 'draft' ? { state: 'draft' } : { ...WORKED, state: 'paused' };
      const gone = world();
      const a = addTask(gone.s, gone.project, 'Gone', seed);
      call(gone.s, kind === 'draft' ? 'delete_draft' : 'delete_task', { id: a });
      // With no live task left, and no summary, the project can be deleted.
      call(gone.s, 'delete_project', { id: gone.project });
      const before = JSON.stringify(gone.s);
      expect(fails(gone.s, 'restore_task', { id: a }), kind).toEqual({ code: 'conflict', message: PROJECT_GONE });
      expect(JSON.stringify(gone.s)).toBe(before);
      expect(gone.s.tasks).toEqual([]);

      const archived = world();
      const b = addTask(archived.s, archived.project, 'Archived project', seed);
      call(archived.s, kind === 'draft' ? 'delete_draft' : 'delete_task', { id: b });
      call(archived.s, 'set_project_archived', { id: archived.project, archived: true });
      expect(call<Snapshot>(archived.s, 'restore_task', { id: b }).tasks.some((t) => t.id === b), kind).toBe(true);
      // The task is there, and starting it waits for the project, as for any task of it.
      expect(fails(archived.s, kind === 'draft' ? 'start_task' : 'resume_task', { id: b })).toEqual({ code: 'validation', message: 'project "Alpha" is archived; restore it first' });
    }
  });

  it('is in a backup with the rest of the data: restoring one brings back the deletions it held, and no others', () => {
    const { s, project } = world();
    const a = addTask(s, project, 'Deleted before the backup', WORKED);
    const b = addTask(s, project, 'Deleted after it', WORKED);
    call(s, 'delete_task', { id: a });
    const name = 'z-work-data-2026-03-12.json';
    s.backupData[name] = captureData(s);
    s.backups.push({ name, bytes: s.backupData[name]?.length ?? 0, safety: false });
    call(s, 'delete_task', { id: b });
    expect(listed(s).map((x) => x.id).sort()).toEqual([a, b].sort());

    call(s, 'restore_backup', { name });
    expect(listed(s).map((x) => x.id)).toEqual([a]);
    expect(shown(s, b)?.unbilledSecs).toBe(WORKED_SECS);
    expect(fails(s, 'restore_task', { id: b })).toEqual({ code: 'conflict', message: NOT_DELETED });
    expect(call<Snapshot>(s, 'restore_task', { id: a }).tasks.find((t) => t.id === a)?.unbilledSecs).toBe(WORKED_SECS);
  });
});

describe('recently deleted', () => {
  /** A task deleted just now, by the command its kind says. */
  function deleted(kind: 'draft' | 'withTime') {
    const { s, project } = world();
    const id = addTask(s, project, 'Gone', kind === 'draft' ? { state: 'draft' } : WORKED);
    call(s, kind === 'draft' ? 'delete_draft' : 'delete_task', { id });
    return { s, project, id };
  }

  it.each(['draft', 'withTime'] as const)('lists a task deleted as a %s for 32 days, to the second, and refuses a restore after that', (kind) => {
    const edge = RECENTLY_DELETED_DAYS * DAY;
    // 31 days: listed, and restorable.
    const early = deleted(kind);
    early.s.now += 31 * DAY;
    expect(listed(early.s)).toMatchObject([{ id: early.id, kind, deletedAt: NOW }]);
    expect(call<Snapshot>(early.s, 'restore_task', { id: early.id }).tasks.some((t) => t.id === early.id)).toBe(true);
    // Exactly 32 days: still listed, still restorable.
    const last = deleted(kind);
    last.s.now += edge;
    expect(listed(last.s).map((x) => x.id)).toEqual([last.id]);
    expect(call<Snapshot>(last.s, 'restore_task', { id: last.id }).tasks.some((t) => t.id === last.id)).toBe(true);
    // A second more: hidden, and refused in the backend's words.
    const late = deleted(kind);
    late.s.now += edge + 1;
    expect(listed(late.s)).toEqual([]);
    const before = JSON.stringify(late.s);
    expect(fails(late.s, 'restore_task', { id: late.id })).toEqual({ code: 'conflict', message: TOO_OLD });
    expect(JSON.stringify(late.s)).toBe(before);
  });

  it.each(['draft', 'withTime'] as const)('hides a task deleted as a %s 33 days ago and purges nothing', (kind) => {
    const { s, id } = deleted(kind);
    s.now += 33 * DAY;
    expect(listed(s)).toEqual([]);
    expect(shown(s, id)).toBeUndefined();
    expect(fails(s, 'restore_task', { id })).toEqual({ code: 'conflict', message: TOO_OLD });
    // Hidden, not removed: the records are all still held, and so is what goes in a backup.
    expect(s.deletedTasks.map((d) => d.task.id)).toEqual([id]);
    const saved: unknown = JSON.parse(captureData(s));
    expect(saved).toMatchObject({ deletedTasks: [{ task: { id } }] });
    expect(s.deletedTasks[0]?.segments).toHaveLength(kind === 'draft' ? 0 : 2);
  });

  it('counts the 32 days from the latest deletion, so a task deleted again later is listed again', () => {
    const { s, id } = deleted('withTime');
    s.now += 20 * DAY;
    call(s, 'restore_task', { id });
    s.now += 20 * DAY;
    call(s, 'delete_task', { id });
    s.now += 20 * DAY;
    expect(listed(s).map((x) => [x.id, x.loggedSecs])).toEqual([[id, WORKED_SECS]]);
    expect(call<Snapshot>(s, 'restore_task', { id }).tasks.some((t) => t.id === id)).toBe(true);
  });

  it('lists the newest first, and by id for the same instant, each with its kind and its time', () => {
    const { s, project } = world();
    const a = addTask(s, project, 'Task a', { state: 'draft' });
    const b = addTask(s, project, 'Task b', WORKED);
    const c = addTask(s, project, 'Task c', { state: 'draft' });
    const d = addTask(s, project, 'Task d', { state: 'draft' });
    // The ids sort as the tasks were made. `a` is deleted after `d` in the same second and is listed before it: the tie goes by id, not by deletion order.
    expect([a < b, b < c, c < d]).toEqual([true, true, true]);
    call(s, 'delete_draft', { id: c });
    s.now += 60;
    call(s, 'delete_task', { id: b });
    s.now += 60;
    call(s, 'delete_draft', { id: d });
    call(s, 'delete_draft', { id: a });
    const at = (n: number) => toIso(parseIso(NOW) + n);
    expect(listed(s)).toEqual([
      { id: a, name: 'Task a', projectId: project, deletedAt: at(120), kind: 'draft', loggedSecs: 0 },
      { id: d, name: 'Task d', projectId: project, deletedAt: at(120), kind: 'draft', loggedSecs: 0 },
      { id: b, name: 'Task b', projectId: project, deletedAt: at(60), kind: 'withTime', loggedSecs: WORKED_SECS },
      { id: c, name: 'Task c', projectId: project, deletedAt: NOW, kind: 'draft', loggedSecs: 0 },
    ]);
    // Always sent: a store with no deletion has an empty list.
    expect(snap(world().s).recentlyDeleted).toEqual([]);
  });
});
