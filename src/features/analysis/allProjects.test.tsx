// All projects at once: every task of every project on the Analysis tab, a filter on several tasks, and the unbilled
// time of every project on the Billing tab.
import { clearMocks } from '@tauri-apps/api/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot, polyfillDom } from '../../components/testKit';
import { demoP2State, demoState } from '../../mocks/demoSeed';
import { publishAnalysisView } from './view';

beforeEach(polyfillDom);
afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
  publishAnalysisView(null);
});

type User = ReturnType<typeof userEvent.setup>;
const go = async (user: User, tab: string) => user.click(await screen.findByRole('tab', { name: tab }));

/** The names of the project rows and the task rows of the All tasks table, in order. */
function allTasks(): { projects: string[]; tasks: string[] } {
  const table = screen.getByRole('region', { name: 'All tasks by project' });
  return {
    projects: [...table.querySelectorAll('.a-all-project th')].map((th) => th.textContent?.replace(/\s*\(\d+\)$/, '').trim() ?? ''),
    tasks: [...table.querySelectorAll('.a-all-task button')].map((b) => b.textContent ?? ''),
  };
}

describe('Analysis with every project', () => {
  it('lists every task with time under its project, with each project total and the total of all', async () => {
    const user = userEvent.setup();
    boot(demoState());
    await go(user, 'Analysis');
    await screen.findByRole('region', { name: 'All tasks by project' });
    const { projects, tasks } = allTasks();
    expect(projects.length).toBeGreaterThan(1);
    expect(tasks).toEqual(expect.arrayContaining(['Logo concepts', 'Homepage layout']));
    expect(within(screen.getByRole('region', { name: 'All tasks by project' })).getByRole('rowheader', { name: 'All projects' })).toBeInTheDocument();
  });

  it('All projects takes the project filter off, and the task menu lists only the chosen projects’ tasks', async () => {
    const user = userEvent.setup();
    boot(demoState());
    await go(user, 'Analysis');
    await user.click(await screen.findByText('Projects: all'));
    await user.click(screen.getByRole('checkbox', { name: 'Website' }));
    expect(screen.getByText('Projects: 1 selected')).toBeInTheDocument();
    await waitFor(() => expect(allTasks().projects).toEqual(['Website']));

    await user.click(screen.getByText('Tasks: all'));
    const menu = within(screen.getByRole('group', { name: 'Tasks' }));
    expect(menu.getByRole('checkbox', { name: 'Homepage layout' })).toBeInTheDocument();
    expect(menu.queryByRole('checkbox', { name: 'Logo concepts' })).toBeNull();

    await user.click(within(screen.getByRole('group', { name: 'Analysis controls' })).getByRole('checkbox', { name: 'All projects' }));
    expect(screen.getByText('Projects: all')).toBeInTheDocument();
    await waitFor(() => expect(allTasks().projects.length).toBeGreaterThan(1));
    expect(menu.getByRole('checkbox', { name: 'Logo concepts' })).toBeInTheDocument();
  });

  it('several tasks can be chosen at once, from different projects, and unchoosing a project lets its tasks go', async () => {
    const user = userEvent.setup();
    boot(demoState());
    await go(user, 'Analysis');
    await user.click(await screen.findByText('Tasks: all'));
    const menu = within(screen.getByRole('group', { name: 'Tasks' }));
    await user.click(menu.getByRole('checkbox', { name: 'Logo concepts' }));
    await user.click(menu.getByRole('checkbox', { name: 'Homepage layout' }));
    expect(screen.getByText('Tasks: 2 selected')).toBeInTheDocument();
    await waitFor(() => expect(allTasks().tasks.sort()).toEqual(['Homepage layout', 'Logo concepts']));
    await user.click(screen.getByText('Projects: all'));
    await user.click(screen.getByRole('checkbox', { name: 'Website' }));
    expect(screen.getByText('Tasks: Homepage layout')).toBeInTheDocument();
    await user.click(menu.getByRole('checkbox', { name: /^All tasks/ }));
    expect(screen.getByText('Tasks: all')).toBeInTheDocument();
  });
});

describe('Billing with every project', () => {
  it('All projects previews the unbilled time of each project with time, and Copy holds them all', async () => {
    const user = userEvent.setup();
    boot(demoP2State());
    await go(user, 'Billing');
    const card = within(screen.getByRole('region', { name: 'Unbilled time' }));
    await waitFor(() => expect(card.getByRole('table')).toBeVisible());
    expect(card.getByRole('button', { name: 'Create summary' })).toBeInTheDocument();
    await user.selectOptions(card.getByRole('combobox', { name: 'Project' }), 'All projects');
    const all = await card.findByTestId('billing-all-projects');
    await waitFor(() => expect(within(all).getAllByRole('table').length).toBeGreaterThan(1));
    expect(within(all).getByTestId('billing-all-totals')).toHaveTextContent(/All projects, .*billable .* in \d+ projects\./);
    // A summary bills one project, so there is nothing to create from here.
    expect(card.queryByRole('button', { name: 'Create summary' })).toBeNull();
    expect(card.getByText('A summary bills one project. To create one, choose its project above.')).toBeInTheDocument();
    const write = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    await user.click(card.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(write).toHaveBeenCalled());
    const text = String((write.mock.calls[0] as unknown[] | undefined)?.[0] ?? '');
    expect((text.match(/^Project: /gm) ?? []).length).toBe(within(all).getAllByRole('table').length);
  });
});
