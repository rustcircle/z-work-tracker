// Time already worked: a task added with time before its clock ever ran, saved paused or finished, or a draft given time.
import { clearMocks } from '@tauri-apps/api/mocks';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot, polyfillDom } from '../../components/testKit';
import { DEVICE_ID, emptyState, handle, type MockState } from '../../mocks/ipcMock';

beforeEach(polyfillDom);
afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
});

const NOW = '2026-03-12T15:20:00Z';

/** A cold launch with one project and, if asked, a task that has an hour logged from 10:00 to 11:00. */
function world(withLogged = false): MockState {
  const s = emptyState(NOW);
  s.projects.push({ id: 'p1', name: 'Brand refresh', color: '#2563eb', archived: false, billable: true, budgetHours: null, clientZone: null, createdAt: '2026-01-01T00:00:00Z' });
  if (withLogged) {
    const t = handle(s, 'create_task', { input: { name: 'Earlier work', projectId: 'p1', description: null, tags: [] } }) as { id: string };
    s.segments.push({ id: 'seg-x', taskId: t.id, deviceId: DEVICE_ID, start: '2026-03-12T10:00:00Z', end: '2026-03-12T11:00:00Z', provisionalEnd: null, manual: true, subtaskId: null, edit: null });
    const task = s.tasks.find((x) => x.id === t.id);
    if (task) task.state = 'stopped';
  }
  return s;
}

async function openForm(s: MockState) {
  const user = userEvent.setup();
  boot(s);
  await user.click(await screen.findByRole('button', { name: 'New task' }));
  const form = screen.getByRole('form', { name: 'New task' });
  await user.type(within(form).getByRole('textbox', { name: 'Task name' }), 'Client call');
  await user.selectOptions(within(form).getByRole('combobox', { name: 'Project' }), 'p1');
  return { user, form };
}

/** Ticks "I already worked on this" if needed and sets the span, on 12 March. */
async function enterSpan(user: ReturnType<typeof userEvent.setup>, scope: HTMLElement, start: string, end: string, tick = true) {
  if (tick) await user.click(within(scope).getByRole('checkbox', { name: 'I already worked on this' }));
  fireEvent.change(within(scope).getByLabelText('Start date'), { target: { value: '2026-03-12' } });
  fireEvent.change(within(scope).getByLabelText('Start time'), { target: { value: start } });
  fireEvent.change(within(scope).getByLabelText('End date'), { target: { value: '2026-03-12' } });
  fireEvent.change(within(scope).getByLabelText('End time'), { target: { value: end } });
}

const taskNamed = (s: MockState, name: string) => s.tasks.find((t) => t.name === name);
const segsOf = (s: MockState, id: string | undefined) => s.segments.filter((x) => x.taskId === id);

describe('time already worked on the new-task form', () => {
  it('is off until ticked, and then offers Save paused and Save as finished instead of Save draft', async () => {
    const s = world();
    const { user, form } = await openForm(s);
    expect(within(form).getByRole('button', { name: 'Save draft' })).toBeInTheDocument();
    expect(within(form).queryByLabelText('Start time')).toBeNull();
    await user.click(within(form).getByRole('checkbox', { name: 'I already worked on this' }));
    expect(within(form).getByLabelText('Start time')).toBeInTheDocument();
    expect(within(form).queryByRole('button', { name: 'Save draft' })).toBeNull();
    expect(within(form).getByRole('button', { name: 'Save paused' })).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Save as finished' })).toBeInTheDocument();
  });

  it('Save paused keeps the time, starts no clock and leaves the launch cold', async () => {
    const s = world();
    const { user, form } = await openForm(s);
    await enterSpan(user, form, '09:00', '10:30');
    await user.click(within(form).getByRole('button', { name: 'Save paused' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New task' })).toBeNull());
    const t = taskNamed(s, 'Client call');
    expect(t?.state).toBe('paused');
    const segs = segsOf(s, t?.id);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ start: '2026-03-12T09:00:00Z', end: '2026-03-12T10:30:00Z', manual: true });
    expect(s.segments.some((x) => x.end === null)).toBe(false);
    expect(s.warm).toBe(false);
    expect(await screen.findByRole('article', { name: 'Client call' })).toBeInTheDocument();
  });

  it('Save as finished stops the task with that time', async () => {
    const s = world();
    const { user, form } = await openForm(s);
    await enterSpan(user, form, '13:00', '14:00');
    await user.click(within(form).getByRole('button', { name: 'Save as finished' }));
    await waitFor(() => expect(taskNamed(s, 'Client call')?.state).toBe('stopped'));
    expect(segsOf(s, taskNamed(s, 'Client call')?.id)).toHaveLength(1);
  });

  it('an end before the start is caught on the form and nothing is sent', async () => {
    const s = world();
    const { user, form } = await openForm(s);
    await enterSpan(user, form, '11:00', '10:00');
    await user.click(within(form).getByRole('button', { name: 'Save paused' }));
    expect(await within(form).findByText('The end must be after the start.')).toBeInTheDocument();
    expect(s.calls.some((c) => c.cmd === 'add_draft_time' || c.cmd === 'create_task')).toBe(false);
  });

  it('an overlap is refused with Add anyway, which keeps both; Cancel instead leaves nothing behind', async () => {
    const s = world(true);
    const { user, form } = await openForm(s);
    await enterSpan(user, form, '10:30', '11:30');
    await user.click(within(form).getByRole('button', { name: 'Save paused' }));
    expect(await within(form).findByText(/overlaps/i)).toBeInTheDocument();
    // The draft the form made has no time: the step was refused as a whole.
    const draft = taskNamed(s, 'Client call');
    expect(draft?.state).toBe('draft');
    expect(segsOf(s, draft?.id)).toHaveLength(0);
    await user.click(within(form).getByRole('button', { name: 'Add anyway' }));
    await waitFor(() => expect(taskNamed(s, 'Client call')?.state).toBe('paused'));
    expect(segsOf(s, draft?.id)).toHaveLength(1);

    // Again, refused, then cancelled: the draft goes.
    await user.click(await screen.findByRole('button', { name: 'New task' }));
    const again = screen.getByRole('form', { name: 'New task' });
    await user.clear(within(again).getByRole('textbox', { name: 'Task name' }));
    await user.type(within(again).getByRole('textbox', { name: 'Task name' }), 'Second call');
    await user.selectOptions(within(again).getByRole('combobox', { name: 'Project' }), 'p1');
    await enterSpan(user, again, '10:15', '10:45');
    await user.click(within(again).getByRole('button', { name: 'Save paused' }));
    expect(await within(again).findByText(/overlaps/i)).toBeInTheDocument();
    await user.click(within(again).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(taskNamed(s, 'Second call')).toBeUndefined());
  });
});

describe('time already worked on a draft', () => {
  it('the card of a draft has Add time worked, which saves it paused with that time', async () => {
    const s = world();
    handle(s, 'create_task', { input: { name: 'Saved draft', projectId: 'p1', description: null, tags: [] } });
    const user = userEvent.setup();
    boot(s);
    const card = within(await screen.findByRole('article', { name: 'Saved draft' }));
    await user.click(card.getByRole('button', { name: 'Add time worked' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add time worked: Saved draft' });
    await enterSpan(user, dialog, '08:00', '09:00', false);
    await user.click(within(dialog).getByRole('button', { name: 'Save paused' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add time worked: Saved draft' })).toBeNull());
    const t = taskNamed(s, 'Saved draft');
    expect(t?.state).toBe('paused');
    expect(segsOf(s, t?.id)).toHaveLength(1);
  });
});

describe('the mock follows service.rs add_draft_time', () => {
  it('Start pauses what ran and opens a segment after the entered time; a cold launch still asks for every field', () => {
    const s = world(true);
    const a = handle(s, 'create_task', { input: { name: 'Draft', projectId: 'p1', description: null, tags: [] } }) as { id: string };
    const input = { taskId: a.id, start: '2026-03-12T07:00:00Z', end: '2026-03-12T08:00:00Z', reason: '', allowOverlap: false };
    expect(() => handle(s, 'add_draft_time', { input, then: 'start' })).toThrow(expect.objectContaining({ code: 'validation' }));
    expect(segsOf(s, a.id)).toHaveLength(0);
    s.warm = true;
    handle(s, 'add_draft_time', { input, then: 'start' });
    expect(s.tasks.find((t) => t.id === a.id)?.state).toBe('running');
    expect(segsOf(s, a.id)).toHaveLength(2);
    expect(() => handle(s, 'add_draft_time', { input, then: 'pause' })).toThrow(expect.objectContaining({ code: 'illegal_transition' }));
  });
});
