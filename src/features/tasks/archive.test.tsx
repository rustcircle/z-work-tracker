// Archiving old tasks by hand and by date, on the whole page over the mock backend (which holds the rules and the exact words of the Rust core):
// the Archive action on a card, the collapsed "Archived (n)" section at the bottom of the list with Unarchive, the "Archive old tasks..."
// dialog that says how many tasks it will archive before it does, and the places that must never start an archived task.
import { emit } from '@tauri-apps/api/event';
import { clearMocks } from '@tauri-apps/api/mocks';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readOnlyMessage } from '../../app/useReadOnly';
import { boot as bootApp, polyfillDom } from '../../components/testKit';
import { api } from '../../lib/api';
import type { TaskState, WithId } from '../../lib/types';
import { demoState } from '../../mocks/demoSeed';
import { emptyState, handle, relaunch, seedLease, type LeaseSeed, type MockState } from '../../mocks/ipcMock';
import { ARCHIVED_WHY } from './taskLogic';

const WHY = readOnlyMessage('LAPTOP');

let state: MockState;
beforeEach(polyfillDom);
afterEach(() => {
  cleanup();
  clearMocks();
  vi.restoreAllMocks();
});

function boot(s: MockState, lease?: LeaseSeed) {
  state = s;
  if (lease) seedLease(s, lease);
  return bootApp(s);
}
const calls = (cmd: string) => state.calls.filter((c) => c.cmd === cmd).map((c) => c.args as Record<string, unknown>);
const rail = () => within(screen.getByRole('complementary', { name: 'Tasks' }));
const card = async (name: string) => within(await screen.findByRole('article', { name }));
/** The toggle of the Archived section, found by its count so that waiting for it also waits for the list to change. */
const archivedToggle = (n: number) => screen.findByRole('button', { name: `Archived (${n})` });
const stored = (s: MockState, id: string) => {
  const t = s.tasks.find((x) => x.id === id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
};
const archivedNames = (s: MockState): string[] => s.tasks.filter((t) => t.archived).map((t) => t.name).sort();
/** What has keyboard focus, in words, for a failure message. */
const focusedNow = (): string => {
  const at = document.activeElement;
  return at === null || at === document.body ? 'nothing (the page)' : `${at.tagName.toLowerCase()} "${at.getAttribute('aria-label') ?? at.textContent?.trim().slice(0, 40) ?? ''}"`;
};
/** Presses a control the way a keyboard user does: focus it, then Enter. */
const press = async (user: ReturnType<typeof userEvent.setup>, control: HTMLElement): Promise<void> => {
  control.focus();
  expect(control).toHaveFocus();
  await user.keyboard('{Enter}');
};

describe('the Archive action on a card', () => {
  it('is offered on a stopped task and on a paused one, and on no draft and no running task', async () => {
    boot(demoState());
    await screen.findByRole('article', { name: 'Logo concepts' });
    const offered = (name: string) => screen.queryByRole('button', { name: `Archive ${name}` }) !== null;
    expect({ stopped: offered('Homepage layout'), paused: offered('Brand guidelines'), running: offered('Logo concepts'), draft: offered('Social templates') }).toEqual({ stopped: true, paused: true, running: false, draft: false });
  });

  it('takes the card out of the list and into the collapsed Archived section, and Unarchive brings it back', async () => {
    const user = userEvent.setup();
    boot(demoState());
    await user.click(await screen.findByRole('button', { name: 'Archive Homepage layout' }));
    await waitFor(() => expect(calls('set_task_archived')).toEqual([{ id: 't-home', archived: true }]));
    // The card left the list, and with the section closed it is not on the page at all.
    const toggle = await archivedToggle(1);
    expect(screen.queryByRole('article', { name: 'Homepage layout' })).toBeNull();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(await screen.findByText('Archived “Homepage layout”. Find it under Archived at the bottom of the task list.')).toBeVisible();
    // Opened, the section holds the card, marked as archived, with Unarchive where Archive was.
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const archived = await card('Homepage layout');
    expect(archived.getByText('Archived')).toBeVisible();
    expect(archived.queryByRole('button', { name: 'Archive Homepage layout' })).toBeNull();
    await user.click(archived.getByRole('button', { name: 'Unarchive Homepage layout' }));
    await waitFor(() => expect(calls('set_task_archived')).toEqual([{ id: 't-home', archived: true }, { id: 't-home', archived: false }]));
    // Back among the stopped tasks, and with nothing archived left the section is gone.
    expect(await within(screen.getByRole('region', { name: 'Stopped' })).findByRole('article', { name: 'Homepage layout' })).toBeVisible();
    expect(rail().queryByRole('button', { name: /^Archived \(/ })).toBeNull();
    expect(await screen.findByText('Unarchived “Homepage layout”.')).toBeVisible();
    expect(stored(state, 't-home').archived).toBeFalsy();
  });

  it('archives a paused task as well, which then cannot be resumed: Resume is off and says why', async () => {
    const user = userEvent.setup();
    boot(demoState());
    await user.click(await screen.findByRole('button', { name: 'Archive Brand guidelines' }));
    await user.click(await archivedToggle(1));
    const guide = await card('Brand guidelines');
    expect(guide.getByRole('button', { name: 'Resume' })).toBeDisabled();
    expect(guide.getByRole('button', { name: 'Resume' })).toHaveAttribute('title', ARCHIVED_WHY);
    // It is not among the active tasks any more.
    expect(within(screen.getByRole('region', { name: 'Active' })).queryByRole('article', { name: 'Brand guidelines' })).toBeNull();
    expect(calls('resume_task')).toEqual([]);
  });

  it('shows the backend\'s refusal in the banner when it refuses, and the card stays where it was', async () => {
    const user = userEvent.setup();
    boot(demoState());
    const home = await card('Homepage layout');
    // Another computer started the task again between the page's last look and the click.
    vi.spyOn(api, 'setTaskArchived').mockRejectedValueOnce({ code: 'validation', message: 'this task is running; pause or stop it before archiving it' });
    await user.click(home.getByRole('button', { name: 'Archive Homepage layout' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('this task is running; pause or stop it before archiving it');
    expect(screen.getByRole('article', { name: 'Homepage layout' })).toBeVisible();
    expect(rail().queryByRole('button', { name: /^Archived \(/ })).toBeNull();
  });
});

describe('the Archived section', () => {
  it('is closed to begin with, sits after the other lists, and counts only what the filter lets through', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-home').archived = true;
    stored(s, 't-box').archived = true;
    boot(s);
    const toggle = await archivedToggle(2);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('article', { name: 'Box dieline' })).toBeNull();
    // It is the last thing in the list.
    const regions = rail().getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(regions.at(-1)).toBe('Archive');
    expect(regions.slice(0, -1)).toEqual(['Active', 'Drafts']);
    // A filter narrows it like the lists, and a filter only an archived task fits is not "no match".
    const search = within(screen.getByTestId('task-filter-tasks')).getByRole('searchbox');
    await user.type(search, 'dieline');
    await user.click(await archivedToggle(1));
    expect(await screen.findByRole('article', { name: 'Box dieline' })).toBeVisible();
    expect(screen.queryByRole('article', { name: 'Homepage layout' })).toBeNull();
    expect(rail().queryByText('No task matches this filter.')).toBeNull();
    await user.clear(search);
    await archivedToggle(2);
  });

  it('keeps an archived task that is running in its own list, with its timer and a way to unarchive it, and not in the closed section', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-logo').archived = true; // another computer started it after it was archived
    boot(s);
    const logo = await card('Logo concepts');
    expect(logo.getByRole('button', { name: 'Pause' })).toBeEnabled();
    expect(logo.getByText('Archived')).toBeVisible();
    expect(logo.queryByRole('button', { name: 'Archive Logo concepts' })).toBeNull();
    expect(rail().queryByRole('button', { name: /^Archived \(/ })).toBeNull();
    // It can be unarchived from where it is.
    await user.click(logo.getByRole('button', { name: 'Unarchive Logo concepts' }));
    await waitFor(() => expect(calls('set_task_archived')).toEqual([{ id: 't-logo', archived: false }]));
    await waitFor(() => expect(within(screen.getByRole('article', { name: 'Logo concepts' })).queryByText('Archived')).toBeNull());
  });

  it('closes again when nothing is archived any more, so the next task archived finds it closed', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-home').archived = true;
    boot(s);
    await user.click(await archivedToggle(1));
    await user.click((await card('Homepage layout')).getByRole('button', { name: 'Unarchive Homepage layout' }));
    await waitFor(() => expect(rail().queryByRole('button', { name: /^Archived \(/ })).toBeNull());
    await user.click(await screen.findByRole('button', { name: 'Archive Homepage layout' }));
    expect(await archivedToggle(1)).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('keyboard focus when the control that had it leaves the page', () => {
  it('Archive on a stopped card: focus goes to the Archived (n) toggle, which is not on the page until the task is archived', async () => {
    const user = userEvent.setup();
    boot(demoState());
    await press(user, await screen.findByRole('button', { name: 'Archive Homepage layout' }));
    const toggle = await archivedToggle(1);
    await waitFor(() => expect(toggle, focusedNow()).toHaveFocus());
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('Archive on a paused card, and while the section is open already: focus goes to the toggle too', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-box').archived = true;
    boot(s);
    const toggle = await archivedToggle(1);
    await user.click(toggle);
    await card('Box dieline');
    await press(user, screen.getByRole('button', { name: 'Archive Brand guidelines' }));
    await archivedToggle(2);
    await waitFor(() => expect(toggle, focusedNow()).toHaveFocus());
    // The section was open and stays open, and the paused task joined the stopped one in it.
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByRole('region', { name: 'Archive' })).getByRole('article', { name: 'Brand guidelines' })).toBeVisible();
  });

  it('a refusal moves nothing: the Archive button keeps the focus', async () => {
    const user = userEvent.setup();
    boot(demoState());
    const archive = await screen.findByRole('button', { name: 'Archive Homepage layout' });
    vi.spyOn(api, 'setTaskArchived').mockRejectedValueOnce({ code: 'validation', message: 'this task is running; pause or stop it before archiving it' });
    await press(user, archive);
    expect(await screen.findByRole('alert')).toHaveTextContent('this task is running');
    expect(archive).toHaveFocus();
  });

  it('only a keyboard user is scrolled to the toggle: a click leaves the list where it is, with the toggle focused all the same', async () => {
    const user = userEvent.setup();
    const scrolled = vi.fn();
    // jsdom has no scrollIntoView (so this is undefined at run time); the page calls it when there is one.
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrolled;
    try {
      boot(demoState());
      await user.click(await screen.findByRole('button', { name: 'Archive Homepage layout' }));
      const toggle = await archivedToggle(1);
      await waitFor(() => expect(toggle, focusedNow()).toHaveFocus());
      expect(scrolled).not.toHaveBeenCalled();
      await press(user, screen.getByRole('button', { name: 'Archive Brand guidelines' }));
      await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
      expect(scrolled.mock.contexts[0]).toBe(await archivedToggle(2));
      expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('Unarchive: the card is focused where it is now, back in its list', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-home').archived = true;
    boot(s);
    await user.click(await archivedToggle(1));
    await press(user, (await card('Homepage layout')).getByRole('button', { name: 'Unarchive Homepage layout' }));
    const back = await within(screen.getByRole('region', { name: 'Stopped' })).findByRole('article', { name: 'Homepage layout' });
    await waitFor(() => expect(back, focusedNow()).toHaveFocus());
    expect(rail().queryByRole('button', { name: /^Archived \(/ })).toBeNull();
  });

  it('Unarchive of a paused task: the card is focused among the active ones', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-guide').archived = true;
    boot(s);
    await user.click(await archivedToggle(1));
    await press(user, (await card('Brand guidelines')).getByRole('button', { name: 'Unarchive Brand guidelines' }));
    const back = await within(screen.getByRole('region', { name: 'Active' })).findByRole('article', { name: 'Brand guidelines' });
    await waitFor(() => expect(back, focusedNow()).toHaveFocus());
  });

  it('Unarchive of a task that is running (another computer started it): the card stays and takes the focus the button had', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-logo').archived = true;
    boot(s);
    await press(user, (await card('Logo concepts')).getByRole('button', { name: 'Unarchive Logo concepts' }));
    const logo = screen.getByRole('article', { name: 'Logo concepts' });
    await waitFor(() => expect(logo, focusedNow()).toHaveFocus());
    expect(within(logo).queryByText('Archived')).toBeNull();
  });

  it('Unarchive of an old task the short list of stopped tasks hides: the list opens, and the card is there with the focus', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-home').archived = true;
    // Eight stopped tasks worked on after it, so that unarchived it would be ninth, and the list shows eight.
    const project = stored(s, 't-home').projectId;
    for (let i = 1; i <= 8; i += 1) {
      const { id } = handle(s, 'create_task', { input: { name: `Newer ${i}`, projectId: project, description: null } }) as WithId;
      const t = stored(s, id);
      t.state = 'stopped';
      t.stoppedAt = `2026-03-12T0${i}:30:00Z`;
      handle(s, 'add_manual_entry', { input: { taskId: id, start: `2026-03-12T0${i}:00:00Z`, end: `2026-03-12T0${i}:30:00Z`, reason: 'seed', allowOverlap: true } });
    }
    boot(s);
    await user.click(await archivedToggle(1));
    const stoppedList = within(screen.getByRole('region', { name: 'Stopped' }));
    expect(stoppedList.queryByRole('article', { name: 'Homepage layout' })).toBeNull();
    await press(user, (await card('Homepage layout')).getByRole('button', { name: 'Unarchive Homepage layout' }));
    const back = await stoppedList.findByRole('article', { name: 'Homepage layout' });
    await waitFor(() => expect(back, focusedNow()).toHaveFocus());
  });
});

describe('while another computer holds the lease', () => {
  it('Archive, Unarchive and Archive old tasks are off, each saying why, and nothing is sent', async () => {
    const user = userEvent.setup();
    const s = demoState();
    stored(s, 't-box').archived = true;
    boot(s, 'live');
    const home = await card('Homepage layout');
    expect(home.getByRole('button', { name: 'Archive Homepage layout' })).toBeDisabled();
    expect(home.getByRole('button', { name: 'Archive Homepage layout' })).toHaveAttribute('title', WHY);
    const bulk = rail().getByRole('button', { name: 'Archive old tasks...' });
    expect(bulk).toBeDisabled();
    expect(bulk).toHaveAttribute('title', WHY);
    await user.click(await archivedToggle(1));
    const box = await card('Box dieline');
    expect(box.getByRole('button', { name: 'Unarchive Box dieline' })).toBeDisabled();
    expect(box.getByRole('button', { name: 'Unarchive Box dieline' })).toHaveAttribute('title', WHY);
    expect(calls('set_task_archived')).toEqual([]);
    expect(calls('archive_tasks_before')).toEqual([]);
  });
});

describe('Archive old tasks...', () => {
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: 'Archive old tasks...' }));
    return within(await screen.findByRole('dialog', { name: 'Archive old tasks' }));
  };
  const day = (d: ReturnType<typeof within>) => d.getByLabelText('Last worked before');
  const count = (d: ReturnType<typeof within>) => d.getByTestId('archive-count');

  it('opens on the day 90 days ago, and with no task that old it says so and cannot archive', async () => {
    const user = userEvent.setup();
    boot(demoState());
    const dialog = await open(user);
    // 12 March 2026 less 90 days, on the calendar of the zone the page shows days in.
    expect(day(dialog)).toHaveValue('2025-12-12');
    expect(count(dialog)).toHaveTextContent('No stopped task was last worked before Fri 12 Dec 2025.');
    expect(dialog.getByRole('button', { name: 'Archive' })).toBeDisabled();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
    expect(calls('archive_tasks_before')).toEqual([]);
  });

  it('says how many tasks a day archives before it does, and archives exactly those, from the start of that day', async () => {
    const user = userEvent.setup();
    boot(demoState());
    const dialog = await open(user);
    fireEvent.change(day(dialog), { target: { value: '2026-03-11' } });
    // Box dieline was stopped at 12:00 on 10 March but its last stretch ended at 16:30; Homepage layout was worked on the 11th.
    await waitFor(() => expect(count(dialog)).toHaveTextContent('1 stopped task will be archived.'));
    await user.click(dialog.getByRole('button', { name: 'Archive 1 task' }));
    await waitFor(() => expect(calls('archive_tasks_before')).toEqual([{ before: '2026-03-11T00:00:00Z' }]));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
    await archivedToggle(1);
    expect(screen.queryByRole('article', { name: 'Box dieline' })).toBeNull();
    expect(screen.getByRole('article', { name: 'Homepage layout' })).toBeVisible();
    expect(archivedNames(state)).toEqual(['Box dieline']);
    expect(await screen.findByText('Archived 1 task. It is under Archived at the bottom of the task list.')).toBeVisible();
  });

  it('is not offered once every stopped task is archived', async () => {
    const s = demoState();
    stored(s, 't-home').archived = true;
    stored(s, 't-box').archived = true;
    boot(s);
    await archivedToggle(2);
    expect(rail().queryByRole('button', { name: 'Archive old tasks...' })).toBeNull();
  });

  it('shows the backend\'s refusal inside the dialog, keeps it open, and archives nothing', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'archiveTasksBefore').mockRejectedValueOnce({ code: 'validation', message: 'the date is not a valid time' });
    boot(demoState());
    const dialog = await open(user);
    fireEvent.change(day(dialog), { target: { value: '2026-03-11' } });
    await waitFor(() => expect(count(dialog)).toHaveTextContent('1 stopped task'));
    await user.click(dialog.getByRole('button', { name: 'Archive 1 task' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('the date is not a valid time');
    expect(dialog.getByRole('button', { name: 'Archive 1 task' })).toBeEnabled();
    expect(archivedNames(state)).toEqual([]);
  });

  it('cannot be confirmed while another computer holds the lease', async () => {
    const user = userEvent.setup();
    const s = demoState();
    boot(s);
    const dialog = await open(user);
    fireEvent.change(day(dialog), { target: { value: '2026-03-11' } });
    await waitFor(() => expect(count(dialog)).toHaveTextContent('1 stopped task'));
    // The lease is lost while the dialog is open.
    await act(async () => {
      seedLease(s, 'live');
      await emit('state-changed');
    });
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Archive 1 task' })).toBeDisabled());
    expect(dialog.getByRole('button', { name: 'Archive 1 task' })).toHaveAttribute('title', WHY);
    expect(calls('archive_tasks_before')).toEqual([]);
  });

  describe('keyboard focus afterwards', () => {
    /** Opens the dialog from the trigger by keyboard, picks `chosen` as the day and waits for the count the page gives for it. */
    const openOn = async (user: ReturnType<typeof userEvent.setup>, chosen: string, said: string) => {
      const trigger = await screen.findByRole('button', { name: 'Archive old tasks...' });
      await press(user, trigger);
      const dialog = within(await screen.findByRole('dialog', { name: 'Archive old tasks' }));
      fireEvent.change(day(dialog), { target: { value: chosen } });
      await waitFor(() => expect(count(dialog)).toHaveTextContent(said));
      return { trigger, dialog };
    };

    it('archiving every stopped task takes away the button that opened the dialog, and focus goes to the Archived (n) toggle', async () => {
      const user = userEvent.setup();
      boot(demoState());
      const { trigger, dialog } = await openOn(user, '2026-03-12', '2 stopped tasks will be archived.');
      await press(user, dialog.getByRole('button', { name: 'Archive 2 tasks' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
      const toggle = await archivedToggle(2);
      expect(trigger.isConnected).toBe(false);
      await waitFor(() => expect(toggle, focusedNow()).toHaveFocus());
    });

    it('archiving some leaves the button where it was, and focus goes to the toggle all the same: that is where the tasks went', async () => {
      const user = userEvent.setup();
      boot(demoState());
      const { trigger, dialog } = await openOn(user, '2026-03-11', '1 stopped task will be archived.');
      await press(user, dialog.getByRole('button', { name: 'Archive 1 task' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
      const toggle = await archivedToggle(1);
      expect(trigger.isConnected).toBe(true);
      await waitFor(() => expect(toggle, focusedNow()).toHaveFocus());
    });

    it('Cancel and Escape give the focus back to the button that opened the dialog, and the toggle is not touched', async () => {
      const user = userEvent.setup();
      const s = demoState();
      stored(s, 't-box').archived = true;
      boot(s);
      const toggle = await archivedToggle(1);
      const { trigger, dialog } = await openOn(user, '2026-03-12', '1 stopped task will be archived.');
      await press(user, dialog.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
      expect(trigger, focusedNow()).toHaveFocus();
      await press(user, trigger);
      await screen.findByRole('dialog', { name: 'Archive old tasks' });
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
      expect(trigger, focusedNow()).toHaveFocus();
      expect(toggle).not.toHaveFocus();
      expect(calls('archive_tasks_before')).toEqual([]);
    });

    it('a filter that hides every archived task leaves no toggle: focus stays in the rail, on New task, and not on the page', async () => {
      const user = userEvent.setup();
      boot(demoState());
      await screen.findByRole('article', { name: 'Homepage layout' });
      await user.type(within(screen.getByTestId('task-filter-tasks')).getByRole('searchbox'), 'Logo');
      await waitFor(() => expect(screen.queryByRole('article', { name: 'Homepage layout' })).toBeNull());
      const { trigger, dialog } = await openOn(user, '2026-03-12', '2 stopped tasks will be archived.');
      await press(user, dialog.getByRole('button', { name: 'Archive 2 tasks' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
      await waitFor(() => expect(trigger.isConnected).toBe(false));
      expect(rail().queryByRole('button', { name: /^Archived \(/ })).toBeNull();
      await waitFor(() => expect(screen.getByRole('button', { name: 'New task' }), focusedNow()).toHaveFocus());
    });
  });
});

describe('Archive old tasks... in a zone that is not UTC', () => {
  const NOW = '2026-03-12T12:00:00Z';
  const call = <T,>(s: MockState, cmd: string, a: Record<string, unknown> = {}) => handle(s, cmd, a) as T; // the mock's reply is the command's result type

  /** A store at 12 March 2026 that shows days in `zone`, with one project. The launch is warm, so a start asks for no fields. */
  function world(zone: string): { s: MockState; project: string } {
    const s = emptyState(NOW);
    s.warm = true;
    s.settings = { ...s.settings, myZone: zone, activeZone: zone };
    const project = call<WithId>(s, 'create_project', { input: { name: 'Alpha', color: '#2563eb', billable: true, budgetHours: 40, clientZone: null } }).id;
    return { s, project };
  }

  interface Seed {
    state?: TaskState;
    stoppedAt?: string | null;
    archived?: boolean;
    /** Time entered by hand, as [start, end]. */
    time?: [string, string][];
  }
  function addTask(s: MockState, project: string, name: string, seed: Seed = {}): void {
    const { id } = call<WithId>(s, 'create_task', { input: { name, projectId: project, description: null } });
    const t = stored(s, id);
    t.state = seed.state ?? 'stopped';
    t.pauseReason = t.state === 'paused' ? { kind: 'user' } : null;
    t.stoppedAt = seed.stoppedAt ?? null;
    t.archived = seed.archived ?? false;
    for (const [start, end] of seed.time ?? []) call(s, 'add_manual_entry', { input: { taskId: id, start, end, reason: 'seed', allowOverlap: true } });
  }

  it('counts the day from its own midnight, by the later of the stop and the last stretch, and leaves the others alone', async () => {
    const user = userEvent.setup();
    const { s, project } = world('Pacific/Auckland');
    // Auckland is UTC+13 in February: its 11 February starts at 11:00 UTC on the 10th.
    addTask(s, project, 'Morning work', { stoppedAt: '2026-02-10T10:00:00Z', time: [['2026-02-10T09:00:00Z', '2026-02-10T10:00:00Z']] });
    // Last worked at 01:30 on the 11th in Auckland, 12:30 UTC on the 10th: after that midnight here, though before UTC's.
    addTask(s, project, 'Evening work', { stoppedAt: '2026-02-10T12:30:00Z', time: [['2026-02-10T11:30:00Z', '2026-02-10T12:30:00Z']] });
    addTask(s, project, 'Long gone', { stoppedAt: '2026-01-05T12:00:00Z', time: [['2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z']] });
    // Stopped long ago, but time was added by hand for later.
    addTask(s, project, 'Added later', { stoppedAt: '2026-01-05T12:00:00Z', time: [['2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z'], ['2026-02-20T09:00:00Z', '2026-02-20T10:00:00Z']] });
    // Never archived by date: paused, draft, no time at all, and archived already.
    addTask(s, project, 'Paused old', { state: 'paused', time: [['2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z']] });
    addTask(s, project, 'Draft old', { state: 'draft' });
    addTask(s, project, 'Blank', { stoppedAt: null });
    addTask(s, project, 'Shelved already', { stoppedAt: '2026-01-05T12:00:00Z', archived: true, time: [['2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z']] });
    boot(s);
    await user.click(await screen.findByRole('button', { name: 'Archive old tasks...' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Archive old tasks' }));
    // 12:00 UTC is already 13 March in Auckland, so 90 days back is 13 December, where UTC would say the 12th.
    expect(dialog.getByLabelText('Last worked before')).toHaveValue('2025-12-13');
    fireEvent.change(dialog.getByLabelText('Last worked before'), { target: { value: '2026-02-11' } });
    await waitFor(() => expect(dialog.getByTestId('archive-count')).toHaveTextContent('2 stopped tasks will be archived.'));
    await user.click(dialog.getByRole('button', { name: 'Archive 2 tasks' }));
    await waitFor(() => expect(calls('archive_tasks_before')).toEqual([{ before: '2026-02-10T11:00:00Z' }]));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Archive old tasks' })).toBeNull());
    expect(archivedNames(state)).toEqual(['Long gone', 'Morning work', 'Shelved already']);
    // The page and the backend agree: the three are under Archived, and the others are where they were.
    await user.click(await archivedToggle(3));
    for (const name of ['Long gone', 'Morning work', 'Shelved already']) expect(await screen.findByRole('article', { name })).toBeVisible();
    for (const name of ['Evening work', 'Added later', 'Blank', 'Paused old', 'Draft old']) expect(screen.getByRole('article', { name })).toBeVisible();
  });
});

describe('after a cold launch', () => {
  /** Every task has paused as "app quit", and the launch is cold. */
  const cold = (prepare: (s: MockState) => void): MockState => {
    const s = demoState();
    prepare(s);
    relaunch(s);
    return s;
  };
  const coldResume = (taskId: string) =>
    act(async () => {
      await emit('cold-resume', { taskId });
    });

  it('the tray\'s Resume never offers to continue an archived task, and still does for any other', async () => {
    boot(cold((s) => (stored(s, 't-guide').archived = true)));
    await archivedToggle(1);
    // The control: an event for a task that is not archived opens the form, which proves the page is listening.
    await waitFor(async () => {
      await coldResume('t-mail');
      expect(screen.getByRole('form', { name: 'Continue Email and invoices' })).toBeVisible();
    });
    await coldResume('t-guide');
    expect(screen.queryByRole('form', { name: 'Continue Brand guidelines' })).toBeNull();
    expect(screen.getByRole('form', { name: 'Continue Email and invoices' })).toBeVisible();
    for (const c of ['create_task', 'start_task', 'resume_task']) expect(calls(c)).toEqual([]);
  });

  it('shows the backend\'s refusal when the task was archived while its Continue form was open, and creates nothing', async () => {
    const user = userEvent.setup();
    boot(cold(() => undefined));
    await screen.findByRole('article', { name: 'Logo concepts' });
    await waitFor(async () => {
      await coldResume('t-logo');
      expect(screen.getByRole('form', { name: 'Continue Logo concepts' })).toBeVisible();
    });
    const form = within(screen.getByRole('form', { name: 'Continue Logo concepts' }));
    await user.type(form.getByRole('textbox', { name: 'Task name' }), 'Logo concepts v2');
    await user.selectOptions(form.getByRole('combobox', { name: 'Project' }), 'p-brand');
    await user.type(form.getByRole('textbox', { name: 'Description' }), 'Second round');
    await user.click(form.getByRole('checkbox', { name: 'Revision' }));
    // Another computer archives the task, and the page hears of it, with the form still open and what was typed in it kept.
    await act(async () => {
      handle(state, 'set_task_archived', { id: 't-logo', archived: true });
      await emit('state-changed');
    });
    await archivedToggle(1);
    await user.click(form.getByRole('button', { name: 'Start' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('this task is archived; unarchive it first');
    expect(state.tasks.some((t) => t.continuedFrom === 't-logo')).toBe(false);
    for (const c of ['start_task', 'resume_task']) expect(calls(c)).toEqual([]);
  });

  it('Resume is off on an archived paused task, so no form opens from the card either', async () => {
    const user = userEvent.setup();
    boot(cold((s) => (stored(s, 't-guide').archived = true)));
    await user.click(await archivedToggle(1));
    const guide = await card('Brand guidelines');
    expect(guide.getByRole('button', { name: 'Resume' })).toBeDisabled();
    expect(guide.getByRole('button', { name: 'Resume' })).toHaveAttribute('title', ARCHIVED_WHY);
    expect(screen.queryByRole('form', { name: /^Continue/ })).toBeNull();
  });

  it('an archived paused task does not explain a Resume it cannot do, and a paused task that is not archived still does', async () => {
    const user = userEvent.setup();
    boot(cold((s) => (stored(s, 't-guide').archived = true)));
    const note = /After a restart, Resume asks for every field again/;
    // A paused task that is not archived: Resume is on, and says what it does after a restart.
    const mail = await card('Email and invoices');
    expect(mail.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(mail.getByText(note)).toBeVisible();
    // The archived one: Resume is off, so there is nothing to explain.
    await user.click(await archivedToggle(1));
    const guide = await card('Brand guidelines');
    expect(guide.getByRole('button', { name: 'Resume' })).toBeDisabled();
    expect(guide.queryByText(note)).toBeNull();
    // Unarchived again, it explains Resume once more.
    await user.click(guide.getByRole('button', { name: 'Unarchive Brand guidelines' }));
    expect((await card('Brand guidelines')).getByText(note)).toBeVisible();
  });
});
