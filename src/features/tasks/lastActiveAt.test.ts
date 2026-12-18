// `Task.lastActiveAt` as the mock backend works it out, on the contract's examples E1 to E8 and the rules around them. Every case is run with the mock's
// own commands and its clock, which is set to each moment in turn; what a case expects is the instant worked out by hand.
// The latest of: when the task was made, when its state last changed, and the start and end of each of its segments that still counts.
import { describe, expect, it } from 'vitest';

import { parseIso } from '../../lib/tz';
import type { Snapshot } from '../../lib/types';
import { emptyState, handle, OTHER_DEVICE_ID, type MockState } from '../../mocks/ipcMock';

const DAY = '2026-03-12';
const iso = (hhmm: string): string => `${DAY}T${hhmm}:00Z`;

/** A store with one project, on a warm launch (so that a start asks for nothing), and a clock the cases move. */
function store(hhmm: string): MockState {
  const s = emptyState(iso(hhmm));
  s.projects.push({ id: 'p1', name: 'Project', color: '#2563eb', archived: false, billable: true, budgetHours: null, clientZone: null, createdAt: '2026-01-01T00:00:00Z', hasTasks: true });
  s.warm = true;
  return s;
}
const clock = (s: MockState, hhmm: string): void => {
  s.now = parseIso(iso(hhmm));
};
const call = <T = unknown>(s: MockState, cmd: string, a: Record<string, unknown> = {}): T => handle(s, cmd, a) as T;
/** Makes a task at the clock's moment. */
const create = (s: MockState, name = 'Task'): string => call<{ id: string }>(s, 'create_task', { input: { name, projectId: 'p1', description: null, continuedFrom: null, tags: [] } }).id;
const task = (s: MockState, id: string) => {
  const t = call<Snapshot>(s, 'get_snapshot').tasks.find((x) => x.id === id);
  if (!t) throw new Error(`no task ${id} in the snapshot`);
  return t;
};
/** The `lastActiveAt` the snapshot shows, as a time of that day. */
const lastActive = (s: MockState, id: string): string => task(s, id).lastActiveAt.replace(`${DAY}T`, '').replace(':00Z', '');
/** At `hhmm`, with the task as it is: start, pause and so on. */
const at = (s: MockState, hhmm: string, cmd: string, id: string): void => {
  clock(s, hhmm);
  call(s, cmd, { id });
};
/** Time entered by hand on the task, with the clock moved past its end. */
const addByHand = (s: MockState, id: string, start: string, end: string): string => {
  clock(s, end);
  return call<{ id: string }>(s, 'add_manual_entry', { input: { taskId: id, start: iso(start), end: iso(end), reason: 'by hand' } }).id;
};

describe('lastActiveAt on the contract examples', () => {
  it('E1: a draft made at 10:00 and nothing else is last active at 10:00', () => {
    const s = store('10:00');
    const id = create(s);
    expect(task(s, id).state).toBe('draft');
    expect(lastActive(s, id)).toBe('10:00');
    // The time passing is not activity.
    clock(s, '15:00');
    expect(lastActive(s, id)).toBe('10:00');
  });

  it('E2: made at 09:00, run from 09:05 to 09:50 and paused at 09:50, is last active at 09:50', () => {
    const s = store('09:00');
    const id = create(s);
    at(s, '09:05', 'start_task', id);
    at(s, '09:50', 'pause_task', id);
    expect(task(s, id).state).toBe('paused');
    expect(lastActive(s, id)).toBe('09:50');
    // Still 09:50 an hour later: a paused task does not move.
    clock(s, '10:50');
    expect(lastActive(s, id)).toBe('09:50');
  });

  it('E3: the same task stopped at 11:00, while paused, is last active at 11:00', () => {
    const s = store('09:00');
    const id = create(s);
    at(s, '09:05', 'start_task', id);
    at(s, '09:50', 'pause_task', id);
    at(s, '11:00', 'stop_task', id);
    expect(task(s, id).state).toBe('stopped');
    expect(lastActive(s, id)).toBe('11:00');
  });

  it('E4: a draft made at 08:00 and given the time worked, 06:00 to 07:30, at 12:00 (it becomes paused) is last active at 12:00', () => {
    const s = store('08:00');
    const id = create(s);
    clock(s, '12:00');
    call(s, 'add_draft_time', { input: { taskId: id, start: iso('06:00'), end: iso('07:30'), reason: 'worked earlier' }, then: 'pause' });
    expect(task(s, id).state).toBe('paused');
    // Not the 07:30 the time ended at, and not the 08:00 it was made at: the draft left its state at 12:00.
    expect(lastActive(s, id)).toBe('12:00');
  });

  it('E5: running since 13:00, it is last active at the moment the snapshot is taken, 13:40', () => {
    const s = store('13:00');
    const id = create(s);
    call(s, 'start_task', { id });
    clock(s, '13:40');
    expect(task(s, id).state).toBe('running');
    expect(lastActive(s, id)).toBe('13:40');
    clock(s, '13:55');
    expect(lastActive(s, id)).toBe('13:55');
  });

  it('E6: time of 09:00 to 10:00 corrected to 09:00 to 09:30, with nothing after, is last active at 09:30', () => {
    const s = store('08:00');
    const id = create(s);
    // The task ran from 08:00 and was paused at 08:05, its last change of state. The hour 09:00 to 10:00 is entered by hand, so nothing at 10:00 is a change of state.
    at(s, '08:00', 'start_task', id);
    at(s, '08:05', 'pause_task', id);
    const seg = addByHand(s, id, '09:00', '10:00');
    expect(lastActive(s, id)).toBe('10:00');
    clock(s, '10:30');
    call(s, 'correct_segment', { input: { segmentId: seg, start: iso('09:00'), end: iso('09:30'), reason: 'left early' } });
    expect(lastActive(s, id)).toBe('09:30');
  });

  it('E6, timed: a run from 09:00 to a pause at 10:00, corrected to end at 09:30, is last active at 10:00, because the pause itself was at 10:00', () => {
    const s = store('09:00');
    const id = create(s);
    call(s, 'start_task', { id });
    at(s, '10:00', 'pause_task', id);
    const seg = call<Snapshot>(s, 'get_snapshot').segments.find((x) => x.taskId === id)?.segmentId;
    clock(s, '10:30');
    call(s, 'correct_segment', { input: { segmentId: seg, start: iso('09:00'), end: iso('09:30'), reason: 'left early' } });
    expect(lastActive(s, id)).toBe('10:00');
  });

  it('E7: made at 07:00, run from 08:00 to 08:30 and stopped, with 09:00 to 10:00 added by hand and then voided, is last active at 08:30', () => {
    const s = store('07:00');
    const id = create(s);
    at(s, '08:00', 'start_task', id);
    at(s, '08:30', 'stop_task', id);
    const extra = addByHand(s, id, '09:00', '10:00');
    // Entered by hand and not voided, the hour is time on the task, and its end is when the task was last worked.
    expect(lastActive(s, id)).toBe('10:00');
    clock(s, '11:00');
    call(s, 'void_segment', { id: extra, reason: 'entered on the wrong task' });
    expect(lastActive(s, id)).toBe('08:30');
  });

  it('E8: run from 09:00 to 10:00 and archived at 15:00, is last active at 10:00, and unarchiving at 16:00 does not move it', () => {
    const s = store('09:00');
    const id = create(s);
    call(s, 'start_task', { id });
    at(s, '10:00', 'pause_task', id);
    clock(s, '15:00');
    call(s, 'set_task_archived', { id, archived: true });
    expect(task(s, id).archived).toBe(true);
    expect(lastActive(s, id)).toBe('10:00');
    clock(s, '16:00');
    call(s, 'set_task_archived', { id, archived: false });
    expect(task(s, id).archived).toBe(false);
    expect(lastActive(s, id)).toBe('10:00');
  });
});

describe('lastActiveAt, around the examples', () => {
  it('moves with every change of state: a resume, and the pause that a start on another task makes', () => {
    const s = store('09:00');
    const a = create(s, 'A');
    const b = create(s, 'B');
    call(s, 'start_task', { id: a });
    at(s, '09:30', 'pause_task', a);
    at(s, '10:00', 'resume_task', a);
    expect(lastActive(s, a)).toBe('10:00');
    at(s, '10:45', 'start_task', b);
    // A was paused by the start of B at 10:45, a change of state at that moment.
    expect(task(s, a).state).toBe('paused');
    expect(lastActive(s, a)).toBe('10:45');
    expect(lastActive(s, b)).toBe('10:45');
  });

  it('is not moved by renaming, tagging, deleting and restoring the task, or by a billable pause', () => {
    const s = store('09:00');
    const id = create(s);
    call(s, 'start_task', { id });
    at(s, '09:40', 'pause_task', id);
    clock(s, '12:00');
    call(s, 'patch_task', { id, patch: { name: 'Renamed', tags: ['tag-admin'] } });
    expect(task(s, id)).toMatchObject({ name: 'Renamed', tags: ['tag-admin'] });
    expect(lastActive(s, id)).toBe('09:40');
    // A pause marked as billable is time billed, not time worked: not a segment of the task.
    call(s, 'mark_billable_pause', { input: { taskId: id, start: iso('09:50'), end: iso('10:10'), note: '' } });
    expect(lastActive(s, id)).toBe('09:40');
    clock(s, '13:00');
    call(s, 'delete_task', { id });
    expect(call<Snapshot>(s, 'get_snapshot').tasks.map((t) => t.id)).not.toContain(id);
    clock(s, '14:00');
    call(s, 'restore_task', { id });
    expect(lastActive(s, id)).toBe('09:40');
  });

  it('counts a segment still open on another computer up to that computer\'s last heartbeat, not up to now', () => {
    const s = store('12:00');
    const id = create(s);
    const t = s.tasks.find((x) => x.id === id);
    if (!t) throw new Error('no stored task');
    t.state = 'running';
    t.runningElsewhere = 'LAPTOP';
    s.segments.push({ id: 'seg-laptop', taskId: id, deviceId: OTHER_DEVICE_ID, start: iso('12:05'), end: null, provisionalEnd: iso('12:10') });
    clock(s, '12:30');
    expect(lastActive(s, id)).toBe('12:10');
  });

  it('counts the pause that settles a timer lost on another computer as a change of state, at the moment it is settled', () => {
    const s = store('12:00');
    const id = create(s);
    const t = s.tasks.find((x) => x.id === id);
    if (!t) throw new Error('no stored task');
    t.state = 'running';
    t.runningElsewhere = 'LAPTOP';
    s.segments.push({ id: 'seg-laptop', taskId: id, deviceId: OTHER_DEVICE_ID, start: iso('12:05'), end: null, provisionalEnd: iso('12:10') });
    // Two days later, with nothing heard from the laptop since 12:10: the segment ends at its last known moment, and the task is paused as it is settled.
    s.now = parseIso('2026-03-14T09:00:00Z');
    call(s, 'settle_lost_segment', { segmentId: 'seg-laptop', reason: '' });
    expect(task(s, id)).toMatchObject({ state: 'paused', runningElsewhere: null });
    expect(task(s, id).lastActiveAt).toBe('2026-03-14T09:00:00Z');
  });

  it('is never before the moment the task was made, and a task a seed wrote by hand with no state clock has its stop for the last change of state', () => {
    const s = store('08:00');
    const seeded = { id: 'seed', name: 'Seeded', projectId: 'p1', description: null, state: 'stopped' as const, pauseReason: null, createdAt: iso('07:00'), stoppedAt: iso('11:30'), runningElsewhere: null, continuedFrom: null };
    s.tasks.push(seeded, { ...seeded, id: 'bare', name: 'Bare', state: 'draft', stoppedAt: null });
    expect(lastActive(s, 'seed')).toBe('11:30');
    expect(lastActive(s, 'bare')).toBe('07:00');
  });
});
