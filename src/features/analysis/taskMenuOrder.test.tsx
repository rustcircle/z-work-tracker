// The task menu of the Analysis controls lists tasks in the order of the task rail (`byActivity`): the running task first, then the task most
// recently active, newest first; for the same instant the task created later, then the lower id. A project's tasks stay together under its name,
// and the project of the task at the top comes first, so the task most recently active is the first in the menu.
import { clearMocks } from '@tauri-apps/api/mocks';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot, polyfillDom } from '../../components/testKit';
import { parseIso, toIso } from '../../lib/tz';
import { DEVICE_ID, emptyState, type MockState } from '../../mocks/ipcMock';
import { Controls } from './Controls';
import { NO_FILTERS, type Filters } from './engine';
import { mkSnapshot, type Spec } from './testkit';
import { publishAnalysisView } from './view';

beforeEach(polyfillDom);
afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
  publishAnalysisView(null);
});

/** The menu as it reads, top to bottom: each project's name, and the names of its tasks. */
function menu(): { project: string; tasks: string[] }[] {
  return within(screen.getByRole('group', { name: 'Tasks' }))
    .queryAllByRole('group')
    .map((fieldset) => ({
      project: fieldset.querySelector('legend')?.textContent?.trim() ?? '',
      tasks: within(fieldset)
        .getAllByRole('checkbox')
        .map((box) => box.closest('label')?.textContent ?? ''),
    }));
}

describe('the task menu', () => {
  const at = (day: number, hhmm = '09:00'): string => `2026-03-${String(day).padStart(2, '0')}T${hhmm}:00Z`;
  type Tasks = NonNullable<Spec['tasks']>;

  /** The controls with the tasks given, in the order given, under two projects, Alpha and Beta; the menu is open. */
  async function open(tasks: Tasks, filters: Filters = NO_FILTERS): Promise<void> {
    render(
      <Controls
        snapshot={mkSnapshot({ now: at(12, '12:00'), projects: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }], tasks })}
        today="2026-03-12"
        range={{ kind: 'week', anchor: '2026-03-12' }}
        setRange={vi.fn()}
        periodLabel="9 Mar – 15 Mar 2026"
        filters={filters}
        setFilters={vi.fn()}
        basis="billable"
        setBasis={vi.fn()}
        billableAvailable
        compare={false}
        setCompare={vi.fn()}
        onGlossary={vi.fn()}
      />,
    );
    await userEvent.setup().click(screen.getByText(/^Tasks: /));
  }

  it('puts the task most recently active first, whatever order the snapshot lists them in', async () => {
    await open([
      { id: 't1', projectId: 'a', name: 'Old', lastActiveAt: at(2) },
      { id: 't2', projectId: 'a', name: 'Newest', lastActiveAt: at(10) },
      { id: 't3', projectId: 'a', name: 'Middle', lastActiveAt: at(5) },
    ]);
    expect(menu()).toEqual([{ project: 'Alpha', tasks: ['Newest', 'Middle', 'Old'] }]);
  });

  it('puts the running task before every other, however long ago it was last active', async () => {
    await open([
      { id: 't1', projectId: 'a', name: 'Paused', state: 'paused', lastActiveAt: at(10) },
      { id: 't2', projectId: 'a', name: 'Finished', state: 'stopped', lastActiveAt: at(11) },
      { id: 't3', projectId: 'a', name: 'Timing', state: 'running', lastActiveAt: at(1) },
    ]);
    expect(menu()).toEqual([{ project: 'Alpha', tasks: ['Timing', 'Finished', 'Paused'] }]);
  });

  it('for the same instant puts the task created later first, and for that too the lower id', async () => {
    await open([
      { id: 'b', projectId: 'a', name: 'Made first', createdAt: at(1), lastActiveAt: at(10) },
      { id: 'c', projectId: 'a', name: 'Second of two', createdAt: at(2), lastActiveAt: at(10) },
      { id: 'a', projectId: 'a', name: 'First of two', createdAt: at(2), lastActiveAt: at(10) },
    ]);
    expect(menu()).toEqual([{ project: 'Alpha', tasks: ['First of two', 'Second of two', 'Made first'] }]);
  });

  it("keeps a project's tasks together, and puts first the project of the task at the top", async () => {
    // Alpha is first in the snapshot and has the second most recent task, which falls between Beta's two. Beta's task is the most recent, so Beta is first.
    await open([
      { id: 'a1', projectId: 'a', name: 'Alpha recent', lastActiveAt: at(9) },
      { id: 'a2', projectId: 'a', name: 'Alpha old', lastActiveAt: at(3) },
      { id: 'b1', projectId: 'b', name: 'Beta latest', lastActiveAt: at(11) },
      { id: 'b2', projectId: 'b', name: 'Beta earlier', lastActiveAt: at(5) },
    ]);
    expect(menu()).toEqual([
      { project: 'Beta', tasks: ['Beta latest', 'Beta earlier'] },
      { project: 'Alpha', tasks: ['Alpha recent', 'Alpha old'] },
    ]);
  });

  it('leaves out a draft, however recently it was made', async () => {
    await open([
      { id: 't1', projectId: 'a', name: 'Just made', state: 'draft', lastActiveAt: at(12) },
      { id: 't2', projectId: 'a', name: 'Done', state: 'stopped', lastActiveAt: at(3) },
    ]);
    expect(menu()).toEqual([{ project: 'Alpha', tasks: ['Done'] }]);
  });

  it('lists only the projects chosen, in the same order', async () => {
    await open(
      [
        { id: 'a1', projectId: 'a', name: 'Alpha old', lastActiveAt: at(3) },
        { id: 'a2', projectId: 'a', name: 'Alpha recent', lastActiveAt: at(9) },
        { id: 'b1', projectId: 'b', name: 'Beta latest', lastActiveAt: at(11) },
      ],
      { ...NO_FILTERS, projectIds: ['a'] },
    );
    expect(menu()).toEqual([{ project: 'Alpha', tasks: ['Alpha recent', 'Alpha old'] }]);
  });

  it('says so when there is no task with time yet', async () => {
    await open([{ id: 't1', projectId: 'a', name: 'Not started', state: 'draft' }]);
    expect(menu()).toEqual([]);
    expect(within(screen.getByRole('group', { name: 'Tasks' })).getByText('No tasks with time yet')).toBeVisible();
  });
});

describe('the task menu beside the task rail, over the mock backend', () => {
  const NOW = '2026-03-12T15:00:00Z';
  const at = (hhmm: string): string => `2026-03-12T${hhmm}:00Z`;

  /** Four stopped tasks of two projects, each with the one hour that ended when it says; nothing else has happened to them since they were made at 06:00. */
  function store(): MockState {
    const s = emptyState(NOW);
    s.warm = true;
    for (const [id, name] of [['p1', 'Rail'], ['p2', 'Other']] as const) {
      s.projects.push({ id, name, color: '#2563eb', archived: false, billable: true, budgetHours: null, clientZone: null, createdAt: '2026-01-01T00:00:00Z', hasTasks: true });
    }
    for (const [id, projectId, ended] of [['a', 'p1', '10:00'], ['b', 'p1', '12:00'], ['c', 'p2', '14:00'], ['d', 'p2', '08:00']] as const) {
      s.tasks.push({
        id,
        name: `Task ${id}`,
        projectId,
        description: null,
        state: 'stopped',
        pauseReason: null,
        createdAt: at('06:00'),
        stateStamp: { at: at('06:00'), by: DEVICE_ID },
        stoppedAt: at('06:00'),
        runningElsewhere: null,
        continuedFrom: null,
      });
      s.segments.push({ id: `seg-${id}`, taskId: id, deviceId: DEVICE_ID, start: toIso(parseIso(at(ended)) - 3_600), end: at(ended), provisionalEnd: null });
    }
    return s;
  }

  it("lists each project's tasks as the rail lists them, and the project of the rail's first task first", async () => {
    const user = userEvent.setup();
    boot(store());
    const stopped = await screen.findByRole('region', { name: 'Stopped' });
    // The rail lists them by when they were last active: c (14:00), b (12:00), a (10:00), d (08:00).
    expect(within(stopped).getAllByRole('article').map((card) => card.getAttribute('data-task-id'))).toEqual(['c', 'b', 'a', 'd']);
    await user.click(await screen.findByRole('tab', { name: 'Analysis' }));
    await user.click(await screen.findByText('Tasks: all'));
    expect(menu()).toEqual([
      { project: 'Other', tasks: ['Task c', 'Task d'] },
      { project: 'Rail', tasks: ['Task b', 'Task a'] },
    ]);
  });
});
