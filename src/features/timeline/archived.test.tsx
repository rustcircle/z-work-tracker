// Archived tasks in the Timeline. Archiving puts a task away, it does not take its time out of anything: the Timeline draws an archived task's
// time like any other and counts it in the period's totals, and a link from an entry to its task opens the Archived section of the task list on
// its card. (The Timeline has no task picker. A task is only ever linked to from it, never chosen in it, so there is nothing to leave one out of.)
import { clearMocks } from '@tauri-apps/api/mocks';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { boot as bootApp, polyfillDom } from '../../components/testKit';
import { demoP2State } from '../../mocks/demoSeed';
import type { MockState } from '../../mocks/ipcMock';

beforeEach(polyfillDom);
afterEach(() => {
  cleanup();
  clearMocks();
});

const entryNames = (): string[] => [...new Set(screen.queryAllByTestId('entry').map((r) => within(r).getAllByRole('button')[0]?.textContent ?? ''))].sort();
const totals = (): string => screen.getByLabelText('Period totals').textContent ?? '';

/** The Timeline of the demo world with these tasks archived, once it has drawn: the tasks it draws and the text of its totals. */
async function timeline(archived: readonly string[]): Promise<{ s: MockState; names: string[]; totals: string }> {
  const s = demoP2State();
  for (const id of archived) {
    const task = s.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`no task ${id}`);
    task.archived = true;
  }
  bootApp(s);
  await screen.findByRole('region', { name: 'Timeline' });
  // The time-away dialog opens on this seed; this is not about it.
  await userEvent.setup().keyboard('{Escape}');
  await waitFor(() => expect(entryNames().length).toBeGreaterThan(2));
  return { s, names: entryNames(), totals: totals() };
}

describe('the Timeline', () => {
  it('draws the time of an archived task and counts it, exactly as before the task was archived', async () => {
    const before = await timeline([]);
    expect(before.names).toContain('Homepage layout');
    cleanup();
    clearMocks();
    const after = await timeline(['t-home', 't-box']);
    expect(after.names).toEqual(before.names);
    expect(after.totals).toBe(before.totals);
  });

  it('opens the Archived section on the card of an archived task when an entry links to it', async () => {
    const user = userEvent.setup();
    await timeline(['t-home']);
    expect(screen.queryByRole('article', { name: 'Homepage layout' })).toBeNull();
    const link = screen.getAllByTitle('Show this task in the task list').find((b) => b.textContent === 'Homepage layout');
    if (!link) throw new Error('no entry links to Homepage layout');
    await user.click(link);
    const toggle = await screen.findByRole('button', { name: 'Archived (1)' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const article = await screen.findByRole('article', { name: 'Homepage layout' });
    expect(within(article).getByRole('button', { name: 'Unarchive Homepage layout' })).toBeEnabled();
    await waitFor(() => expect(article).toHaveFocus());
  });
});
