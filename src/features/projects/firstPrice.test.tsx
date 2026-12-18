// The first price of a project covers all its time, also time already worked that is entered later and starts before the
// project was made. Before 1.6.0 a new project's price applied from the instant it was saved, so 1.5 hours of time already
// worked at 28 $/h, entered nine minutes later, showed 1:30 of billable time but earned only $4.40 (the last 566 seconds).
import { clearMocks } from '@tauri-apps/api/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { boot, polyfillDom } from '../../components/testKit';
import { RateBook, taskDays, totalCents } from '../../lib/billing';
import { parseIso, toIso } from '../../lib/tz';
import { emptyState, handle, type MockState } from '../../mocks/ipcMock';
import { FROM_THE_START } from './projectLogic';

beforeEach(polyfillDom);
afterEach(() => clearMocks());

const NOW = '2026-03-12T15:20:00Z';

/** A task on the project with "I already worked on this": `secs` of time ending at the mock's now, saved as finished. */
function timeAlreadyWorked(s: MockState, projectId: string, secs: number): void {
  const t = handle(s, 'create_task', { input: { name: 'Earlier work', projectId, description: null, tags: [] } }) as { id: string };
  handle(s, 'add_draft_time', { input: { taskId: t.id, start: toIso(s.now - secs), end: toIso(s.now), reason: 'Worked before the task was added', subtaskId: null, allowOverlap: false }, then: 'finish' });
}

/** What the project's time earns, per currency, as every billing figure works it out (`taskDays`, then `totalCents`). */
function earned(s: MockState, projectId: string): { billableSecs: number; cents: Partial<Record<'EUR' | 'USD', number>> } {
  const ids = new Set(s.tasks.filter((t) => t.projectId === projectId).map((t) => t.id));
  const spans = s.segments.filter((g) => ids.has(g.taskId)).map((g) => ({ taskId: g.taskId, projectId, start: parseIso(g.start), end: parseIso(g.end ?? toIso(s.now)), kind: g.kind ?? 'work' }));
  const rows = taskDays(spans, 'UTC', new RateBook(s.projects, s.rates), s.rounding);
  return { billableSecs: rows.reduce((n, r) => n + r.billableSecs, 0), cents: totalCents(rows) };
}

const projectNamed = (s: MockState, name: string) => s.projects.find((p) => p.name === name);

describe('the first price of a project covers time already worked before the project was made', () => {
  it('New project at 28 $/h, then 1.5 h of time already worked entered nine minutes later: $42.00, not $4.40', async () => {
    const user = userEvent.setup();
    const s = emptyState(NOW);
    boot(s);
    await user.click(await screen.findByRole('tab', { name: 'Projects' }));
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const form = screen.getByRole('form', { name: 'New project' });
    await user.type(within(form).getByRole('textbox', { name: 'Project name' }), 'Client');
    await user.type(within(form).getByRole('textbox', { name: 'Price' }), '28');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Currency' }), 'USD');
    await user.click(within(form).getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(s.rates).toHaveLength(1));
    const p = projectNamed(s, 'Client');
    if (!p) throw new Error('the project was not made');
    s.now += 566;
    timeAlreadyWorked(s, p.id, 5400);
    expect(earned(s, p.id)).toEqual({ billableSecs: 5400, cents: { USD: 4200 } });
    // The rate history says where the price starts in words, not as a day of 2000 (or 1999 west of UTC).
    await user.click(await screen.findByRole('button', { name: 'Edit Client' }));
    const edit = await screen.findByRole('form', { name: 'Edit project Client' });
    expect(within(edit).getByText('from the start')).toBeInTheDocument();
  });

  it('a new project offers "Applies to all its time"; an existing one still offers "Applies from now"', async () => {
    const user = userEvent.setup();
    boot(emptyState(NOW));
    await user.click(await screen.findByRole('tab', { name: 'Projects' }));
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const form = screen.getByRole('form', { name: 'New project' });
    await user.type(within(form).getByRole('textbox', { name: 'Price' }), '28');
    expect(within(form).getByRole('radio', { name: 'Applies to all its time' })).toBeChecked();
    expect(within(form).queryByRole('radio', { name: 'Applies from now' })).toBeNull();
  });

  it('starts where the core starts: Ts::EARLIEST, the lowest date a price may take', () => {
    expect(parseIso(FROM_THE_START)).toBe(946_684_800);
  });

  it('the first project of the setup wizard, with its price: time already worked earns that price', async () => {
    const user = userEvent.setup();
    const s = emptyState(NOW);
    s.setupDone = false;
    s.syncPromptDone = false;
    s.clientZonePromptDone = false;
    s.settings = {};
    boot(s);
    await screen.findByTestId('setup-wizard');
    while (screen.getByTestId('setup-wizard').getAttribute('data-step') !== 'project') await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.type(screen.getByRole('textbox', { name: 'Project name' }), 'Brand refresh');
    await user.type(screen.getByRole('textbox', { name: 'Price per hour' }), '60');
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(s.rates).toHaveLength(1));
    const p = projectNamed(s, 'Brand refresh');
    if (!p) throw new Error('the project was not made');
    timeAlreadyWorked(s, p.id, 3600);
    expect(earned(s, p.id).cents).toEqual({ EUR: 6000 });
  });

  it('the default price given to a project with no price covers time worked before the project was made, too', async () => {
    const user = userEvent.setup();
    const s = emptyState(NOW);
    s.settings.defaultRate = { rateCents: 2800, currency: 'USD' };
    const p = handle(s, 'create_project', { input: { name: 'Client', color: '#2563eb', billable: true, budgetHours: null, clientZone: null, billingType: 'hourly' } }) as { id: string };
    s.now += 566;
    timeAlreadyWorked(s, p.id, 5400);
    expect(earned(s, p.id).cents).toEqual({});
    boot(s);
    await user.click(await screen.findByRole('tab', { name: 'Settings' }));
    const section = within(await screen.findByTestId('default-rate'));
    expect(section.queryByRole('checkbox')).toBeNull();
    await user.click(section.getByRole('button', { name: 'Give it the default price' }));
    await waitFor(() => expect(s.rates).toHaveLength(1));
    expect(earned(s, p.id)).toEqual({ billableSecs: 5400, cents: { USD: 4200 } });
  });
});

describe('an existing project whose first price starts after time already logged (made before 1.6.0)', () => {
  it('prices the 1.5 h logged before its first price at that price: 4200 cents at 2800 c/h, not 440', () => {
    const s = emptyState(NOW);
    const p = handle(s, 'create_project', { input: { name: 'Client', color: '#2563eb', billable: true, budgetHours: null, clientZone: null, billingType: 'hourly' } }) as { id: string };
    // The price as 1.6.0 saved it before this fix: from the moment it was set, 566 s before the time already worked ends.
    s.rates.push({ id: 'old', projectId: p.id, effectiveFrom: toIso(s.now), rateCents: 2800, currency: 'USD', deleted: false, stamp: { at: NOW, by: 'x' } });
    s.now += 566;
    timeAlreadyWorked(s, p.id, 5400);
    expect(earned(s, p.id)).toEqual({ billableSecs: 5400, cents: { USD: 4200 } });
    // A later price starts where it says, after the logged time, so it changes nothing here.
    s.rates.push({ id: 'later', projectId: p.id, effectiveFrom: toIso(s.now + 60), rateCents: 5600, currency: 'USD', deleted: false, stamp: { at: NOW, by: 'x' } });
    expect(earned(s, p.id).cents).toEqual({ USD: 4200 });
    // A removed first price is not used: the later one becomes the first and covers the time before it.
    const first = s.rates.find((r) => r.id === 'old');
    if (first) first.deleted = true;
    expect(earned(s, p.id).cents).toEqual({ USD: 8400 });
  });

  it('"Applies from now" on a project that never had a price says it applies to all its time, and it does', async () => {
    const user = userEvent.setup();
    const s = emptyState(NOW);
    const p = handle(s, 'create_project', { input: { name: 'Client', color: '#2563eb', billable: true, budgetHours: null, clientZone: null, billingType: 'hourly' } }) as { id: string };
    timeAlreadyWorked(s, p.id, 5400);
    boot(s);
    await user.click(await screen.findByRole('tab', { name: 'Projects' }));
    await user.click(await screen.findByRole('button', { name: 'Edit Client' }));
    const form = await screen.findByRole('form', { name: 'Edit project Client' });
    await user.type(within(form).getByRole('textbox', { name: 'Price' }), '28');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Currency' }), 'USD');
    expect(within(form).getByRole('radio', { name: 'Applies to all its time' })).toBeChecked();
    await user.click(within(form).getByRole('button', { name: 'Save project' }));
    await waitFor(() => expect(s.rates).toHaveLength(1));
    expect(s.rates[0]?.effectiveFrom).toBe(NOW);
    expect(earned(s, p.id)).toEqual({ billableSecs: 5400, cents: { USD: 4200 } });
  });
});
