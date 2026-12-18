// The order of the task list: the running task first, then the task most recently active, newest first. One rule for every list in the rail
// (Active, Drafts, Stopped and Archived), so that it is worked out, and tested, in one place. Pure: all it reads is in the snapshot.
import { parseIso } from '../../lib/tz';
import type { Task } from '../../lib/types';

/** What the order looks at in a task. */
export type Orderable = Pick<Task, 'id' | 'state' | 'createdAt' | 'lastActiveAt'>;

interface Key {
  running: boolean;
  active: number;
  created: number;
  id: string;
}

/** An instant in seconds. One that can't be read is older than any that can, and is compared, never subtracted, so it can't leave an order undecided. */
const instant = (iso: string): number => {
  const sec = parseIso(iso);
  return Number.isNaN(sec) ? Number.NEGATIVE_INFINITY : sec;
};

const keyOf = (t: Orderable): Key => ({ running: t.state === 'running', active: instant(t.lastActiveAt), created: instant(t.createdAt), id: t.id });

function compareKeys(a: Key, b: Key): number {
  if (a.running !== b.running) return a.running ? -1 : 1;
  if (a.active !== b.active) return a.active > b.active ? -1 : 1;
  if (a.created !== b.created) return a.created > b.created ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Which of two tasks comes first: a running task before any other; then the one active more recently (`lastActiveAt`); for the same instant the
 * one created later; and for that too the lower id, so that the order is the same on every computer and on every render. Two tasks are the same
 * only when they have the same id.
 */
export const byActivity = (a: Orderable, b: Orderable): number => compareKeys(keyOf(a), keyOf(b));

/** The tasks in the order of `byActivity`, as a new list. Each task's instants are read once, not at every comparison. */
export function inActivityOrder<T extends Orderable>(tasks: readonly T[]): T[] {
  return tasks
    .map((task) => ({ task, key: keyOf(task) }))
    .sort((x, y) => compareKeys(x.key, y.key))
    .map((x) => x.task);
}
