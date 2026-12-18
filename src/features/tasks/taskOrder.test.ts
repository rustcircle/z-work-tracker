// The order of the task list, worked out by hand: the running task first, then the task most recently active, newest first, the one created later
// for the same instant, and the lower id for that too.
import { describe, expect, it } from 'vitest';

import type { Task } from '../../lib/types';
import { fullTask } from '../../mocks/factories';
import { byActivity, inActivityOrder } from './taskOrder';

const DAY = '2026-03-12';
const at = (hhmm: string): string => `${DAY}T${hhmm}:00Z`;
/** A task with the four things the order looks at; every other field is a fresh store's. */
const task = (id: string, state: Task['state'], lastActive: string, created = '08:00'): Task => fullTask({ id, projectId: 'p1', state, createdAt: at(created), lastActiveAt: at(lastActive) });
const ids = (tasks: readonly Task[]): string[] => tasks.map((t) => t.id);

describe('byActivity', () => {
  it('puts the running task before any other, however long ago it was last active', () => {
    const running = task('r', 'running', '07:00', '06:00');
    const newer = task('p', 'paused', '12:00');
    expect(byActivity(running, newer)).toBeLessThan(0);
    expect(byActivity(newer, running)).toBeGreaterThan(0);
  });

  it('puts the task active more recently first', () => {
    const recent = task('a', 'paused', '12:00');
    const earlier = task('b', 'paused', '11:00');
    expect(byActivity(recent, earlier)).toBeLessThan(0);
    expect(byActivity(earlier, recent)).toBeGreaterThan(0);
  });

  it('for the same instant puts the task created later first', () => {
    const later = task('b', 'stopped', '10:00', '09:00');
    const earlier = task('a', 'stopped', '10:00', '08:00');
    expect(byActivity(later, earlier)).toBeLessThan(0);
    expect(byActivity(earlier, later)).toBeGreaterThan(0);
  });

  it('for that too puts the lower id first, and calls only a task and itself the same', () => {
    const a = task('a', 'stopped', '10:00', '09:00');
    const c = task('c', 'stopped', '10:00', '09:00');
    expect(byActivity(a, c)).toBeLessThan(0);
    expect(byActivity(c, a)).toBeGreaterThan(0);
    expect(byActivity(a, a)).toBe(0);
  });

  it('puts two running tasks (one here, one on another computer) in the order of the rest', () => {
    const here = task('here', 'running', '12:40');
    const elsewhere = task('elsewhere', 'running', '12:10');
    expect(ids(inActivityOrder([elsewhere, here]))).toEqual(['here', 'elsewhere']);
  });

  it('reads instants as instants, whatever way they are written', () => {
    // 11:00 in UTC, written at +02:00, is 09:00 UTC: the earlier of the two, though its text sorts after "10:00:00Z".
    const early = fullTask({ id: 'early', projectId: 'p1', state: 'paused', lastActiveAt: '2026-03-12T11:00:00+02:00' });
    const late = fullTask({ id: 'late', projectId: 'p1', state: 'paused', lastActiveAt: at('10:00') });
    expect(byActivity(late, early)).toBeLessThan(0);
  });

  it('puts a task with an instant that cannot be read after every other, and leaves the order decided', () => {
    const broken = fullTask({ id: 'a', projectId: 'p1', state: 'paused', createdAt: 'never', lastActiveAt: 'never' });
    const also = fullTask({ id: 'b', projectId: 'p1', state: 'paused', createdAt: 'never', lastActiveAt: 'never' });
    const fine = task('z', 'paused', '09:00');
    expect(ids(inActivityOrder([broken, also, fine]))).toEqual(['z', 'a', 'b']);
    expect(Number.isNaN(byActivity(broken, also))).toBe(false);
  });
});

describe('the order of a list', () => {
  it('is the contract example for the Active list: the running task, then the paused ones by their last activity', () => {
    const r = task('r', 'running', '07:00', '06:00');
    const p1 = task('p1', 'paused', '12:00');
    const p2 = task('p2', 'paused', '11:00');
    expect(ids(inActivityOrder([p2, r, p1]))).toEqual(['r', 'p1', 'p2']);
  });

  it('is the contract example for the Stopped list: the same instant by creation, newest first, then by id', () => {
    const s1 = task('b', 'stopped', '10:00', '08:00');
    const s2 = task('a', 'stopped', '10:00', '09:00');
    const s3 = task('c', 'stopped', '10:00', '09:00');
    // S2 and S3 were created together and last active together: the id decides, a before c. S1 was created earlier, so it is last.
    expect(ids(inActivityOrder([s1, s2, s3]))).toEqual(['a', 'c', 'b']);
    expect(ids(inActivityOrder([s3, s1, s2]))).toEqual(['a', 'c', 'b']);
  });

  it('puts a draft by when it was made when nothing else has happened to it', () => {
    const old = task('old', 'draft', '09:00', '09:00');
    const fresh = task('fresh', 'draft', '11:00', '11:00');
    expect(ids(inActivityOrder([old, fresh]))).toEqual(['fresh', 'old']);
  });

  it('is the same whatever order the tasks arrive in, and leaves the list it was given alone', () => {
    const all = [task('r', 'running', '07:00', '06:00'), task('p1', 'paused', '12:00'), task('p2', 'paused', '11:00'), task('s1', 'stopped', '11:00', '08:00'), task('s2', 'stopped', '11:00', '09:00'), task('s3', 'stopped', '11:00', '09:00'), task('d', 'draft', '08:30', '08:30')];
    const want = ids(inActivityOrder(all));
    expect(want).toEqual(['r', 'p1', 's2', 's3', 'p2', 's1', 'd']);
    const given = [...all];
    for (let turn = 0; turn < all.length; turn += 1) {
      const rotated = [...given.slice(turn), ...given.slice(0, turn)];
      expect(ids(inActivityOrder(rotated))).toEqual(want);
      expect(ids(inActivityOrder([...rotated].reverse()))).toEqual(want);
    }
    expect(ids(all)).toEqual(['r', 'p1', 'p2', 's1', 's2', 's3', 'd']);
  });

  it('is what sorting by the comparator gives', () => {
    const all = [task('a', 'paused', '12:00'), task('b', 'running', '07:00'), task('c', 'stopped', '12:00', '09:00'), task('d', 'stopped', '12:00', '09:00'), task('e', 'draft', '08:00', '08:00'), task('f', 'paused', '11:59')];
    expect(ids(inActivityOrder(all))).toEqual(ids([...all].sort(byActivity)));
  });
});
