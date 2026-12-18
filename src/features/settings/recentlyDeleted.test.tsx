// Settings > Recently deleted: what the list says about each deleted task, restoring one against the mock backend (its time counts again),
// the backend's refusals in its own words, read-only, and how the history of changes words archiving and restoring. It runs the whole app
// on the mock backend, which is held to the Rust core's rules and strings (src/mocks/archiveRestore.test.ts).
import { clearMocks } from '@tauri-apps/api/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot as bootApp, polyfillDom } from '../../components/testKit';
import { parseIso } from '../../lib/tz';
import type { AuditEntry, Snapshot } from '../../lib/types';
import { demoState } from '../../mocks/demoSeed';
import { handle, seedLease, type LeaseSeed, type MockState } from '../../mocks/ipcMock';
import { actionWords, auditLine, entityLabel, summarize } from './auditText';
import { daysLeftText, loggedText, restorableUntil } from './RecentlyDeletedSection';

beforeEach(polyfillDom);
afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
});

const DAY = 86_400;
const WHY = 'LAPTOP is using zWorkTracker, so this computer is read-only. Take over from the banner to work here.';
const PROJECT_GONE = "its project was deleted; this task can't be restored";
const TOO_OLD = 'deleted more than 32 days ago; restore a backup instead';

let state: MockState;
const calls = (cmd: string) => state.calls.filter((c) => c.cmd === cmd).map((c) => c.args as Record<string, unknown>);

/** What the mock answers to `get_snapshot`. */
const snapshotOf = (s: MockState): Snapshot => handle(s, 'get_snapshot', {}) as Snapshot;
/** The seconds that count in a project, as its figures say. */
const exactSecs = (s: MockState, project: string): number => snapshotOf(s).projects.find((p) => p.id === project)?.figures.exactSecs ?? -1;

/** Deletes a task through the backend as it was `ago` seconds before the demo's now, then puts the clock back. */
function deleteAgo(s: MockState, cmd: 'delete_task' | 'delete_draft', id: string, ago: number): void {
  const present = s.now;
  s.now = present - ago;
  try {
    handle(s, cmd, { id });
  } finally {
    s.now = present;
  }
}

/** Settings opened on the Recently deleted section of the demo store, after `prepare` has made its deletions. */
async function open(prepare?: (s: MockState) => void, lease?: LeaseSeed) {
  const user = userEvent.setup();
  const s = demoState();
  prepare?.(s);
  if (lease) seedLease(s, lease);
  s.calls.length = 0;
  state = s;
  bootApp(s);
  await user.click(await screen.findByRole('tab', { name: 'Settings' }));
  const region = within(await screen.findByRole('region', { name: 'Recently deleted' }));
  return { user, region, s };
}

type Region = Awaited<ReturnType<typeof open>>['region'];
const rowOf = (region: Region, name: string): HTMLElement => {
  const row = region.getAllByTestId('deleted-row').find((r) => within(r).getByTestId('deleted-name').textContent === name);
  if (!row) throw new Error(`no row for ${name}`);
  return row;
};
const cells = (row: HTMLElement) => {
  const r = within(row);
  return {
    name: r.getByTestId('deleted-name').textContent,
    project: r.getByTestId('deleted-project').textContent,
    when: r.getByTestId('deleted-when').textContent,
    left: r.getByTestId('deleted-days-left').textContent,
    logged: r.queryByTestId('deleted-logged')?.textContent ?? null,
    draft: r.queryByText('Draft') !== null,
  };
};

/** Restore pressed on a task, and the confirm that follows. */
async function askToRestore(user: ReturnType<typeof userEvent.setup>, region: Region, name: string): Promise<HTMLElement> {
  await user.click(region.getByRole('button', { name: `Restore ${name}` }));
  return screen.findByRole('dialog', { name: 'Restore this task?' });
}

describe('the list', () => {
  it('shows each task with its project, when it was deleted, the days it can still be restored and the time on it, newest first', async () => {
    const { region } = await open((s) => {
      // Not in the order they were deleted in, and one past the 32 days: the list goes by when, and leaves that one out.
      deleteAgo(s, 'delete_task', 't-box', 3 * DAY);
      deleteAgo(s, 'delete_task', 't-mail', 40 * DAY);
      deleteAgo(s, 'delete_draft', 't-next', 1 * DAY);
      deleteAgo(s, 'delete_task', 't-guide', 20 * DAY);
    });
    const rows = await region.findAllByTestId('deleted-row');
    expect(rows.map(cells)).toEqual([
      { name: 'Social templates', project: 'Brand refresh', when: 'Deleted Wed 11 Mar 2026, 15:20', left: '31 days left', logged: null, draft: true },
      { name: 'Box dieline', project: 'Packaging', when: 'Deleted Mon 9 Mar 2026, 15:20', left: '29 days left', logged: '14h 40m logged', draft: false },
      { name: 'Brand guidelines', project: 'Brand refresh', when: 'Deleted Fri 20 Feb 2026, 15:20', left: '12 days left', logged: '23h 15m logged', draft: false },
    ]);
    expect(region.getByTestId('deleted-count')).toHaveTextContent('3 tasks, newest first.');
    expect(region.queryByText('Email and invoices')).toBeNull();
    expect(region.queryByTestId('deleted-empty')).toBeNull();
  });

  it('puts the last moment a task can be restored in the zone on screen, as a tooltip on the days left', async () => {
    const { region } = await open((s) => deleteAgo(s, 'delete_task', 't-box', 3 * DAY));
    // 15:20 UTC on 9 March, 32 days on: Lisbon is on summer time by then.
    expect(await region.findByTestId('deleted-days-left')).toHaveAttribute('title', 'Can be restored until Fri 10 Apr 2026, 16:20.');
  });

  it('lists a deletion exactly 32 days old, which the backend still restores, and not one a second older', async () => {
    const { region } = await open((s) => {
      deleteAgo(s, 'delete_task', 't-box', 32 * DAY);
      deleteAgo(s, 'delete_task', 't-home', 32 * DAY + 1);
    });
    const rows = await region.findAllByTestId('deleted-row');
    expect(rows.map((r) => [cells(r).name, cells(r).left])).toEqual([['Box dieline', 'Less than a day left']]);
  });

  it('says so when nothing was deleted in the last 32 days, and when the only deletion is older', async () => {
    const first = await open();
    expect(await first.region.findByTestId('deleted-empty')).toHaveTextContent('Nothing has been deleted in the last 32 days.');
    expect(first.region.queryByTestId('deleted-row')).toBeNull();
    expect(first.region.queryByTestId('deleted-count')).toBeNull();
    expect(first.region.queryByRole('list', { name: /Recently deleted tasks/ })).toBeNull();
  });

  it('says so for a store whose only deletion is older than that', async () => {
    const { region } = await open((s) => deleteAgo(s, 'delete_task', 't-box', 45 * DAY));
    expect(await region.findByTestId('deleted-empty')).toHaveTextContent('Nothing has been deleted in the last 32 days.');
  });

  it('names a project that was deleted since, and still offers the task', async () => {
    const { region } = await open((s) => {
      deleteAgo(s, 'delete_task', 't-box', DAY);
      handle(s, 'delete_project', { id: 'p-pack' });
    });
    expect(cells(rowOf(region, 'Box dieline')).project).toBe('Project deleted');
    expect(region.getByRole('button', { name: 'Restore Box dieline' })).toBeEnabled();
  });

  it('sits with Backups and Versions, and the jump bar leads to it', async () => {
    const { region } = await open();
    await region.findByTestId('deleted-empty');
    const titles = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(titles.slice(titles.indexOf('Backups'), titles.indexOf('Backups') + 4)).toEqual(['Backups', 'Versions', 'Recently deleted', 'History of changes']);
    expect(within(screen.getByRole('navigation', { name: 'Jump to a section' })).getByRole('button', { name: 'Recently deleted' })).toBeVisible();
  });
});

describe('the words under a row', () => {
  it('counts the days left up to a whole day, so a task deleted just now reads 32, and says so under a day', () => {
    const at = '2026-03-12T12:00:00Z';
    const t = parseIso(at);
    expect(restorableUntil(at)).toBe(t + 32 * DAY);
    expect(daysLeftText(at, t)).toBe('32 days left');
    expect(daysLeftText(at, t + 1)).toBe('32 days left');
    expect(daysLeftText(at, t + DAY)).toBe('31 days left');
    expect(daysLeftText(at, t + 31 * DAY)).toBe('1 day left');
    expect(daysLeftText(at, t + 31 * DAY + 1)).toBe('Less than a day left');
    expect(daysLeftText(at, t + 32 * DAY)).toBe('Less than a day left');
  });

  it('gives a task its logged time, none for a draft, and says so for a task with no time on it', () => {
    const task = { id: 't', name: 'x', projectId: 'p', deletedAt: '2026-03-12T12:00:00Z' } as const;
    expect(loggedText({ ...task, kind: 'withTime', loggedSecs: 3725 })).toBe('1h 02m logged');
    expect(loggedText({ ...task, kind: 'withTime', loggedSecs: 0 })).toBe('No time logged');
    expect(loggedText({ ...task, kind: 'draft', loggedSecs: 0 })).toBeNull();
  });
});

describe('restoring a task', () => {
  it('asks first, says that the time comes back and what devices on version 1.5 do, and brings the task and its time back on confirm', async () => {
    let before = 0;
    const { user, region, s } = await open((st) => {
      before = exactSecs(st, 'p-web');
      deleteAgo(st, 'delete_task', 't-home', 2 * DAY);
    });
    expect(before).toBeGreaterThan(0);
    // The deleted task's time is out of the project's figures until it is restored.
    expect(exactSecs(s, 'p-web')).toBeLessThan(before);
    const logged = cells(await waitFor(() => rowOf(region, 'Homepage layout'))).logged;
    expect(logged).toMatch(/^\d+h \d{2}m logged$/);

    const dialog = await askToRestore(user, region, 'Homepage layout');
    expect(calls('restore_task')).toEqual([]);
    expect(dialog).toHaveTextContent(`Homepage layout comes back to Website with all the time logged on it (${logged?.replace(' logged', '')}). That time counts again.`);
    expect(within(dialog).getByTestId('restore-note-1-5')).toHaveTextContent('Devices still on version 1.5 keep the task hidden until they update.');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();

    await user.click(within(dialog).getByRole('button', { name: 'Restore task' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls('restore_task')).toEqual([{ id: 't-home' }]);
    // The row leaves the list, and the line that says what happened takes the focus the row had.
    expect(await region.findByTestId('deleted-empty')).toBeVisible();
    expect(region.queryByTestId('deleted-row')).toBeNull();
    const result = region.getByTestId('restore-result');
    expect(result).toHaveTextContent(`Restored “Homepage layout”. It is back in Website. ${logged?.replace(' logged', '')} of logged time counts again.`);
    expect(result).toHaveFocus();
    // Against the backend: the task is back, with all its time.
    const snap = snapshotOf(s);
    expect(snap.tasks.find((t) => t.id === 't-home')).toMatchObject({ name: 'Homepage layout', projectId: 'p-web', state: 'stopped' });
    expect(snap.recentlyDeleted).toEqual([]);
    expect(exactSecs(s, 'p-web')).toBe(before);
  });

  it('is written to the history of changes in words', async () => {
    const { user, region } = await open((s) => deleteAgo(s, 'delete_task', 't-home', DAY));
    await askToRestore(user, region, 'Homepage layout');
    await user.click(screen.getByRole('button', { name: 'Restore task' }));
    await region.findByTestId('restore-result');
    const history = within(screen.getByRole('region', { name: 'History of changes' }));
    const entry = await waitFor(() => {
      const found = history.getAllByTestId('audit-entry').find((e) => e.textContent?.includes('Task restored'));
      if (!found) throw new Error('no restore in the history yet');
      return found;
    });
    expect(entry).toHaveTextContent(/Task restored by this computer/);
    expect(entry).toHaveTextContent(/Before: nothing\. After: “Homepage layout” in Website, stopped, \d+ time entries\./);
  });

  it('brings a draft back as a draft, and says nothing of version 1.5, which follows a draft coming back', async () => {
    const { user, region, s } = await open((st) => deleteAgo(st, 'delete_draft', 't-next', 4 * DAY));
    expect(cells(await waitFor(() => rowOf(region, 'Social templates'))).left).toBe('28 days left');
    const dialog = await askToRestore(user, region, 'Social templates');
    expect(dialog).toHaveTextContent('Social templates comes back to Brand refresh as a draft.');
    expect(within(dialog).queryByTestId('restore-note-1-5')).toBeNull();
    expect(dialog).not.toHaveTextContent('1.5');
    expect(dialog).not.toHaveTextContent('time logged');
    await user.click(within(dialog).getByRole('button', { name: 'Restore task' }));
    expect(await region.findByTestId('deleted-empty')).toBeVisible();
    expect(region.getByTestId('restore-result')).toHaveTextContent('Restored the draft “Social templates”.');
    expect(calls('restore_task')).toEqual([{ id: 't-next' }]);
    expect(snapshotOf(s).tasks.find((t) => t.id === 't-next')?.state).toBe('draft');
  });

  it('words a task deleted with its time that holds none without promising any, and still notes version 1.5', async () => {
    // A draft deleted the way a task with time is: it counts as deleted with its time, though nothing was logged on it.
    const { user, region } = await open((s) => deleteAgo(s, 'delete_task', 't-next', 6 * DAY));
    expect(cells(await waitFor(() => rowOf(region, 'Social templates')))).toMatchObject({ logged: 'No time logged', draft: false, left: '26 days left' });
    const dialog = await askToRestore(user, region, 'Social templates');
    expect(dialog).toHaveTextContent('Social templates comes back to Brand refresh, as it was.');
    expect(dialog).not.toHaveTextContent('counts again');
    expect(within(dialog).getByTestId('restore-note-1-5')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Restore task' }));
    await waitFor(() => expect(region.getByTestId('restore-result')).toHaveTextContent('Restored “Social templates”. It is back in Brand refresh.'));
    expect(region.getByTestId('restore-result')).not.toHaveTextContent('counts again');
  });

  it('sends nothing when the confirm is cancelled, and the task stays in the list', async () => {
    const { user, region } = await open((s) => deleteAgo(s, 'delete_task', 't-box', DAY));
    const dialog = await askToRestore(user, region, 'Box dieline');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls('restore_task')).toEqual([]);
    expect(region.getByRole('button', { name: 'Restore Box dieline' })).toHaveFocus();
    expect(region.queryByTestId('restore-result')).toBeNull();
  });

  it('restores one task and leaves the others listed', async () => {
    const { user, region } = await open((s) => {
      deleteAgo(s, 'delete_task', 't-box', 2 * DAY);
      deleteAgo(s, 'delete_task', 't-guide', 5 * DAY);
    });
    await askToRestore(user, region, 'Box dieline');
    await user.click(screen.getByRole('button', { name: 'Restore task' }));
    await waitFor(() => expect(region.queryByRole('button', { name: 'Restore Box dieline' })).toBeNull());
    expect(region.getAllByTestId('deleted-row').map((r) => cells(r).name)).toEqual(['Brand guidelines']);
    expect(region.getByTestId('deleted-count')).toHaveTextContent('1 task, newest first.');
  });
});

describe('when the backend refuses', () => {
  it('shows its words in the confirm, which stays open, and the task stays in the list: the project was deleted', async () => {
    const { user, region, s } = await open((st) => {
      deleteAgo(st, 'delete_task', 't-box', DAY);
      handle(st, 'delete_project', { id: 'p-pack' });
    });
    const dialog = await askToRestore(user, region, 'Box dieline');
    expect(dialog).toHaveTextContent('Box dieline comes back to its project');
    await user.click(within(dialog).getByRole('button', { name: 'Restore task' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(`Could not restore it: ${PROJECT_GONE}`);
    expect(within(dialog).getByText(PROJECT_GONE)).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Restore this task?' })).toBeVisible();
    expect(calls('restore_task')).toEqual([{ id: 't-box' }]);
    expect(region.getByTestId('deleted-row')).toBeVisible();
    expect(region.queryByTestId('restore-result')).toBeNull();
    expect(snapshotOf(s).recentlyDeleted.map((d) => d.id)).toEqual(['t-box']);
    // Closing it takes the words away with it, and asking again starts clean.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const again = await askToRestore(user, region, 'Box dieline');
    expect(within(again).queryByRole('alert')).toBeNull();
  });

  it('shows the words of the 32 days running out while the page was open, and the task leaves a list that was behind', async () => {
    const { user, region, s } = await open((st) => deleteAgo(st, 'delete_task', 't-box', 32 * DAY - 3600));
    expect(cells(await waitFor(() => rowOf(region, 'Box dieline'))).left).toBe('Less than a day left');
    const dialog = await askToRestore(user, region, 'Box dieline');
    // Two hours pass before the answer: the deletion is now older than 32 days.
    s.now += 2 * 3600;
    await user.click(within(dialog).getByRole('button', { name: 'Restore task' }));
    expect(await within(dialog).findByText(TOO_OLD)).toBeVisible();
    await waitFor(() => expect(region.queryByTestId('deleted-row')).toBeNull());
    expect(region.getByTestId('deleted-empty')).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Restore this task?' })).toBeVisible();
    expect(snapshotOf(s).tasks.some((t) => t.id === 't-box')).toBe(false);
  });

  it('shows a failure that is not a refusal, and the same confirm can try again', async () => {
    const { user, region, s } = await open((st) => {
      deleteAgo(st, 'delete_task', 't-box', DAY);
      st.failNext = ['restore_task'];
    });
    const dialog = await askToRestore(user, region, 'Box dieline');
    await user.click(within(dialog).getByRole('button', { name: 'Restore task' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not restore it: mock: restore_task failed');
    expect(within(dialog).getByRole('button', { name: 'Restore task' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await user.click(within(dialog).getByRole('button', { name: 'Restore task' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(region.getByTestId('restore-result')).toHaveTextContent('Restored “Box dieline”.');
    expect(calls('restore_task')).toHaveLength(2);
    expect(snapshotOf(s).tasks.some((t) => t.id === 't-box')).toBe(true);
  });
});

describe('while another computer is using the app', () => {
  it('switches Restore off and says why in the section\'s read-only note, and sends nothing', async () => {
    const { user, region } = await open((s) => deleteAgo(s, 'delete_task', 't-box', DAY), 'live');
    expect(await region.findByTestId('read-only-note')).toHaveTextContent(WHY);
    const button = region.getByRole('button', { name: 'Restore Box dieline' });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls('restore_task')).toEqual([]);
    // The list itself is still there to read.
    expect(cells(rowOf(region, 'Box dieline')).left).toBe('31 days left');
  });

  it('leaves it on, with no note, for the computer that holds the turn to change data', async () => {
    const { region } = await open((s) => deleteAgo(s, 'delete_task', 't-box', DAY), 'mine');
    expect(await region.findByRole('button', { name: 'Restore Box dieline' })).toBeEnabled();
    expect(region.queryByTestId('read-only-note')).toBeNull();
  });
});

describe('the history of changes words a task archived, put back and restored', () => {
  const entry = (over: Partial<AuditEntry>): AuditEntry => ({ id: 'a', at: '2026-03-12T15:20:00Z', by: 'dev', entity: 'task', entityId: 't', action: 'archive', reason: '', before: null, after: null, ...over });
  const line = (e: AuditEntry) => auditLine(e, 'UTC', 'dev', 'Office PC');

  it('names the entity and the actions in plain words', () => {
    expect(entityLabel('task')).toBe('Task');
    expect(actionWords('archive')).toBe('archived');
    expect(actionWords('unarchive')).toBe('unarchived');
    expect(actionWords('restore')).toBe('restored');
  });

  it('reads one task archived or put back as the flag that changed', () => {
    expect(line(entry({ action: 'archive', before: { archived: false }, after: { archived: true } }))).toMatchObject({ by: 'this computer (Office PC)', before: 'not archived', after: 'archived' });
    expect(line(entry({ action: 'unarchive', before: { archived: true }, after: { archived: false } }))).toMatchObject({ before: 'archived', after: 'not archived' });
  });

  it('reads a run of "archive old tasks" as how many tasks, and before when they were last worked', () => {
    const run = (count: number) => entry({ entityId: '', action: 'archive', before: null, after: { archivedBefore: '2026-01-01T00:00:00Z', count, taskIds: ['a', 'b', 'c'].slice(0, count) } });
    expect(line(run(3))).toMatchObject({ before: 'nothing', after: '3 tasks last worked before 2026-01-01 00:00' });
    expect(line(run(1)).after).toBe('1 task last worked before 2026-01-01 00:00');
    expect(auditLine(run(3), 'America/New_York', 'dev', 'x').after).toBe('3 tasks last worked before 2025-12-31 19:00');
  });

  it('reads a restore as the task that came back, as a delete reads as the task that went', () => {
    const task = { name: 'Brand guidelines', project: 'Brand refresh', state: 'paused', segments: 3, pauses: 1 };
    expect(line(entry({ action: 'restore', before: null, after: task }))).toMatchObject({ before: 'nothing', after: '“Brand guidelines” in Brand refresh, paused, 3 time entries, 1 billable pause' });
    expect(line(entry({ action: 'delete', before: task, after: null }))).toMatchObject({ before: '“Brand guidelines” in Brand refresh, paused, 3 time entries, 1 billable pause', after: 'nothing' });
  });

  it('leaves other records of those shapes as they were worded', () => {
    expect(summarize({ archived: true, other: 1 }, 'UTC')).toBe('archived true, other 1');
    expect(summarize({ archivedBefore: '2026-01-01T00:00:00Z' }, 'UTC')).toBe('archivedBefore 2026-01-01 00:00');
    expect(summarize({ count: 3 }, 'UTC')).toBe('count 3');
  });
});
