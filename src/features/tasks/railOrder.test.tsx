// The task rail's lists on the whole page over the mock backend: the same four lists as ever (Active, Drafts, Stopped with its page of 8, and the
// Archived section, with the filter first), and in each of them the running task first, then the task most recently active, newest first, then the
// one created later, then the lower id. A task that has just had activity is at the top of its list.
import { emit } from '@tauri-apps/api/event';
import { clearMocks } from '@tauri-apps/api/mocks';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot as bootApp, polyfillDom } from '../../components/testKit';
import { parseIso, toIso } from '../../lib/tz';
import type { TaskState } from '../../lib/types';
import { DEVICE_ID, emptyState, handle, type MockState } from '../../mocks/ipcMock';

const NOW = '2026-03-12T15:00:00Z';
const at = (hhmm: string, day = '2026-03-12'): string => `${day}T${hhmm}:00Z`;

beforeEach(polyfillDom);
afterEach(() => {
  cleanup();
  clearMocks();
  vi.restoreAllMocks();
});

/** What a task of the scenarios is: the instants are those of the day, as HH:MM, unless `day` says another. */
interface Seed {
  id: string;
  state: TaskState;
  created: string;
  /** Its last change of state; when it was created if left out. */
  changed?: string;
  /** The end of the one hour it has logged; none if left out. A running task has an hour still open from this moment instead. */
  worked?: string;
  createdDay?: string;
  archived?: boolean;
}

function store(...seeds: Seed[]): MockState {
  const s = emptyState(NOW);
  s.projects.push({ id: 'p1', name: 'Rail', color: '#2563eb', archived: false, billable: true, budgetHours: null, clientZone: null, createdAt: '2026-01-01T00:00:00Z', hasTasks: true });
  s.warm = true;
  for (const o of seeds) {
    const changed = at(o.changed ?? o.created, o.createdDay);
    s.tasks.push({
      id: o.id,
      name: `Task ${o.id}`,
      projectId: 'p1',
      description: null,
      state: o.state,
      pauseReason: o.state === 'paused' ? { kind: 'user' } : null,
      createdAt: at(o.created, o.createdDay),
      stateStamp: { at: changed, by: DEVICE_ID },
      stoppedAt: o.state === 'stopped' ? changed : null,
      runningElsewhere: null,
      continuedFrom: null,
      archived: o.archived,
    });
    if (o.worked !== undefined) {
      const end = at(o.worked);
      const start = toIso(parseIso(end) - 3_600);
      s.segments.push({ id: `seg-${o.id}`, taskId: o.id, deviceId: DEVICE_ID, start: o.state === 'running' ? end : start, end: o.state === 'running' ? null : end, provisionalEnd: null });
    }
  }
  s.lastWorked = s.tasks.find((t) => t.state === 'running')?.id ?? null;
  return s;
}

let state: MockState;
function boot(s: MockState) {
  state = s;
  return bootApp(s);
}
const list = (name: string): HTMLElement => screen.getByRole('region', { name });
/** The ids of the cards of a list, top to bottom. */
const idsIn = (name: string): (string | null)[] => within(list(name)).getAllByRole('article').map((card) => card.getAttribute('data-task-id'));
const regions = (): (string | null)[] => within(screen.getByRole('complementary', { name: 'Tasks' })).getAllByRole('region').map((r) => r.getAttribute('aria-label'));

/** Active: one running, three paused (one of them paused late, after the time it logged). Drafts: two made at the same moment. Stopped: the contract's three. */
const scenario = (): MockState =>
  store(
    { id: 'run', state: 'running', created: '06:00', worked: '14:30' },
    { id: 'p1', state: 'paused', created: '06:00', worked: '12:00' },
    { id: 'p2', state: 'paused', created: '06:00', worked: '11:00' },
    // Its time ended at 09:00, and the task was put in this state at 13:00 (a pause asked for from another computer, say): that is its last activity.
    { id: 'p3', state: 'paused', created: '06:00', changed: '13:00', worked: '09:00' },
    { id: 'd-early', state: 'draft', created: '08:00' },
    { id: 'd-late', state: 'draft', created: '09:00' },
    { id: 'd-a', state: 'draft', created: '08:30' },
    { id: 'd-b', state: 'draft', created: '08:30' },
    { id: 'b', state: 'stopped', created: '08:00', worked: '10:00' },
    { id: 'a', state: 'stopped', created: '09:00', worked: '10:00' },
    { id: 'c', state: 'stopped', created: '09:00', worked: '10:00' },
  );

describe('the lists of the rail', () => {
  it('are the same lists as before, with the Archived section last', async () => {
    const s = scenario();
    s.tasks.push({ id: 'old', name: 'Task old', projectId: 'p1', description: null, state: 'stopped', pauseReason: null, createdAt: at('06:00'), stoppedAt: at('08:00'), runningElsewhere: null, continuedFrom: null, archived: true });
    boot(s);
    await screen.findByRole('article', { name: 'Task run' });
    expect(regions()).toEqual(['Active', 'Drafts', 'Stopped', 'Archive']);
    expect(idsIn('Active')).toHaveLength(4);
    expect(idsIn('Drafts')).toHaveLength(4);
    expect(idsIn('Stopped')).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Archived (1)' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('put the running task first, then the tasks by their last activity, newest first', async () => {
    boot(scenario());
    await screen.findByRole('article', { name: 'Task run' });
    // p3 was last active at 13:00, after p1's 12:00 and p2's 11:00, though its time ended at 09:00: the list follows the activity, not the end of the time.
    expect(idsIn('Active')).toEqual(['run', 'p3', 'p1', 'p2']);
  });

  it('order the drafts by when they were made, and by id for the same moment', async () => {
    boot(scenario());
    await screen.findByRole('article', { name: 'Task run' });
    expect(idsIn('Drafts')).toEqual(['d-late', 'd-a', 'd-b', 'd-early']);
  });

  it('order the stopped tasks by last activity, then the one created later, then by id', async () => {
    boot(scenario());
    await screen.findByRole('article', { name: 'Task run' });
    // All three were last active at 10:00. a and c were created at 09:00, b at 08:00: a and c first, a before c by id.
    expect(idsIn('Stopped')).toEqual(['a', 'c', 'b']);
  });

  it('order the archived tasks the same way, once the section is opened', async () => {
    const user = userEvent.setup();
    const s = store(
      { id: 'x1', state: 'stopped', created: '06:00', worked: '09:00', archived: true },
      { id: 'x2', state: 'stopped', created: '06:00', worked: '11:00', archived: true },
      { id: 'x3', state: 'paused', created: '06:00', worked: '10:00', archived: true },
      { id: 'live', state: 'stopped', created: '06:00', worked: '05:00' },
    );
    boot(s);
    await user.click(await screen.findByRole('button', { name: 'Archived (3)' }));
    expect(idsIn('Archive')).toEqual(['x2', 'x3', 'x1']);
    // The archived tasks are not in the lists above, and archiving did not make any of them active.
    expect(idsIn('Stopped')).toEqual(['live']);
  });

  it('keep the filter first and the order inside what it lets through', async () => {
    const user = userEvent.setup();
    boot(scenario());
    await screen.findByRole('article', { name: 'Task run' });
    await user.type(within(screen.getByTestId('task-filter-tasks')).getByRole('searchbox'), 'Task p');
    await waitFor(() => expect(idsIn('Active')).toEqual(['p3', 'p1', 'p2']));
    expect(screen.queryByRole('region', { name: 'Drafts' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Stopped' })).toBeNull();
  });
});

describe('the page of stopped tasks', () => {
  // Ten stopped tasks, the most recently active made first, so that going by when they were made would put them in the other order.
  const ten = (): Seed[] =>
    Array.from({ length: 10 }, (_, i): Seed => ({ id: `s${String(i + 1).padStart(2, '0')}`, state: 'stopped', created: '06:00', createdDay: `2026-03-${String(10 - i).padStart(2, '0')}`, worked: `${String(14 - i).padStart(2, '0')}:00` }));

  it('shows the 8 most recently active, and all 10, in the same order, on "Show all"', async () => {
    const user = userEvent.setup();
    boot(store(...ten()));
    await screen.findByRole('article', { name: 'Task s01' });
    expect(idsIn('Stopped')).toEqual(['s01', 's02', 's03', 's04', 's05', 's06', 's07', 's08']);
    await user.click(screen.getByRole('button', { name: 'Show all 10 stopped tasks' }));
    expect(idsIn('Stopped')).toEqual(['s01', 's02', 's03', 's04', 's05', 's06', 's07', 's08', 's09', 's10']);
    await user.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(idsIn('Stopped')).toHaveLength(8);
  });

  it('brings an older task onto the page as soon as it has activity, and the one it pushes off goes back behind "Show all"', async () => {
    boot(store(...ten()));
    await screen.findByRole('article', { name: 'Task s01' });
    expect(screen.queryByRole('article', { name: 'Task s10' })).toBeNull();
    await act(async () => {
      // An hour is added by hand to the oldest of the ten, which was last active at 05:00.
      handle(state, 'add_manual_entry', { input: { taskId: 's10', start: at('14:00'), end: at('14:45'), reason: 'forgot to log it' } });
      await emit('state-changed');
    });
    await waitFor(() => expect(idsIn('Stopped')[0]).toBe('s10'));
    expect(idsIn('Stopped')).toEqual(['s10', 's01', 's02', 's03', 's04', 's05', 's06', 's07']);
    expect(screen.getByRole('button', { name: 'Show all 10 stopped tasks' })).toBeVisible();
  });
});

describe('a task that has just had activity', () => {
  it('is at the top of the stopped tasks once time is added to it', async () => {
    boot(scenario());
    await screen.findByRole('article', { name: 'Task run' });
    expect(idsIn('Stopped')).toEqual(['a', 'c', 'b']);
    await act(async () => {
      // It overlaps the time that `run` has open, which the entry is allowed to.
      handle(state, 'add_manual_entry', { input: { taskId: 'b', start: at('14:00'), end: at('14:30'), reason: 'forgot to log it', allowOverlap: true } });
      await emit('state-changed');
    });
    await waitFor(() => expect(idsIn('Stopped')).toEqual(['b', 'a', 'c']));
  });

  it('is at the top of the active tasks when it is resumed, and the task it paused comes next, ahead of the ones that were paused earlier', async () => {
    const user = userEvent.setup();
    boot(scenario());
    await screen.findByRole('article', { name: 'Task run' });
    await user.click(within(screen.getByRole('article', { name: 'Task p2' })).getByRole('button', { name: 'Resume' }));
    // p2, the oldest of the paused tasks, is running and first; run was paused by it just now (15:00), so it is next, ahead of p3 (13:00) and p1 (12:00).
    await waitFor(() => expect(idsIn('Active')).toEqual(['p2', 'run', 'p3', 'p1']));
    // Ten minutes on, p2 is paused: no longer running, it is still the task most recently active, ahead of run's 15:00.
    state.now = parseIso(at('15:10'));
    await user.click(within(screen.getByRole('article', { name: 'Task p2' })).getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(screen.getByRole('article', { name: 'Task p2' })).toHaveAttribute('data-state', 'paused'));
    expect(idsIn('Active')).toEqual(['p2', 'run', 'p3', 'p1']);
    expect(screen.getByRole('article', { name: 'Task p2' })).toHaveAttribute('data-state', 'paused');
    expect(state.calls.filter((c) => c.cmd === 'resume_task').map((c) => c.args)).toEqual([{ id: 'p2' }]);
  });

  it('is at the top of the drafts when one is made', async () => {
    boot(scenario());
    await screen.findByRole('article', { name: 'Task run' });
    await act(async () => {
      state.now = parseIso(at('15:30'));
      handle(state, 'create_task', { input: { name: 'Just made', projectId: 'p1', description: null, continuedFrom: null, tags: [] } });
      await emit('state-changed');
    });
    await waitFor(() => expect(idsIn('Drafts')).toEqual(['task-1', 'd-late', 'd-a', 'd-b', 'd-early']));
  });
});
