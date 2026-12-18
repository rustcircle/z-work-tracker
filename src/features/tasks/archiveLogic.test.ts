// The rule of "Archive old tasks": which stopped tasks a chosen day archives, and the instant that day starts at. Each time is worked out by hand.
import { describe, expect, it } from 'vitest';

import { parseIso } from '../../lib/tz';
import type { RawSegment, Task } from '../../lib/types';
import { fullTask } from '../../mocks/factories';
import { DEFAULT_ARCHIVE_DAYS, cutoffOf, defaultArchiveDay, hasArchivable, isArchiveDay, lastSegmentEnds, lastWorkedSec, tasksArchivedBefore } from './archiveLogic';

const at = (iso: string): number => parseIso(iso);
const task = (o: Partial<Task> & Pick<Task, 'id'>): Task => fullTask({ projectId: 'p1', state: 'stopped', ...o });
const seg = (taskId: string, start: string, end: string | null, voided = false): Pick<RawSegment, 'taskId' | 'start' | 'end' | 'voided'> => ({ taskId, start, end, voided });
const ids = (tasks: readonly Task[]): string[] => tasks.map((t) => t.id);

describe('defaultArchiveDay', () => {
  it('is 90 days before today, counted on the calendar of the zone the page shows days in', () => {
    expect(DEFAULT_ARCHIVE_DAYS).toBe(90);
    // 12 March 2026, 23:30 UTC. 90 days before 12 March is 12 December 2025.
    expect(defaultArchiveDay(at('2026-03-12T23:30:00Z'), 'UTC')).toBe('2025-12-12');
    // It is already the 13th in Auckland (UTC+13 in March), so the day moves with the zone.
    expect(defaultArchiveDay(at('2026-03-12T23:30:00Z'), 'Pacific/Auckland')).toBe('2025-12-13');
    // And it is still the 12th in Honolulu (UTC-10).
    expect(defaultArchiveDay(at('2026-03-13T05:00:00Z'), 'Pacific/Honolulu')).toBe('2025-12-12');
  });

  it('counts calendar days across a leap day', () => {
    // 2028 is a leap year: 90 days before 1 May 2028 is 1 February 2028.
    expect(defaultArchiveDay(at('2028-05-01T12:00:00Z'), 'UTC')).toBe('2028-02-01');
  });
});

describe('isArchiveDay', () => {
  it('accepts a real day from 2000 to 2099 and nothing a half-typed year makes', () => {
    expect(isArchiveDay('2026-03-12')).toBe(true);
    expect(isArchiveDay('2000-01-02')).toBe(true);
    expect(isArchiveDay('2099-12-31')).toBe(true);
    for (const typing of ['0002-03-12', '0020-03-12', '0202-03-12', '1999-12-31', '2100-01-01', '2026-02-30', '2026-13-01', '', '2026-03']) expect(isArchiveDay(typing), typing).toBe(false);
  });
});

describe('cutoffOf', () => {
  it('is the instant the day starts at in the zone, not at UTC midnight', () => {
    expect(cutoffOf('2026-02-11', 'UTC')).toBe(at('2026-02-11T00:00:00Z'));
    // Auckland is UTC+13 in February: its 11 February begins at 11:00 UTC on the 10th.
    expect(cutoffOf('2026-02-11', 'Pacific/Auckland')).toBe(at('2026-02-10T11:00:00Z'));
    // Honolulu is UTC-10: its 11 February begins at 10:00 UTC the same day.
    expect(cutoffOf('2026-02-11', 'Pacific/Honolulu')).toBe(at('2026-02-11T10:00:00Z'));
  });
});

describe('lastSegmentEnds', () => {
  const now = at('2026-03-12T12:00:00Z');

  it('is the latest end of each task, whatever order the segments come in', () => {
    const ends = lastSegmentEnds([seg('a', '2026-03-01T09:00:00Z', '2026-03-01T10:00:00Z'), seg('a', '2026-03-03T09:00:00Z', '2026-03-03T11:00:00Z'), seg('a', '2026-03-02T09:00:00Z', '2026-03-02T10:00:00Z'), seg('b', '2026-02-01T09:00:00Z', '2026-02-01T09:30:00Z')], now);
    expect(Object.fromEntries(ends)).toEqual({ a: at('2026-03-03T11:00:00Z'), b: at('2026-02-01T09:30:00Z') });
  });

  it('leaves a voided segment out, so a task whose only time was voided has none', () => {
    const ends = lastSegmentEnds([seg('a', '2026-03-01T09:00:00Z', '2026-03-01T10:00:00Z'), seg('a', '2026-03-09T09:00:00Z', '2026-03-09T10:00:00Z', true), seg('v', '2026-03-09T09:00:00Z', '2026-03-09T10:00:00Z', true)], now);
    expect(Object.fromEntries(ends)).toEqual({ a: at('2026-03-01T10:00:00Z') });
  });

  it('ends a segment that is still open now, and never before it began', () => {
    expect(lastSegmentEnds([seg('a', '2026-03-12T09:00:00Z', null)], now).get('a')).toBe(now);
    expect(lastSegmentEnds([seg('a', '2026-03-12T13:00:00Z', null)], now).get('a')).toBe(at('2026-03-12T13:00:00Z'));
  });
});

describe('lastWorkedSec', () => {
  const stop = '2026-03-01T12:00:00Z';
  const ends = new Map([['a', at('2026-03-05T10:00:00Z')]]);

  it('is the later of the stop and the end of the last segment', () => {
    // Time added by hand after the stop, for a day after it, is the last work.
    expect(lastWorkedSec({ id: 'a', stoppedAt: stop }, ends)).toBe(at('2026-03-05T10:00:00Z'));
    // A stop after every segment is the last work.
    expect(lastWorkedSec({ id: 'a', stoppedAt: '2026-03-09T12:00:00Z' }, ends)).toBe(at('2026-03-09T12:00:00Z'));
  });

  it('is the stop alone for a task with no time, and the time alone for one with no stop', () => {
    expect(lastWorkedSec({ id: 'none', stoppedAt: stop }, ends)).toBe(at(stop));
    expect(lastWorkedSec({ id: 'a', stoppedAt: null }, ends)).toBe(at('2026-03-05T10:00:00Z'));
  });

  it('is nothing for a task with neither', () => {
    expect(lastWorkedSec({ id: 'none', stoppedAt: null }, ends)).toBeNull();
  });
});

describe('tasksArchivedBefore', () => {
  const cutoff = at('2026-03-10T00:00:00Z');
  const none = new Map<string, number>();

  it('takes a stopped task last worked before the cutoff, by its stop alone when it has no time', () => {
    const tasks = [task({ id: 'old', stoppedAt: '2026-03-09T23:59:59Z' }), task({ id: 'new', stoppedAt: '2026-03-10T08:00:00Z' })];
    expect(ids(tasksArchivedBefore(tasks, none, cutoff))).toEqual(['old']);
  });

  it('a task last worked at the very instant of the cutoff is not before it', () => {
    expect(ids(tasksArchivedBefore([task({ id: 'at', stoppedAt: '2026-03-10T00:00:00Z' }), task({ id: 'just', stoppedAt: '2026-03-09T23:59:59Z' })], none, cutoff))).toEqual(['just']);
  });

  it('weighs the end of its time against the stop: later time kept it, earlier time did not', () => {
    const tasks = [
      // Stopped on the 1st, but time was added by hand for the 11th: worked after the cutoff.
      task({ id: 'added-later', stoppedAt: '2026-03-01T12:00:00Z' }),
      // Stopped on the 11th, whatever its time says.
      task({ id: 'stopped-later', stoppedAt: '2026-03-11T12:00:00Z' }),
      task({ id: 'all-old', stoppedAt: '2026-03-02T12:00:00Z' }),
    ];
    const ends = new Map([
      ['added-later', at('2026-03-11T10:00:00Z')],
      ['stopped-later', at('2026-03-02T10:00:00Z')],
      ['all-old', at('2026-03-02T11:00:00Z')],
    ]);
    expect(ids(tasksArchivedBefore(tasks, ends, cutoff))).toEqual(['all-old']);
  });

  it('only a stopped task that is not archived yet, never a draft, a paused, a running or an archived one', () => {
    const old = '2026-01-01T00:00:00Z';
    const tasks = [
      task({ id: 'stopped', stoppedAt: old }),
      task({ id: 'draft', state: 'draft', stoppedAt: old }),
      task({ id: 'paused', state: 'paused', stoppedAt: old }),
      task({ id: 'running', state: 'running', stoppedAt: old }),
      task({ id: 'already', archived: true, stoppedAt: old }),
    ];
    expect(ids(tasksArchivedBefore(tasks, none, cutoff))).toEqual(['stopped']);
  });

  it('leaves a task with no stop and no time alone', () => {
    expect(tasksArchivedBefore([task({ id: 'blank', stoppedAt: null })], none, cutoff)).toEqual([]);
  });

  it('is the same set whatever the order of the tasks, and does not change them', () => {
    const tasks = [task({ id: 'b', stoppedAt: '2026-01-02T00:00:00Z' }), task({ id: 'a', stoppedAt: '2026-01-01T00:00:00Z' })];
    const copy = structuredClone(tasks);
    expect(ids(tasksArchivedBefore(tasks, none, cutoff))).toEqual(['b', 'a']);
    expect(ids(tasksArchivedBefore([...tasks].reverse(), none, cutoff)).sort()).toEqual(['a', 'b']);
    expect(tasks).toEqual(copy);
  });

  it('the cutoff of a zone east of UTC keeps a task worked in the evening before it, as the backend does with that instant', () => {
    // Worked until 12:30 UTC on 10 February: 01:30 on the 11th in Auckland.
    const worked = new Map([['x', at('2026-02-10T12:30:00Z')]]);
    const x = task({ id: 'x', stoppedAt: '2026-02-10T12:30:00Z' });
    // Auckland's 11 February starts at 11:00 UTC on the 10th, which is before the work: not archived there.
    expect(tasksArchivedBefore([x], worked, cutoffOf('2026-02-11', 'Pacific/Auckland'))).toEqual([]);
    // UTC's 11 February starts at 00:00 UTC, after the work: archived.
    expect(ids(tasksArchivedBefore([x], worked, cutoffOf('2026-02-11', 'UTC')))).toEqual(['x']);
  });
});

describe('hasArchivable', () => {
  it('is true only while a stopped task is not archived', () => {
    expect(hasArchivable([task({ id: 'a' })])).toBe(true);
    expect(hasArchivable([task({ id: 'a', archived: true }), task({ id: 'b', state: 'paused' }), task({ id: 'c', state: 'draft' })])).toBe(false);
    expect(hasArchivable([])).toBe(false);
  });
});
