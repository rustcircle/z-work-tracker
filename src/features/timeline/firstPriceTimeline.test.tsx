// The Timeline shows what a project's time earns: 1.5 hours at 28 $/h is $42.00, in the day's total, in the project's row
// of that day, and in the Today and This week lines. Once a project's first price applied only from the instant it was
// saved, so time already worked (1.5.0), which starts before that instant, was priced only from there on: a project made
// at 15:20:34 and given 14:00 to 15:30 ten minutes later showed 1h 30m of billable time but only $4.40, the last 566
// seconds. The earliest price of a project now prices all the time before it as well (`RateBook.at` and `split`).
// Each figure below is worked out by hand: rate cents x billable seconds / 3600.
import { clearMocks } from '@tauri-apps/api/mocks';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot, polyfillDom } from '../../components/testKit';
import { RateBook, moneyTotals, type Numerators } from '../../lib/billing';
import type { Seg } from '../../lib/split';
import { parseIso, toIso } from '../../lib/tz';
import type { RateVersion, RoundMethod, RoundingVersion } from '../../lib/types';
import { emptyState, handle, type MockState } from '../../mocks/ipcMock';
import { buildClosed, buildOverlay, entriesOf, pieceNumerators, totalsOf } from './model';

const stamp = { at: '2026-01-01T00:00:00Z', by: 'x' };
const DAY = 'Thu 12 Mar 2026';
const DAY_ISO = '2026-03-12';

/** Every dollar or euro figure in the text, in the order shown. */
const moneyIn = (el: HTMLElement): string[] => (el.textContent ?? '').match(/[$€][\d,]+\.\d{2}/g) ?? [];
/** The figure a block shows, and that it shows nothing else: no second, different amount hides in it. */
function onlyAmount(el: HTMLElement): string {
  const found = [...new Set(moneyIn(el))];
  expect(found, `amounts in "${el.textContent}"`).toHaveLength(1);
  return found[0] as string;
}

const dayCard = (): HTMLElement => screen.getByRole('article', { name: DAY });
const projectRow = (name: string): HTMLElement => {
  const row = within(within(dayCard()).getByRole('list', { name: 'Totals per project' })).getAllByRole('listitem').find((li) => li.textContent?.includes(name));
  if (!row) throw new Error(`no row for ${name} in the day's project totals`);
  return row;
};

/**
 * What the Timeline says about 12 March must be `amount` everywhere it names one: the day's total (with `duration` of
 * billable time), the project's row, and the Today and This week lines. Each block must show no other figure.
 */
function expectTimeline(amount: string, duration: string, project = 'Client'): void {
  const total = within(dayCard()).getByTestId('day-billable');
  expect(total.textContent?.startsWith(duration), `the day's total reads "${total.textContent}"`).toBe(true);
  expect({
    dayTotal: onlyAmount(total),
    projectRow: onlyAmount(projectRow(project)),
    today: onlyAmount(screen.getByTestId('summary-today')),
    thisWeek: onlyAmount(screen.getByTestId('summary-this')),
  }).toEqual({ dayTotal: amount, projectRow: amount, today: amount, thisWeek: amount });
  expect(projectRow(project).textContent).toContain(duration);
}

/** A hand-built world: one billable project and a task with time already worked, saved as finished. */
interface World {
  /** When the app starts, and so when the mock's clock stands. */
  now: string;
  /** The project's prices, as [effective from, cents an hour]. */
  prices: [string, number][];
  /** The time already worked, ending no later than `now`. */
  logged?: { start: string; end: string };
  rounding?: { incrementMinutes: number; method: RoundMethod };
}

function world(w: World): { s: MockState; projectId: string } {
  const s = emptyState(w.now);
  s.warm = true;
  const p = handle(s, 'create_project', { input: { name: 'Client', color: '#2563eb', billable: true, budgetHours: null, clientZone: null, billingType: 'hourly' } }) as { id: string };
  w.prices.forEach(([from, cents], i) => s.rates.push({ id: `price-${i}`, projectId: p.id, effectiveFrom: from, rateCents: cents, currency: 'USD', deleted: false, stamp }));
  if (w.rounding) s.rounding.push({ id: 'rd', projectId: null, effectiveFrom: '2026-01-01', incrementMinutes: w.rounding.incrementMinutes, method: w.rounding.method, deleted: false, stamp });
  if (w.logged) {
    const t = handle(s, 'create_task', { input: { name: 'Earlier work', projectId: p.id, description: null, tags: [] } }) as { id: string };
    handle(s, 'add_draft_time', { input: { taskId: t.id, start: w.logged.start, end: w.logged.end, reason: 'Worked before the task was added', subtaskId: null, allowOverlap: false }, then: 'finish' });
  }
  return { s, projectId: p.id };
}

beforeEach(polyfillDom);
afterEach(() => {
  cleanup();
  clearMocks();
});

// ---------------------------------------------------------------------------------------------------------------------
// The way the user did it: make the project with its price, add the time already worked, open the Timeline.
// ---------------------------------------------------------------------------------------------------------------------

/** Projects tab, New project: a name, a price in dollars and, if asked, a rounding override. Waits until it is saved. */
async function makeProject(user: ReturnType<typeof userEvent.setup>, s: MockState, price: string, rounding?: { increment: string; method: string }): Promise<void> {
  await user.click(await screen.findByRole('tab', { name: 'Projects' }));
  await user.click(screen.getByRole('button', { name: 'New project' }));
  const form = screen.getByRole('form', { name: 'New project' });
  await user.type(within(form).getByRole('textbox', { name: 'Project name' }), 'Client');
  await user.type(within(form).getByRole('textbox', { name: 'Price' }), price);
  await user.selectOptions(within(form).getByRole('combobox', { name: 'Currency' }), 'USD');
  if (rounding) {
    await user.click(within(form).getByRole('checkbox', { name: 'Override the global rounding for this project' }));
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Increment' }), rounding.increment);
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Method' }), rounding.method);
  }
  await user.click(within(form).getByRole('button', { name: 'Create project' }));
  await waitFor(() => expect(s.rates).toHaveLength(1));
  if (rounding) await waitFor(() => expect(s.rounding).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole('form', { name: 'New project' })).toBeNull());
}

/** Timeline tab, New task on that project with "I already worked on this" from `start` to `end` on 12 March, saved as finished. */
async function workedBefore(user: ReturnType<typeof userEvent.setup>, s: MockState, start: string, end: string): Promise<void> {
  await user.click(screen.getByRole('tab', { name: 'Timeline' }));
  await user.click(await screen.findByRole('button', { name: 'New task' }));
  const form = screen.getByRole('form', { name: 'New task' });
  await user.type(within(form).getByRole('textbox', { name: 'Task name' }), 'Client call');
  await user.selectOptions(within(form).getByRole('combobox', { name: 'Project' }), 'Client');
  await user.click(within(form).getByRole('checkbox', { name: 'I already worked on this' }));
  fireEvent.change(within(form).getByLabelText('Start date'), { target: { value: DAY_ISO } });
  fireEvent.change(within(form).getByLabelText('Start time'), { target: { value: start } });
  fireEvent.change(within(form).getByLabelText('End date'), { target: { value: DAY_ISO } });
  fireEvent.change(within(form).getByLabelText('End time'), { target: { value: end } });
  await user.click(within(form).getByRole('button', { name: 'Save as finished' }));
  await waitFor(() => expect(s.tasks.find((t) => t.name === 'Client call')?.state).toBe('stopped'));
  await screen.findByRole('article', { name: DAY });
}

describe('Timeline: a project made in the app at 28 $/h, then time already worked', () => {
  it('1.5 hours entered ten minutes after the project was made show $42.00 in the day, the project row, Today and This week, not $4.40', async () => {
    const user = userEvent.setup();
    const s = emptyState('2026-03-12T15:20:34Z');
    s.warm = true;
    boot(s);
    await makeProject(user, s, '28');
    // Ten minutes later, less 34 seconds: the last 566 seconds of the span are all that a price from "now" would cover.
    s.now += 566;
    await workedBefore(user, s, '14:00', '15:30');

    // The inputs are what the story says: one 1.5 hour stretch, which began before the project was made.
    expect(s.segments.map((g) => [g.start, g.end])).toEqual([['2026-03-12T14:00:00Z', '2026-03-12T15:30:00Z']]);
    expect(s.projects[0]?.createdAt).toBe('2026-03-12T15:20:34Z');
    expect(s.rates).toHaveLength(1);

    expectTimeline('$42.00', '1h 30m');
    // 4.40 is 566 s at 28 $/h: the figure the user saw.
    expect(document.body.textContent).not.toContain('$4.40');
  }, 20_000);

  it('rounding on (15 min, nearest) with 1h 32m worked shows 1h 30m billable and $42.00; the exact time stays 1h 32m', async () => {
    const user = userEvent.setup();
    const s = emptyState('2026-03-12T15:20:34Z');
    s.warm = true;
    boot(s);
    await makeProject(user, s, '28', { increment: '15', method: 'nearest' });
    expect(s.rounding[0]).toMatchObject({ projectId: s.projects[0]?.id, incrementMinutes: 15, method: 'nearest' });
    s.now += 566;
    await workedBefore(user, s, '13:58', '15:30');

    expectTimeline('$42.00', '1h 30m');
    // 92 minutes counted, 90 billed: rounding is on and the Timeline says both.
    expect(within(dayCard()).getByTestId('day-exact')).toHaveTextContent('1h 32m');
  }, 20_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// Projects that already exist, with a first price that starts after the time logged (made by 1.5.0 or 1.6.0).
// ---------------------------------------------------------------------------------------------------------------------

async function openTimeline(s: MockState): Promise<void> {
  boot(s);
  await screen.findByRole('region', { name: 'Timeline' });
  await screen.findByRole('article', { name: DAY });
}

const LOGGED = { start: '2026-03-12T14:00:00Z', end: '2026-03-12T15:30:00Z' };
const AT_28 = 2800;

describe('Timeline: an existing project whose first price starts after the time logged', () => {
  it('a price from 15:20:34, in the middle of the 1.5 h (as 1.6.0 saved it): $42.00, not $4.40', async () => {
    const { s } = world({ now: '2026-03-12T15:30:00Z', prices: [['2026-03-12T15:20:34Z', AT_28]], logged: LOGGED });
    await openTimeline(s);
    expectTimeline('$42.00', '1h 30m');
  });

  it('selecting the task\'s row: the selection bar adds up the same, Total Billable 1h 30m with $42.00', async () => {
    const user = userEvent.setup();
    const { s } = world({ now: '2026-03-12T15:30:00Z', prices: [['2026-03-12T15:20:34Z', AT_28]], logged: LOGGED });
    await openTimeline(s);
    await user.click(within(dayCard()).getAllByTestId('entry')[0] as HTMLElement);
    expect(within(screen.getByTestId('selection-bar')).getByTestId('selection-total').textContent).toBe('Total Billable 1h 30m · $42.00');
  });

  it('a price from a time after all of the 1.5 h: the whole stretch is priced by it, $42.00', async () => {
    const { s } = world({ now: '2026-03-12T15:30:00Z', prices: [['2026-03-12T18:00:00Z', AT_28]], logged: LOGGED });
    await openTimeline(s);
    expectTimeline('$42.00', '1h 30m');
  });

  it('a price in force the whole time: $42.00 as always', async () => {
    const { s } = world({ now: '2026-03-12T15:30:00Z', prices: [['2026-01-01T00:00:00Z', AT_28]], logged: LOGGED });
    await openTimeline(s);
    expectTimeline('$42.00', '1h 30m');
  });

  it('a second price still starts where it says: 14:00 to 15:15 at 28 $/h, 15:15 to 15:30 at 56 $/h is $49.00', async () => {
    // 75 min x 2800 c/h = 3500 c; 15 min x 5600 c/h = 1400 c. The first price (from 15:00) also covers 14:00 to 15:00.
    const { s } = world({ now: '2026-03-12T15:30:00Z', prices: [['2026-03-12T15:00:00Z', AT_28], ['2026-03-12T15:15:00Z', 5600]], logged: LOGGED });
    await openTimeline(s);
    expectTimeline('$49.00', '1h 30m');
  });

  it('a later price that starts after the logged time changes nothing: still $42.00', async () => {
    const { s } = world({ now: '2026-03-12T15:30:00Z', prices: [['2026-03-12T15:20:34Z', AT_28], ['2026-03-12T16:00:00Z', 5600]], logged: LOGGED });
    await openTimeline(s);
    expectTimeline('$42.00', '1h 30m');
  });

  it('a project with no price shows no amount at all, not $0.00', async () => {
    const { s } = world({ now: '2026-03-12T15:30:00Z', prices: [], logged: LOGGED });
    await openTimeline(s);
    expect(moneyIn(dayCard())).toEqual([]);
    expect(within(dayCard()).getByTestId('day-billable')).toHaveTextContent('1h 30m');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The running task: its money is worked out again by the overlay as the clock moves (`buildOverlay`).
// ---------------------------------------------------------------------------------------------------------------------

describe('Timeline: a task that is running', () => {
  const hideWindow = () =>
    act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
  const showWindow = () =>
    act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-03-12T14:00:00Z') }));
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  /** Opens the app at 14:00:00, lets the clock run to `later` while the window is hidden, and shows it again. */
  async function runUntil(s: MockState, ms: number): Promise<void> {
    boot(s);
    await advance(100);
    await hideWindow();
    await advance(ms);
    await showWindow();
  }

  it('started at 14:00 and priced from 14:09:26, 1.5 h later it shows $42.00 in the day, the project row, Today and This week', async () => {
    const { s, projectId } = world({ now: '2026-03-12T14:00:00Z', prices: [['2026-03-12T14:09:26Z', AT_28]] });
    const t = handle(s, 'create_task', { input: { name: 'Client call', projectId, description: null, tags: [] } }) as { id: string };
    handle(s, 'start_task', { id: t.id });
    await runUntil(s, 90 * 60_000);

    expectTimeline('$42.00', '1h 30m');
    expect(within(screen.getByRole('article', { name: 'Client call' })).getByTestId('billable-now')).toHaveTextContent('$42.00');
  });

  it('1 hour already worked, then Start with a price from the moment of Start: 30 minutes later the 1.5 h show $42.00', async () => {
    const { s, projectId } = world({ now: '2026-03-12T14:00:00Z', prices: [['2026-03-12T14:00:00Z', AT_28]] });
    const t = handle(s, 'create_task', { input: { name: 'Client call', projectId, description: null, tags: [] } }) as { id: string };
    handle(s, 'add_draft_time', { input: { taskId: t.id, start: '2026-03-12T13:00:00Z', end: '2026-03-12T14:00:00Z', reason: 'Worked before the task was added', subtaskId: null, allowOverlap: false }, then: 'start' });
    expect(s.segments.map((g) => g.end)).toEqual(['2026-03-12T14:00:00Z', null]);
    await runUntil(s, 30 * 60_000);

    expectTimeline('$42.00', '1h 30m');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The same figures from the model alone: the closed day, the overlay of the running stretch, one entry's own numerator.
// ---------------------------------------------------------------------------------------------------------------------

const rate = (id: string, from: string, cents: number): RateVersion => ({ id, projectId: 'p', effectiveFrom: from, rateCents: cents, currency: 'USD', deleted: false, stamp });
const bookOf = (...rates: RateVersion[]) => new RateBook([{ id: 'p', billable: true }], rates);
const rounding = (minutes: number, method: RoundMethod): RoundingVersion[] => [{ id: 'rd', projectId: null, effectiveFrom: '2026-01-01', incrementMinutes: minutes, method, deleted: false, stamp }];
const seg = (id: string, start: string, end: string | null): Seg => ({ id, taskId: 't', projectId: 'p', deviceId: 'd', start: parseIso(start), end: end ? parseIso(end) : parseIso(start), live: end === null, remoteOpen: false });
const dollars = (n: Numerators): string => moneyTotals(n);

describe('Timeline model: the amounts behind the cards', () => {
  const priceFromMidSpan = bookOf(rate('r1', '2026-03-12T15:20:34Z', AT_28));

  it('a closed 1.5 h stretch before and into the first price: the day is $42.00 and its entry earns 2800 x 5400 over 3600', () => {
    const closed = buildClosed([seg('s1', '2026-03-12T14:00:00Z', '2026-03-12T15:30:00Z')], 'UTC', priceFromMidSpan, rounding(15, 'up'));
    const rows = closed.rows.get(DAY_ISO) ?? [];
    expect(totalsOf(rows).billableSecs).toBe(5400);
    expect(dollars(totalsOf(rows).billable)).toBe('$42.00');
    const entries = entriesOf(closed.pieces.get(DAY_ISO) ?? [], priceFromMidSpan);
    expect(entries.map((e) => e.numerators)).toEqual([{ USD: 2800 * 5400 }]);
    expect(pieceNumerators(priceFromMidSpan, 'p', parseIso('2026-03-12T14:00:00Z'), parseIso('2026-03-12T15:30:00Z'))).toEqual({ USD: 15_120_000 });
  });

  it('the overlay of a running stretch priced from 14:09:26 earns from 14:00: $7.00 at 14:05, $21.00 at 14:45, $28.00 at 14:46, $42.00 at 15:30', () => {
    const book = bookOf(rate('r1', '2026-03-12T14:09:26Z', AT_28));
    const closed = buildClosed([seg('s1', '2026-03-12T14:00:00Z', null)], 'UTC', book, rounding(15, 'up'));
    const at = (iso: string): string => dollars(totalsOf(buildOverlay(closed, parseIso(iso), book, rounding(15, 'up')).rows.get(DAY_ISO) ?? []).billable);
    // Billable time steps up by 15 minutes: 5 min counted is 15 min billed (900 s x 2800 / 3600 = 700 c), and so on.
    expect(at('2026-03-12T14:05:00Z')).toBe('$7.00');
    expect(at('2026-03-12T14:45:00Z')).toBe('$21.00');
    expect(at('2026-03-12T14:46:00Z')).toBe('$28.00');
    expect(at('2026-03-12T15:30:00Z')).toBe('$42.00');
  });

  it('a stretch already closed plus the running one, 1 h and 30 min, priced from the start of the run: $42.00', () => {
    const book = bookOf(rate('r1', '2026-03-12T14:00:00Z', AT_28));
    const closed = buildClosed([seg('s1', '2026-03-12T13:00:00Z', '2026-03-12T14:00:00Z'), seg('s2', '2026-03-12T14:00:00Z', null)], 'UTC', book, rounding(15, 'up'));
    const rows = buildOverlay(closed, parseIso('2026-03-12T14:30:00Z'), book, rounding(15, 'up')).rows.get(DAY_ISO) ?? [];
    expect(totalsOf(rows).billableSecs).toBe(5400);
    expect(dollars(totalsOf(rows).billable)).toBe('$42.00');
  });

  // The rounding rule moves billable time, not the price: a project whose price starts after the span earns the same as
  // one priced all along. Each row is [worked, increment minutes, method, billed, the day's amount].
  it.each<[string, string, number, RoundMethod, string, string]>([
    ['1h 30m', '14:00-15:30', 0, 'up', '1h 30m', '$42.00'],
    ['1h 30m', '14:00-15:30', 15, 'up', '1h 30m', '$42.00'],
    ['1h 28m', '14:02-15:30', 15, 'up', '1h 30m', '$42.00'],
    ['1h 28m', '14:02-15:30', 15, 'nearest', '1h 30m', '$42.00'],
    ['1h 32m', '13:58-15:30', 15, 'nearest', '1h 30m', '$42.00'],
    ['1h 35m', '13:55-15:30', 15, 'down', '1h 30m', '$42.00'],
    ['1h 30m', '14:00-15:30', 30, 'nearest', '1h 30m', '$42.00'],
    ['1h 30m', '14:00-15:30', 10, 'down', '1h 30m', '$42.00'],
  ])('worked %s (%s), rounding %i min %s: billed %s, %s, also when the price starts late', (_worked, span, minutes, method, billed, amount) => {
    const [from, to] = span.split('-') as [string, string];
    const spanStart = `${DAY_ISO}T${from}:00Z`;
    const spanEnd = `${DAY_ISO}T${to}:00Z`;
    const rule = rounding(minutes, method);
    // The buggy shape: the price starts 566 s before the end of the span. The control: it starts before all of it.
    for (const firstPriceFrom of [toIso(parseIso(spanEnd) - 566), '2026-01-01T00:00:00Z']) {
      const book = bookOf(rate('r1', firstPriceFrom, AT_28));
      const rows = buildClosed([seg('s1', spanStart, spanEnd)], 'UTC', book, rule).rows.get(DAY_ISO) ?? [];
      const totals = totalsOf(rows);
      expect(`${Math.floor(totals.billableSecs / 3600)}h ${String(Math.floor((totals.billableSecs % 3600) / 60)).padStart(2, '0')}m`, `price from ${firstPriceFrom}`).toBe(billed);
      expect(dollars(totals.billable), `price from ${firstPriceFrom}`).toBe(amount);
    }
  });
});
