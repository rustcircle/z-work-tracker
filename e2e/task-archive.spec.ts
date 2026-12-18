import { expect, test, type Locator, type Page } from '@playwright/test';

import { card, expectClean, open, refresh } from './support';

// Archiving old tasks by hand, in a real browser under the production CSP, against the IPC mock: from one task's card, and in one step for
// every stopped task last worked before a day. ?seed=demo: 12 March 2026, active zone Lisbon (UTC+0 until 29 March, so a day starts at 00:00Z).
// The demo has Logo concepts running, Brand guidelines and Email and invoices paused, Homepage layout and Box dieline stopped (last worked
// 11 and 10 March), and the draft Social templates.

const stopped = (page: Page): Locator => page.getByRole('region', { name: 'Stopped', exact: true });
const active = (page: Page): Locator => page.getByRole('region', { name: 'Active', exact: true });
const archiveSection = (page: Page): Locator => page.getByRole('region', { name: 'Archive', exact: true });
/** The collapsed header of the Archived section: "Archived (n)". */
const archivedToggle = (page: Page, n: number): Locator => archiveSection(page).getByRole('button', { name: `Archived (${n})` });
const bulkButton = (page: Page): Locator => page.getByRole('button', { name: 'Archive old tasks...' });
const dialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Archive old tasks' });
const archiveButton = (c: Locator, name: string): Locator => c.getByRole('button', { name: `Archive ${name}`, exact: true });
const unarchiveButton = (c: Locator, name: string): Locator => c.getByRole('button', { name: `Unarchive ${name}`, exact: true });

/** The commands the page has sent to the mock backend, by name, with their arguments. */
const callsOf = (page: Page, cmd: string): Promise<unknown[]> => page.evaluate((c) => window.__mock.calls.filter((x) => x.cmd === c).map((x) => x.args), cmd);
/** Which tasks the mock holds as archived, by id. */
const archivedIds = (page: Page): Promise<string[]> => page.evaluate(() => window.__mock.tasks.filter((t) => t.archived === true).map((t) => t.id).sort());

/**
 * Three stopped tasks nobody has worked on for months, each with a little time, put straight into the mock before the page asks for a fresh
 * snapshot: Survey A last worked 30 Sep 2025, Survey B on 15 Nov 2025 and Survey C on 20 Jan 2026. All three are in Website, a project the
 * demo has.
 */
async function seedOld(page: Page): Promise<void> {
  await page.evaluate(() => {
    const device = window.__mock.segments[0]?.deviceId ?? '';
    const old: [string, string, string][] = [
      ['t-old-a', 'Survey A', '2025-09-30'],
      ['t-old-b', 'Survey B', '2025-11-15'],
      ['t-old-c', 'Survey C', '2026-01-20'],
    ];
    for (const [id, name, day] of old) {
      window.__mock.tasks.push({
        id,
        name,
        projectId: 'p-web',
        description: null,
        state: 'stopped',
        pauseReason: null,
        createdAt: '2025-09-01T09:00:00Z',
        stoppedAt: `${day}T11:00:00Z`,
        runningElsewhere: null,
        continuedFrom: null,
      });
      window.__mock.segments.push({ id: `${id}-seg`, taskId: id, deviceId: device, start: `${day}T10:00:00Z`, end: `${day}T11:00:00Z`, provisionalEnd: null });
    }
  });
  await refresh(page);
}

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
  await page.getByRole('tab', { name: 'Analysis' }).click();
  await page.getByRole('group', { name: 'Analysis controls' }).getByRole('radio', { name: 'Quarter', exact: true }).click();
  await expect(page.getByText('Q1 2026', { exact: true })).toBeVisible();
  const kpi = page.getByRole('article', { name: 'Total time', exact: true });
  await expect(kpi).toContainText(/Exact \d+h \d\dm/);
  const total = minutes(/Exact (\d+h \d\dm)/.exec(await kpi.innerText())?.[1] ?? '');
  const row = page.getByRole('region', { name: 'All tasks by project' }).getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) });
  // The cells after the task's name: Exact, Billable, Days, State.
  const own = (await row.count()) === 0 ? null : minutes(await row.getByRole('cell').first().innerText());
  await page.getByRole('tab', { name: 'Timeline' }).click();
  return { total, own };
}

test.describe('archiving a task from its card', () => {
  test('a stopped task leaves the list for the collapsed Archived (n) section, and Unarchive brings it back where it was', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    await expect(stopped(page).getByRole('article', { name, exact: true })).toBeVisible();
    await expect(archiveSection(page).getByRole('button', { name: /^Archived \(/ })).toHaveCount(0);

    await archiveButton(card(page, name), name).click();

    // It is no longer in the list it was in, nor anywhere else on screen but the section, which starts closed and says how many it holds.
    await expect(page.getByText(`Archived “${name}”. Find it under Archived at the bottom of the task list.`)).toBeVisible();
    await expect(card(page, name)).toHaveCount(0);
    await expect(stopped(page).getByRole('article', { name, exact: true })).toHaveCount(0);
    const toggle = archivedToggle(page, 1);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // The button that was clicked went with the card, so focus went to where the card did.
    await expect(toggle).toBeFocused();
    // The other stopped task stays.
    await expect(stopped(page).getByRole('article', { name: 'Box dieline', exact: true })).toBeVisible();
    expect(await callsOf(page, 'set_task_archived')).toEqual([{ id: 't-home', archived: true }]);
    expect(await archivedIds(page)).toEqual(['t-home']);

    // Opening the section shows the card, marked Archived, with Unarchive in place of Archive.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const archived = archiveSection(page).getByRole('article', { name, exact: true });
    await expect(archived).toBeVisible();
    await expect(archived.getByText('Archived', { exact: true })).toBeVisible();
    await expect(archiveButton(archived, name)).toHaveCount(0);

    await unarchiveButton(archived, name).click();

    // Back in the list it came from, and the section is gone with nothing left in it.
    await expect(page.getByText(`Unarchived “${name}”.`)).toBeVisible();
    await expect(stopped(page).getByRole('article', { name, exact: true })).toBeVisible();
    await expect(stopped(page).getByRole('article', { name, exact: true })).toBeFocused();
    await expect(archiveSection(page).getByRole('button', { name: /^Archived \(/ })).toHaveCount(0);
    await expect(archiveButton(card(page, name), name)).toBeVisible();
    await expect(unarchiveButton(card(page, name), name)).toHaveCount(0);
    expect(await callsOf(page, 'set_task_archived')).toEqual([
      { id: 't-home', archived: true },
      { id: 't-home', archived: false },
    ]);
    expect(await archivedIds(page)).toEqual([]);
    await expectClean(page, found);
  });

  test('a paused task can be archived too, and it cannot be resumed while it is archived', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Brand guidelines';
    await expect(active(page).getByRole('article', { name, exact: true })).toBeVisible();
    await expect(card(page, name).getByRole('button', { name: 'Resume' })).toBeEnabled();
    await archiveButton(card(page, name), name).click();
    await expect(card(page, name)).toHaveCount(0);
    await archivedToggle(page, 1).click();
    const archived = archiveSection(page).getByRole('article', { name, exact: true });
    await expect(archived).toBeVisible();
    expect(await archivedIds(page)).toEqual(['t-guide']);
    // Resume is there and off, with the reason as its tooltip, until the task is unarchived.
    await expect(archived.getByRole('button', { name: 'Resume' })).toBeDisabled();
    await expect(archived.getByRole('button', { name: 'Resume' })).toHaveAttribute('title', 'This task is archived. Unarchive it first.');
    await unarchiveButton(archived, name).click();
    await expect(active(page).getByRole('article', { name, exact: true })).toBeVisible();
    await expect(card(page, name).getByRole('button', { name: 'Resume' })).toBeEnabled();
    await expectClean(page, found);
  });

  test('a running task and a draft offer no Archive action, and the backend refuses a running one the page cannot reach', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    // The card of the running task has its own controls and none of them archives; neither has the draft's.
    for (const name of ['Logo concepts', 'Social templates']) {
      const c = card(page, name);
      await expect(c).toBeVisible();
      await expect(c.getByRole('button', { name: /archive/i })).toHaveCount(0);
    }
    // The stopped and the paused ones do offer it, as a control that is there for the asking.
    await expect(archiveButton(card(page, 'Homepage layout'), 'Homepage layout')).toBeEnabled();
    await expect(archiveButton(card(page, 'Brand guidelines'), 'Brand guidelines')).toBeEnabled();
    // The backend says no to a running task whatever the page does, and nothing is archived.
    const refused = await page.evaluate(async () => {
      try {
        const w = window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } };
        await w.__TAURI_INTERNALS__.invoke('set_task_archived', { id: 't-logo', archived: true });
        return 'accepted';
      } catch (e) {
        return JSON.stringify(e);
      }
    });
    expect(refused).toContain('this task is running; pause or stop it before archiving it');
    expect(await archivedIds(page)).toEqual([]);
    expect(await page.getByRole('region', { name: 'Archive', exact: true }).getByRole('button', { name: /^Archived \(/ }).count()).toBe(0);
    await expectClean(page, found);
  });
});

test.describe('archiving old tasks in one step', () => {
  test('the dialog counts the tasks last worked before the day, and Archive N tasks archives exactly those', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    await seedOld(page);
    await bulkButton(page).click();
    const d = dialog(page);
    await expect(d).toBeVisible();

    // It opens on the day 90 days back (12 Dec 2025): Survey A and B were last worked before it, Survey C and the demo's tasks after.
    const day = d.getByLabel('Last worked before');
    await expect(day).toHaveValue('2025-12-12');
    await expect(d.getByTestId('archive-count')).toHaveText('2 stopped tasks will be archived.');
    await expect(d.getByRole('button', { name: 'Archive 2 tasks' })).toBeEnabled();

    // A day before the oldest leaves nothing to archive, and the button says so and is off.
    await day.fill('2025-09-30');
    await expect(d.getByTestId('archive-count')).toContainText('No stopped task was last worked before');
    await expect(d.getByRole('button', { name: 'Archive', exact: true })).toBeDisabled();

    // The first of February takes Survey C as well, and still not Homepage layout and Box dieline (10 and 11 March), nor the paused ones.
    await day.fill('2026-02-01');
    await expect(d.getByTestId('archive-count')).toHaveText('3 stopped tasks will be archived.');
    // Cancel changes nothing.
    await d.getByRole('button', { name: 'Cancel' }).click();
    await expect(d).toHaveCount(0);
    expect(await callsOf(page, 'archive_tasks_before')).toEqual([]);
    expect(await archivedIds(page)).toEqual([]);

    // Open again: it starts from the default day, not the one left behind.
    await bulkButton(page).click();
    await expect(d.getByLabel('Last worked before')).toHaveValue('2025-12-12');
    await d.getByLabel('Last worked before').fill('2026-02-01');
    await expect(d.getByTestId('archive-count')).toHaveText('3 stopped tasks will be archived.');
    await d.getByRole('button', { name: 'Archive 3 tasks' }).click();

    // One request, with the start of that day in Lisbon as an instant, and exactly the three old tasks are archived.
    await expect(d).toHaveCount(0);
    await expect(page.getByText('Archived 3 tasks. They are under Archived at the bottom of the task list.')).toBeVisible();
    expect(await callsOf(page, 'archive_tasks_before')).toEqual([{ before: '2026-02-01T00:00:00Z' }]);
    expect(await archivedIds(page)).toEqual(['t-old-a', 't-old-b', 't-old-c']);
    await expect(archivedToggle(page, 3)).toBeVisible();
    for (const name of ['Survey A', 'Survey B', 'Survey C']) await expect(card(page, name)).toHaveCount(0);
    // Everything else is where it was.
    for (const name of ['Homepage layout', 'Box dieline']) await expect(stopped(page).getByRole('article', { name, exact: true })).toBeVisible();
    for (const name of ['Logo concepts', 'Brand guidelines', 'Email and invoices']) await expect(active(page).getByRole('article', { name, exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Drafts', exact: true }).getByRole('article', { name: 'Social templates', exact: true })).toBeVisible();

    // They are in the section, each with its own Unarchive.
    await archivedToggle(page, 3).click();
    for (const name of ['Survey A', 'Survey B', 'Survey C']) await expect(unarchiveButton(archiveSection(page).getByRole('article', { name, exact: true }), name)).toBeVisible();
    await expectClean(page, found);
  });

  test('a day with a single task says so in the singular, and the only task archived is the one before the day', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    await seedOld(page);
    await bulkButton(page).click();
    const d = dialog(page);
    await d.getByLabel('Last worked before').fill('2025-10-01');
    await expect(d.getByTestId('archive-count')).toHaveText('1 stopped task will be archived.');
    await d.getByRole('button', { name: 'Archive 1 task' }).click();
    await expect(page.getByText('Archived 1 task. It is under Archived at the bottom of the task list.')).toBeVisible();
    expect(await archivedIds(page)).toEqual(['t-old-a']);
    await expect(archivedToggle(page, 1)).toBeVisible();
    await expectClean(page, found);
  });
});

test.describe('keyboard focus follows the task', () => {
  test('Archive goes to the Archived (n) toggle, which opens the section, and Unarchive to the card in its list', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    await archiveButton(card(page, name), name).focus();
    await page.keyboard.press('Enter');
    const toggle = archivedToggle(page, 1);
    await expect(toggle).toBeFocused();
    // From the toggle, Enter opens the section, and Unarchive is a control of the card inside it.
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await unarchiveButton(archiveSection(page).getByRole('article', { name, exact: true }), name).focus();
    await page.keyboard.press('Enter');
    await expect(stopped(page).getByRole('article', { name, exact: true })).toBeFocused();
    await expect(archiveSection(page).getByRole('button', { name: /^Archived \(/ })).toHaveCount(0);
    await expectClean(page, found);
  });

  test('Archive old tasks...: Cancel gives focus back to its button, and archiving every stopped task puts it on the toggle, the button being gone', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    await seedOld(page);
    const d = dialog(page);
    await bulkButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(d).toBeVisible();
    await d.getByRole('button', { name: 'Cancel' }).focus();
    await page.keyboard.press('Enter');
    await expect(d).toHaveCount(0);
    await expect(bulkButton(page)).toBeFocused();

    // Homepage layout and Box dieline were last worked on 11 and 10 March, so 12 March takes them and the three old surveys: every stopped task.
    await page.keyboard.press('Enter');
    await d.getByLabel('Last worked before').fill('2026-03-12');
    await expect(d.getByTestId('archive-count')).toHaveText('5 stopped tasks will be archived.');
    await d.getByRole('button', { name: 'Archive 5 tasks' }).focus();
    await page.keyboard.press('Enter');
    await expect(d).toHaveCount(0);
    await expect(bulkButton(page)).toHaveCount(0);
    await expect(archivedToggle(page, 5)).toBeFocused();
    expect(await archivedIds(page)).toHaveLength(5);
    await expectClean(page, found);
  });
});

test.describe('what archiving leaves alone', () => {
  test("an archived task's time still shows in Analysis: its row, and the total all tasks add up to, are as before", async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    const before = await analysisOf(page, name);
    expect(before.own).toBeGreaterThan(0);
    expect(before.total).toBeGreaterThan(before.own ?? 0);
    // The card says the same time is logged on it, so the row is the whole of the task's time and not a slice.
    await expect(card(page, name)).toContainText(`${hm(before.own ?? 0)} logged`);

    await archiveButton(card(page, name), name).click();
    await expect(card(page, name)).toHaveCount(0);
    expect(await archivedIds(page)).toEqual(['t-home']);

    expect(await analysisOf(page, name)).toEqual(before);
    // And the archived card, in its section, still shows the time logged on it.
    await archivedToggle(page, 1).click();
    await expect(archiveSection(page).getByRole('article', { name, exact: true })).toContainText(`${hm(before.own ?? 0)} logged`);
    await expectClean(page, found);
  });

  test('time of an archived task is on the Timeline, and its name there takes you to its card in the Archived section', async ({ page }) => {
    const found = await open(page, 'seed=demo');
    const name = 'Homepage layout';
    await archiveButton(card(page, name), name).click();
    await expect(card(page, name)).toHaveCount(0);
    const entry = page.getByTestId('entry').filter({ has: page.getByRole('button', { name, exact: true }) }).first();
    await expect(entry).toBeVisible();
    await entry.getByRole('button', { name, exact: true }).click();
    await expect(archiveSection(page).getByRole('article', { name, exact: true })).toBeFocused();
    await expectClean(page, found);
  });
});
