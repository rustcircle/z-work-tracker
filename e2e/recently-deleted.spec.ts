import { expect, test, type Locator, type Page } from '@playwright/test';

import { advance, card, expectClean, open, refresh, tab } from './support';

// Getting a deleted task back, in a real browser under the production CSP, against the IPC mock: Settings > Recently deleted lists what was
// deleted in the last 32 days, and Restore (after a question) brings a task back with the time logged on it. ?seed=demo: 12 March 2026,
// active zone Lisbon. Homepage layout (stopped, in Website) has 18h 15m in the demo; Social templates is a draft; Logo concepts is running.

const DAY = 86_400;
const stopped = (page: Page): Locator => page.getByRole('region', { name: 'Stopped', exact: true });
const drafts = (page: Page): Locator => page.getByRole('region', { name: 'Drafts', exact: true });
const section = (page: Page): Locator => page.getByRole('region', { name: 'Recently deleted', exact: true });
const rowOf = (page: Page, name: string): Locator => section(page).getByTestId('deleted-row').filter({ has: page.getByTestId('deleted-name').getByText(name, { exact: true }) });
const askDialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Restore this task?' });

/** "18h 15m" or "45m", as minutes. */
const minutes = (text: string): number => Number(/(\d+)h/.exec(text)?.[1] ?? 0) * 60 + Number(/(\d+)m/.exec(text)?.[1] ?? 0);
/** Minutes as the page words a duration: "18h 15m". */
const hm = (mins: number): string => `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;

/**
 * What the Analysis tab says for the first quarter of 2026 (the demo's work, all of it, from 23 February), in minutes, and the tab left again for the
 * Timeline: the exact Total time of all tasks, and the exact time of the task `name` in its table "All tasks by project", or null when the table has
 * no row for it.
 */
async function analysisOf(page: Page, name: string): Promise<{ total: number; own: number | null }> {
  await tab(page, 'Analysis');
  await page.getByRole('group', { name: 'Analysis controls' }).getByRole('radio', { name: 'Quarter', exact: true }).click();
  await expect(page.getByText('Q1 2026', { exact: true })).toBeVisible();
  const kpi = page.getByRole('article', { name: 'Total time', exact: true });
  await expect(kpi).toContainText(/Exact \d+h \d\dm/);
  const total = minutes(/Exact (\d+h \d\dm)/.exec(await kpi.innerText())?.[1] ?? '');
  const row = page.getByRole('region', { name: 'All tasks by project' }).getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) });
  const own = (await row.count()) === 0 ? null : minutes(await row.getByRole('cell').first().innerText());
  await tab(page, 'Timeline');
  return { total, own };
}

/** Deletes a task with its time the way a person does: Details on its card, the red button, the review, the last dialog. */
async function deleteTask(page: Page, name: string): Promise<void> {
  await card(page, name).getByRole('button', { name: 'Details' }).click();
  const details = page.getByRole('dialog', { name: `Details: ${name}` });
  await details.getByRole('button', { name: 'Delete task' }).click();
  const review = page.getByRole('dialog', { name: 'Delete this task?' });
  await expect(review).toBeVisible();
  // The buttons that delete are off for the first second of a dialog.
  await advance(page, 2);
  await review.getByRole('button', { name: 'Continue' }).click();
  const last = page.getByRole('dialog', { name: `Delete “${name}”?` });
  await expect(last).toBeVisible();
  // It names the place this spec goes to next.
  await expect(last).toContainText('You can restore it from Settings > Recently deleted for 32 days.');
  await advance(page, 2);
  await last.getByRole('button', { name: 'Delete task' }).click();
  await expect(last).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(card(page, name)).toHaveCount(0);
}

/** Settings, scrolled to Recently deleted by its link in the jump list. */
async function openRecentlyDeleted(page: Page): Promise<Locator> {
  await tab(page, 'Settings');
  await page.getByRole('navigation', { name: 'Jump to a section' }).getByRole('button', { name: 'Recently deleted' }).click();
  await expect(section(page)).toBeVisible();
  return section(page);
}

test.describe('restoring a deleted task', () => {
  test('a task deleted with its time is listed with its facts, and Restore (after a question) brings the task and its time back', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    const before = await analysisOf(page, name);
    expect(before.own).toBeGreaterThan(0);
    expect(before.total).toBeGreaterThan(before.own ?? 0);
    // What the card says is logged on it, apart from Analysis: both are all the time the task has.
    await expect(card(page, name)).toContainText(`${hm(before.own ?? 0)} logged`);

    // Nothing is deleted yet, and the section says so.
    const list = await openRecentlyDeleted(page);
    await expect(list.getByTestId('deleted-empty')).toHaveText('Nothing has been deleted in the last 32 days.');
    await expect(list.getByTestId('deleted-row')).toHaveCount(0);
    await tab(page, 'Timeline');

    await deleteTask(page, name);
    expect(await page.evaluate(() => window.__mock.calls.filter((c) => c.cmd === 'delete_task').length)).toBe(1);
    // Its time is out of Analysis with it: no row, and the total is the others'.
    const gone = await analysisOf(page, name);
    expect(gone.own).toBeNull();
    expect(gone.total).toBe(before.total - (before.own ?? 0));

    // It is in the list, with the name, the project, the day it was deleted, all 32 days left, and the time that comes back with it.
    await openRecentlyDeleted(page);
    await expect(list.getByTestId('deleted-count')).toHaveText('1 task, newest first.');
    const row = rowOf(page, name);
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId('deleted-project')).toHaveText('Website');
    await expect(row.getByTestId('deleted-when')).toContainText('Thu 12 Mar');
    await expect(row.getByTestId('deleted-days-left')).toHaveText('32 days left');
    await expect(row.getByTestId('deleted-logged')).toHaveText(`${hm(before.own ?? 0)} logged`);

    // Restore asks first: what comes back, and that a computer still on 1.5 keeps hiding it. Keep it as it is changes nothing.
    await row.getByRole('button', { name: `Restore ${name}` }).click();
    const ask = askDialog(page);
    await expect(ask).toBeVisible();
    await expect(ask).toContainText(`${name} comes back to Website with all the time logged on it (${hm(before.own ?? 0)}). That time counts again.`);
    await expect(ask.getByTestId('restore-note-1-5')).toHaveText('Devices still on version 1.5 keep the task hidden until they update.');
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toHaveCount(0);
    expect(await page.evaluate(() => window.__mock.calls.filter((c) => c.cmd === 'restore_task').length)).toBe(0);
    await expect(row).toHaveCount(1);

    await row.getByRole('button', { name: `Restore ${name}` }).click();
    await askDialog(page).getByRole('button', { name: 'Restore task' }).click();
    await expect(ask).toHaveCount(0);

    // The line that says so takes the focus, the row is gone and the list is empty again.
    const said = list.getByTestId('restore-result');
    await expect(said).toHaveText(`Restored “${name}”. It is back in Website. ${hm(before.own ?? 0)} of logged time counts again.`);
    await expect(said).toBeFocused();
    await expect(row).toHaveCount(0);
    await expect(list.getByTestId('deleted-empty')).toBeVisible();
    expect(await page.evaluate(() => window.__mock.calls.filter((c) => c.cmd === 'restore_task').map((c) => c.args))).toEqual([{ id: 't-home' }]);

    // The task is back on its card in the list it was in, with its time, and the same time is back in Analysis, in its row and in the total.
    await tab(page, 'Timeline');
    await expect(stopped(page).getByRole('article', { name, exact: true })).toBeVisible();
    await expect(card(page, name)).toContainText(`${hm(before.own ?? 0)} logged`);
    expect(await analysisOf(page, name)).toEqual(before);
    await expectClean(page, found);
  });

  test('a deleted draft is listed as a draft with no time, and comes back as a draft, with no word of version 1.5', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Social templates';
    await expect(drafts(page).getByRole('article', { name, exact: true })).toBeVisible();
    await card(page, name).getByRole('button', { name: `Delete draft ${name}` }).click();
    await page.getByRole('dialog', { name: 'Delete this draft?' }).getByRole('button', { name: 'Delete draft' }).click();
    await expect(card(page, name)).toHaveCount(0);

    const list = await openRecentlyDeleted(page);
    const row = rowOf(page, name);
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId('deleted-project')).toHaveText('Brand refresh');
    await expect(row.getByTestId('deleted-days-left')).toHaveText('32 days left');
    await expect(row.getByText('Draft', { exact: true })).toBeVisible();
    await expect(row.getByTestId('deleted-logged')).toHaveCount(0);

    await row.getByRole('button', { name: `Restore ${name}` }).click();
    const ask = askDialog(page);
    await expect(ask).toContainText(`${name} comes back to Brand refresh as a draft.`);
    await expect(ask.getByTestId('restore-note-1-5')).toHaveCount(0);
    await ask.getByRole('button', { name: 'Restore task' }).click();
    await expect(list.getByTestId('restore-result')).toHaveText(`Restored the draft “${name}”.`);
    await expect(row).toHaveCount(0);

    await tab(page, 'Timeline');
    await expect(drafts(page).getByRole('article', { name, exact: true })).toBeVisible();
    await expectClean(page, found);
  });
});

test.describe('the 32 days', () => {
  test('a task deleted 31 days ago has one day left and can still be restored, with its time', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    const before = await analysisOf(page, name);
    expect(before.own).toBeGreaterThan(0);
    await deleteTask(page, name);

    await advance(page, 31 * DAY);
    await refresh(page);
    await openRecentlyDeleted(page);
    const row = rowOf(page, name);
    await expect(row.getByTestId('deleted-days-left')).toHaveText('1 day left');
    await row.getByRole('button', { name: `Restore ${name}` }).click();
    await askDialog(page).getByRole('button', { name: 'Restore task' }).click();
    await expect(section(page).getByTestId('restore-result')).toContainText(`Restored “${name}”.`);
    await expect(row).toHaveCount(0);

    await tab(page, 'Timeline');
    await expect(stopped(page).getByRole('article', { name, exact: true })).toBeVisible();
    // The quarter moved on with the clock, so Analysis is not compared here: the card says the time is back.
    await expect(card(page, name)).toContainText(`${hm(before.own ?? 0)} logged`);
    await expectClean(page, found);
  });

  test('a deleted task disappears from the list once the clock is 33 days on, and with it the way to restore it', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    await deleteTask(page, name);
    const list = await openRecentlyDeleted(page);
    await expect(rowOf(page, name)).toHaveCount(1);

    await advance(page, 33 * DAY);
    await refresh(page);
    await expect(list.getByTestId('deleted-empty')).toHaveText('Nothing has been deleted in the last 32 days.');
    await expect(list.getByTestId('deleted-row')).toHaveCount(0);
    await expect(list.getByRole('button', { name: /^Restore / })).toHaveCount(0);
    await tab(page, 'Timeline');
    await expect(card(page, name)).toHaveCount(0);
    expect(await page.evaluate(() => window.__mock.calls.filter((c) => c.cmd === 'restore_task').length)).toBe(0);
    await expectClean(page, found);
  });

  test('a list that went stale as the 32 days ran out is refused in the backend’s words, and is read again', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    await deleteTask(page, name);
    const list = await openRecentlyDeleted(page);
    const row = rowOf(page, name);
    await row.getByRole('button', { name: `Restore ${name}` }).click();
    await expect(askDialog(page)).toBeVisible();

    // The 32 days end while the question is open: the backend's clock moves, the page has not asked it anything since.
    await page.evaluate((secs) => {
      window.__mock.now += secs;
    }, 33 * DAY);
    await askDialog(page).getByRole('button', { name: 'Restore task' }).click();
    await expect(askDialog(page).getByTestId('restore-error')).toHaveText('Could not restore it: deleted more than 32 days ago; restore a backup instead');
    // Nothing came back, and the list, read again, no longer offers it.
    await askDialog(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(list.getByTestId('deleted-empty')).toBeVisible();
    await expect(row).toHaveCount(0);
    await tab(page, 'Timeline');
    await expect(card(page, name)).toHaveCount(0);
    await expectClean(page, found);
  });
});
