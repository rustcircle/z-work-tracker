// set_task_archived, archive_tasks_before, restore_task and the deletes they undo, run through the mock against the same table the Rust core runs
// (fixtures/archive-restore-parity.json, replayed by service.rs: archive_and_restore_follow_the_table_they_share_with_the_mock), so that a page
// test that passes on the mock says something about the real backend. The file's own `comment` describes the format; the replay below follows it
// step by step and, unlike the core's, refuses a key it doesn't know rather than leave it unchecked.
//
// The second half is what the table can't say: the forms of `before` the core reads (`Ts::parse`), and the audit entry of a bulk archive.
//
// Where the mock still differs, on purpose, and the table steers clear of it (its steps are a minute or more apart): the core's clock moves on
// at least a second with every commit, so two deletions in one second are listed in the order they were made, and the mock gives both the same
// instant and lists them by id (archiveRestore.test.ts holds that tie); and the core keeps a deleted task's records in place, where the mock
// moves them to `deletedTasks` (what a page sees is the same).
import { describe, expect, it } from 'vitest';

import type { ArchiveBeforeResult, AuditEntry, Snapshot, WithId } from '../lib/types';
import parity from '../../fixtures/archive-restore-parity.json';
import { emptyState, handle, type MockState } from './ipcMock';

interface Step {
  at?: string;
  cmd: string;
  args: Record<string, unknown>;
  ok?: true;
  error?: { code: string; message: string };
  count?: number;
  audit?: [string, string, string][];
  live?: Record<string, boolean>;
  archived?: Record<string, boolean>;
  tasks?: Record<string, Record<string, unknown>>;
  recentlyDeleted?: unknown[];
}
interface Case {
  name: string;
  steps: Step[];
}
interface SeedTask {
  as: string;
  project: string;
  name: string;
  state: 'draft' | 'running' | 'paused' | 'stopped';
  stoppedAt?: string;
  /** Entered by hand on this computer, as [start, end]. */
  time?: [string, string][];
}
interface Table {
  seed: { now: string; projects: { as: string; name: string; archived?: boolean }[]; tasks: SeedTask[] };
  cases: Case[];
}
const table = parity as unknown as Table;

const STEP_KEYS = new Set(['at', 'cmd', 'args', 'ok', 'error', 'count', 'audit', 'live', 'archived', 'tasks', 'recentlyDeleted']);
/** The one form the table writes an instant in, which the core and `Date.parse` read alike. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const call = <T,>(s: MockState, cmd: string, a: Record<string, unknown> = {}) => handle(s, cmd, a) as T;
const instant = (iso: string): number => {
  expect(iso, 'an instant in the table').toMatch(INSTANT);
  return Date.parse(iso) / 1_000;
};

/** What a command answered with: its reply, or the `{ code, message }` it refused with. A crash is not an answer, and goes on up. */
function answer(s: MockState, cmd: string, args: Record<string, unknown>): { reply: unknown } | { refused: { code: string; message: string } } {
  try {
    return { reply: handle(s, cmd, args) };
  } catch (e) {
    if (typeof e === 'object' && e !== null && !(e instanceof Error) && 'code' in e && 'message' in e) return { refused: e as { code: string; message: string } };
    throw e;
  }
}

/**
 * The seed as the table says: projects in order, tasks in their project with their time entered by hand, then their state and stop as written
 * (`running` is started now, on a launch that has already started something, so it has a timer here), then the projects that are archived. A name
 * is the id the replay gave that record.
 */
function world(): { s: MockState; ids: Map<string, string> } {
  const { seed } = table;
  const s = emptyState(seed.now);
  s.warm = true;
  const ids = new Map<string, string>();
  for (const p of seed.projects) ids.set(p.as, call<WithId>(s, 'create_project', { input: { name: p.name, color: '#336699', billable: true, budgetHours: null, clientZone: null } }).id);
  const idOf = (name: string): string => {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`the table names no record ${name}`);
    return id;
  };
  for (const t of seed.tasks) {
    const { id } = call<WithId>(s, 'create_task', { input: { name: t.name, projectId: idOf(t.project), description: null } });
    ids.set(t.as, id);
    for (const [start, end] of t.time ?? []) call(s, 'add_manual_entry', { input: { taskId: id, start, end, reason: 'seed', allowOverlap: true } });
    if (t.state === 'running') {
      call(s, 'start_task', { id });
    } else if (t.state !== 'draft') {
      const stored = s.tasks.find((x) => x.id === id);
      if (!stored) throw new Error(`no task ${id}`);
      stored.state = t.state;
      stored.pauseReason = t.state === 'paused' ? { kind: 'user' } : null;
      stored.stoppedAt = t.stoppedAt ?? null;
    }
  }
  for (const p of seed.projects) if (p.archived) call(s, 'set_project_archived', { id: idOf(p.as), archived: true });
  return { s, ids };
}

/** `@NAME` strings replaced by the ids the seed gave those records; anything else as it is. */
function withIds<T>(v: T, ids: Map<string, string>): T {
  if (typeof v === 'string') return ((v.startsWith('@') ? ids.get(v.slice(1)) : undefined) ?? v) as T;
  if (Array.isArray(v)) return v.map((x: unknown) => withIds(x, ids)) as T;
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withIds(x, ids)])) as T;
  return v;
}

/** Runs one case on a fresh world and checks every fact its steps state. Returns how many steps it ran. */
function replay(c: Case): number {
  const { s, ids } = world();
  const idOf = (name: string): string => {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`the table names no record ${name}`);
    return id;
  };
  let ran = 0;
  c.steps.forEach((step, i) => {
    const here = `${c.name}, step ${i} (${step.cmd})`;
    expect(Object.keys(step).filter((k) => !STEP_KEYS.has(k)), `${here}: keys the replay doesn't know`).toEqual([]);
    expect((step.ok === true) !== (step.error !== undefined), `${here}: exactly one of ok and error`).toBe(true);
    if (step.at !== undefined) s.now = instant(step.at);
    const known = new Set(s.audit.map((e: AuditEntry) => e.id));

    const out = answer(s, step.cmd, withIds(step.args, ids));
    if (step.error !== undefined) {
      expect('refused' in out ? out.refused : `it answered: ${JSON.stringify(out.reply).slice(0, 80)}`, here).toEqual(step.error);
    } else {
      expect('refused' in out ? `refused: ${JSON.stringify(out.refused)}` : 'answered', here).toBe('answered');
      if (step.count !== undefined) expect((('reply' in out ? out.reply : null) as ArchiveBeforeResult).count, `${here}: count`).toBe(step.count);
    }
    if (step.audit !== undefined) {
      const written = s.audit.filter((e) => !known.has(e.id)).map((e) => [e.entity, e.entityId, e.action]);
      expect(written, `${here}: audit`).toEqual(withIds(step.audit, ids));
    }

    const snap = call<Snapshot>(s, 'get_snapshot');
    const shown = (name: string) => snap.tasks.find((t) => t.id === idOf(name));
    for (const [name, want] of Object.entries(step.live ?? {})) expect(shown(name) !== undefined, `${here}: ${name} live`).toBe(want);
    for (const [name, want] of Object.entries(step.archived ?? {})) expect(shown(name)?.archived, `${here}: ${name} archived`).toBe(want);
    for (const [name, fields] of Object.entries(step.tasks ?? {})) {
      const task = shown(name) as unknown as Record<string, unknown> | undefined;
      expect(task, `${here}: ${name} shown`).toBeDefined();
      for (const [field, want] of Object.entries(fields)) expect(task?.[field], `${here}: ${name}.${field}`).toEqual(want);
    }
    if (step.recentlyDeleted !== undefined) expect(snap.recentlyDeleted, `${here}: recentlyDeleted`).toEqual(withIds(step.recentlyDeleted, ids));
    ran += 1;
  });
  return ran;
}

describe('archive, restore and the deletes they undo, the same table as the backend', () => {
  it.each(table.cases.map((c, i) => [c.name, i] as const))('%s', (_, i) => {
    const c = table.cases[i];
    if (!c) throw new Error(`no case ${i}`);
    expect(replay(c)).toBe(c.steps.length);
  });

  it('replays every case and every step of the table, which is not a short one', () => {
    const steps = table.cases.reduce((sum, c) => sum + replay(c), 0);
    expect(steps).toBe(table.cases.reduce((sum, c) => sum + c.steps.length, 0));
    // The core's replay asks for as many (service.rs).
    expect(steps).toBeGreaterThanOrEqual(40);
    expect(new Set(table.cases.map((c) => c.name)).size, 'case names are the replay\'s only handle on a failure').toBe(table.cases.length);
  });
});

// ---- What the table doesn't say.

/** A store with one stopped task, last worked at the earliest instant there is, so that any `before` after it archives it. */
function oneOldTask(): { s: MockState; id: string } {
  const s = emptyState('2026-03-12T12:00:00Z');
  const project = call<WithId>(s, 'create_project', { input: { name: 'Alpha', color: '#336699', billable: true, budgetHours: null, clientZone: null } }).id;
  const { id } = call<WithId>(s, 'create_task', { input: { name: 'Old', projectId: project, description: null } });
  const stored = s.tasks.find((t) => t.id === id);
  if (!stored) throw new Error('no task');
  stored.state = 'stopped';
  stored.stoppedAt = '0000-01-01T00:00:00Z';
  return { s, id };
}

const INVALID = 'invalid';
/**
 * What `Ts::parse` (time.rs, chrono 0.4.45's `parse_from_rfc3339`) makes of a `before`, each read off that function itself on 2026-12-18:
 * the instant in UTC as `Ts::iso` writes it, or `invalid`. The mock has to refuse the same forms and read the others to the same second, with
 * the same word, since the dialog only ever sends one form but a stored page or a script may not. `0000-01-01T00:00:00Z` is valid too, and has
 * nothing before it, so it has a test of its own below.
 */
const BEFORE_FORMS: [string, string][] = [
  // What the page sends, and what a stored audit entry shows.
  ['2026-03-10T04:00:00Z', '2026-03-10T04:00:00Z'],
  ['2026-03-10T00:00:00-04:00', '2026-03-10T04:00:00Z'],
  ['2026-03-10T08:00:01-04:00', '2026-03-10T12:00:01Z'],
  // Any offset to 23:59, any fraction (cut off, not rounded), `t` and `z` and a space, a leap second as :59, the Unicode minus.
  ['2026-03-10T04:00:00+05:30', '2026-03-09T22:30:00Z'],
  ['2026-03-10T04:00:00+23:59', '2026-03-09T04:01:00Z'],
  ['2026-03-10T04:00:00-23:59', '2026-03-11T03:59:00Z'],
  ['2026-03-10T04:00:00-00:00', '2026-03-10T04:00:00Z'],
  ['2026-03-10T04:00:00−04:00', '2026-03-10T08:00:00Z'],
  ['2026-03-10T04:00:00.999Z', '2026-03-10T04:00:00Z'],
  ['2026-03-10T04:00:00.5-01:00', '2026-03-10T05:00:00Z'],
  ['2026-03-10T04:00:00.123456789012Z', '2026-03-10T04:00:00Z'],
  ['2026-03-10t04:00:00z', '2026-03-10T04:00:00Z'],
  ['2026-03-10 04:00:00Z', '2026-03-10T04:00:00Z'],
  ['2026-03-10T04:00:60Z', '2026-03-10T04:00:59Z'],
  ['2016-12-31T23:59:60Z', '2016-12-31T23:59:59Z'],
  // Dates that do and don't exist.
  ['2024-02-29T00:00:00Z', '2024-02-29T00:00:00Z'],
  ['2000-02-29T00:00:00Z', '2000-02-29T00:00:00Z'],
  ['2026-02-29T00:00:00Z', INVALID],
  ['2100-02-29T00:00:00Z', INVALID],
  ['2026-04-31T00:00:00Z', INVALID],
  ['2026-13-01T00:00:00Z', INVALID],
  ['2026-00-10T00:00:00Z', INVALID],
  ['2026-03-00T00:00:00Z', INVALID],
  // The ends of what the backend can write: the result, offset applied, has to lie between 0000-01-01 and 9999-12-31.
  ['0000-01-01T00:00:00-01:00', '0000-01-01T01:00:00Z'],
  ['0000-01-01T00:00:00+01:00', INVALID],
  ['9999-12-31T23:59:59Z', '9999-12-31T23:59:59Z'],
  ['9999-12-31T23:59:59+01:00', '9999-12-31T22:59:59Z'],
  ['9999-12-31T23:59:59-01:00', INVALID],
  // What `Date.parse` takes and the core doesn't: dates alone, no offset, no seconds, other layouts, and every kind of number or word.
  ['2026-03-10', INVALID],
  ['2026-03-10T04:00:00', INVALID],
  ['2026-03-10T04:00Z', INVALID],
  ['2026-3-10T04:00:00Z', INVALID],
  ['March 10, 2026', INVALID],
  ['2026/03/10', INVALID],
  ['Tue, 10 Mar 2026 04:00:00 GMT', INVALID],
  ['20260310T040000Z', INVALID],
  ['1773115200', INVALID],
  ['1773115200000', INVALID],
  ['', INVALID],
  ['not a date', INVALID],
  // Offsets and edges of the clock that aren't RFC 3339, and anything around a good one.
  ['2026-03-10T04:00:00+24:00', INVALID],
  ['2026-03-10T04:00:00+05:60', INVALID],
  ['2026-03-10T04:00:00+0530', INVALID],
  ['2026-03-10T04:00:00+05', INVALID],
  ['2026-03-10T04:00:00UTC', INVALID],
  ['2026-03-10T04:00:00 Z', INVALID],
  ['2026-03-10T24:00:00Z', INVALID],
  ['2026-03-10T04:60:00Z', INVALID],
  ['2026-03-10T04:00:61Z', INVALID],
  ['2026-03-10T04:00:00.Z', INVALID],
  ['2026-03-10T04:00:00ZZ', INVALID],
  [' 2026-03-10T04:00:00Z', INVALID],
  ['2026-03-10T04:00:00Z ', INVALID],
  ['2026-03-10T04:00:00Z\n', INVALID],
  ['２０２６-03-10T04:00:00Z', INVALID],
];

describe('archive_tasks_before reads its instant as the core does', () => {
  it.each(BEFORE_FORMS)('%j is %s', (before, want) => {
    const { s, id } = oneOldTask();
    const out = answer(s, 'archive_tasks_before', { before });
    if (want === INVALID) {
      expect(out).toEqual({ refused: { code: 'validation', message: 'the date is not a valid time' } });
      expect(s.tasks.find((t) => t.id === id)?.archived, 'a refusal changes nothing').toBeFalsy();
      expect(s.audit.filter((e) => e.action === 'archive')).toEqual([]);
      return;
    }
    expect(out).toMatchObject({ reply: { count: 1 } });
    // The entry has the instant the way `Ts` writes it, whatever form it came in, so every device reads one thing.
    expect(s.audit.filter((e) => e.action === 'archive').map((e) => e.after)).toEqual([{ archivedBefore: want, count: 1, taskIds: [id] }]);
  });

  it('refuses a missing or a non-text instant in the same words, and the earliest instant has nothing before it', () => {
    const { s } = oneOldTask();
    const refused = { refused: { code: 'validation', message: 'the date is not a valid time' } };
    for (const args of [{}, { before: null }, { before: 1_773_115_200 }, { before: ['2026-03-10T04:00:00Z'] }]) expect(answer(s, 'archive_tasks_before', args)).toEqual(refused);
    expect(answer(s, 'archive_tasks_before', { before: '0000-01-01T00:00:00Z' })).toMatchObject({ reply: { count: 0 } });
    expect(s.audit.filter((e) => e.action === 'archive')).toEqual([]);
  });
});

describe('the audit entry of a bulk archive', () => {
  /** Stopped tasks with ids as long as the core's (UUIDs), added to the store directly: a few thousand through `create_task` would take as many snapshots. */
  function many(count: number): { s: MockState; ids: string[] } {
    const { s } = oneOldTask();
    const proto = s.tasks[0];
    if (!proto) throw new Error('no task');
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = `${(count - i).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
      s.tasks.push({ ...proto, id, name: `Task ${i}` });
      ids.push(id);
    }
    return { s, ids };
  }
  const bulk = (s: MockState): AuditEntry[] => s.audit.filter((e) => e.entity === 'task' && e.action === 'archive' && e.entityId === '');

  it('lists the tasks by id, whatever order they were made in, with the count of them all', () => {
    // Made in descending id order, so an entry in the order of the store would show them backwards.
    const { s, ids } = many(5);
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));
    expect(call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: '2026-03-10T00:00:00-04:00' }).count).toBe(6);
    const [entry] = bulk(s);
    const after = entry?.after as { archivedBefore: string; count: number; taskIds: string[] };
    expect(after.archivedBefore).toBe('2026-03-10T04:00:00Z');
    expect(after.count).toBe(6);
    expect(after.taskIds).toEqual([...s.tasks.map((t) => t.id)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(entry).toMatchObject({ entity: 'task', entityId: '', action: 'archive', reason: '', before: null });
  });

  it('stops listing before the entry gets too large for a device to read, and counts them all', () => {
    // 36-character ids take 39 bytes of JSON, quotes and comma included: 1,700 of them are 66,300, past the 64 KiB an entry may take.
    const { s, ids } = many(1_700);
    expect(call<ArchiveBeforeResult>(s, 'archive_tasks_before', { before: '2026-03-10T00:00:00Z' }).count).toBe(1_701);
    const [entry] = bulk(s);
    const after = entry?.after as { count: number; taskIds: string[] };
    expect(after.count).toBe(1_701);
    const all = [...ids, s.tasks[0]?.id ?? ''].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    // The first ones in id order, and the most of them that fit in 64 KiB less 1 KiB (`BULK_ARCHIVE_IDS_BYTES`), in the JSON they are written in.
    const room = 64 * 1_024 - 1_024;
    const bytes = (list: string[]): number => new TextEncoder().encode(JSON.stringify(list)).length;
    expect(after.taskIds.length).toBeGreaterThan(1_000);
    expect(after.taskIds.length).toBeLessThan(1_701);
    expect(after.taskIds).toEqual(all.slice(0, after.taskIds.length));
    expect(bytes(after.taskIds)).toBeLessThanOrEqual(room);
    // (The core counts a comma after the last id as well, so the next one is refused when its list reaches the room itself.)
    expect(bytes(all.slice(0, after.taskIds.length + 1)), 'one more would not fit').toBeGreaterThanOrEqual(room);
    expect(new TextEncoder().encode(JSON.stringify(entry?.after)).length, 'the whole entry stays under what a device reads').toBeLessThan(64 * 1_024);
  });
});
