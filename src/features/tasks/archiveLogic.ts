// The rule of "Archive old tasks", as the backend applies it (`archive_tasks_before`), so that the dialog can say how many tasks it will
// archive before it is confirmed. A task is archived when it is stopped, not archived yet, and was last worked before a cutoff instant,
// where "last worked" is the later of its stop and the end of the last segment that counts on it. Pure, so it is tested on its own.
import { addDays, dayOf, isDay, parseIso, startOfDay } from '../../lib/tz';
import type { RawSegment, Task } from '../../lib/types';

/** The dialog opens on the day this many days before today. */
export const DEFAULT_ARCHIVE_DAYS = 90;

/** The first and the last day that can be chosen: far enough out to cover every task, and near enough that no half-typed year (0002, 0020, 0202) is taken for a date. */
export const FIRST_ARCHIVE_DAY = '2000-01-02';
export const LAST_ARCHIVE_DAY = '2099-12-31';

/** The day the dialog opens on: 90 days before today, in the zone the page shows days in. */
export const defaultArchiveDay = (nowSec: number, zone: string): string => addDays(dayOf(nowSec, zone), -DEFAULT_ARCHIVE_DAYS);

/** A day that can be chosen: a real `YYYY-MM-DD` between the first and the last day. A date field reports each year as it is typed (0002, 0020, 0202, 2026). */
export const isArchiveDay = (day: string): boolean => day >= FIRST_ARCHIVE_DAY && day <= LAST_ARCHIVE_DAY && isDay(day);

/** The instant the chosen day starts at in `zone`: what the backend is given as `before`, and what a task's last work is compared with. */
export const cutoffOf = (day: string, zone: string): number => startOfDay(day, zone);

/**
 * When the time on each task last ended, by task id: the latest end among its segments that count, after any correction. A voided
 * segment does not count, and a segment still open ends now.
 */
export function lastSegmentEnds(segments: readonly Pick<RawSegment, 'taskId' | 'start' | 'end' | 'voided'>[], nowSec: number): Map<string, number> {
  const ends = new Map<string, number>();
  for (const s of segments) {
    if (s.voided) continue;
    const start = parseIso(s.start);
    const end = s.end === null ? Math.max(nowSec, start) : Math.max(parseIso(s.end), start);
    const latest = ends.get(s.taskId);
    if (latest === undefined || end > latest) ends.set(s.taskId, end);
  }
  return ends;
}

/** When a task was last worked, in seconds: its stop or the end of its last segment, whichever is later. Null for a task with neither. */
export function lastWorkedSec(task: Pick<Task, 'id' | 'stoppedAt'>, ends: ReadonlyMap<string, number>): number | null {
  const stop = task.stoppedAt === null ? Number.NaN : parseIso(task.stoppedAt);
  const segment = ends.get(task.id);
  if (Number.isNaN(stop)) return segment ?? null;
  return segment === undefined ? stop : Math.max(stop, segment);
}

/**
 * The tasks `archive_tasks_before(cutoff)` archives: stopped, not archived yet, and last worked before `cutoff` (a task last worked at the
 * very instant is not before it). A task with no stop and no time has no last work and is left alone. Drafts, paused and running tasks never are.
 */
export function tasksArchivedBefore<T extends Pick<Task, 'id' | 'state' | 'archived' | 'stoppedAt'>>(tasks: readonly T[], ends: ReadonlyMap<string, number>, cutoff: number): T[] {
  return tasks.filter((t) => {
    if (t.state !== 'stopped' || t.archived) return false;
    const last = lastWorkedSec(t, ends);
    return last !== null && last < cutoff;
  });
}

/** Whether any task could be archived by date at all: a stopped task that isn't archived. The dialog is only offered then. */
export const hasArchivable = (tasks: readonly Pick<Task, 'state' | 'archived'>[]): boolean => tasks.some((t) => t.state === 'stopped' && !t.archived);
