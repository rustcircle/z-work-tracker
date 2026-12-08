// The default price per hour: saved as a synced setting, copied into projects as their own price, never used in its place.
import { clearMocks } from '@tauri-apps/api/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot, polyfillDom } from '../../components/testKit';
import { demoState } from '../../mocks/demoSeed';
import { handle, type MockState } from '../../mocks/ipcMock';
import { projectsWithoutPrice } from './DefaultRateSection';

beforeEach(polyfillDom);
afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
});

type User = ReturnType<typeof userEvent.setup>;

async function openSection(user: User, s: MockState) {
  boot(s);
  await user.click(await screen.findByRole('tab', { name: 'Settings' }));
  return within(await screen.findByTestId('default-rate'));
}

const liveRates = (s: MockState, projectId: string) => s.rates.filter((r) => r.projectId === projectId && !r.deleted);

describe('default price per hour', () => {
  it('is saved as the defaultRate setting, and blank takes it away', async () => {
    const user = userEvent.setup();
    const s = demoState();
    const section = await openSection(user, s);
    expect(section.getByTestId('default-rate-now')).toHaveTextContent('Default now: None.');
    await user.type(section.getByRole('textbox', { name: 'Default price per hour' }), '75.50');
    await user.selectOptions(section.getByRole('combobox', { name: 'Currency' }), 'USD');
    await user.click(section.getByRole('button', { name: 'Save default' }));
    await waitFor(() => expect(s.settings.defaultRate).toEqual({ rateCents: 7550, currency: 'USD' }));
    expect(section.getByTestId('default-rate-now')).toHaveTextContent('$75.50/h');
    await user.clear(section.getByRole('textbox', { name: 'Default price per hour' }));
    await user.click(section.getByRole('button', { name: 'Save default' }));
    await waitFor(() => expect(s.settings.defaultRate).toBeNull());
  });

  it('refuses a price the backend would refuse', async () => {
    const user = userEvent.setup();
    const section = await openSection(user, demoState());
    await user.type(section.getByRole('textbox', { name: 'Default price per hour' }), '20000');
    expect(section.getByText('The price per hour can be at most 10000.00.')).toBeInTheDocument();
    expect(section.getByRole('button', { name: 'Save default' })).toBeDisabled();
  });

  it('gives it to billable hourly projects with no price, from now, and leaves projects with a price alone', async () => {
    const user = userEvent.setup();
    const s = demoState();
    s.settings.defaultRate = { rateCents: 5000, currency: 'EUR' };
    const before = new Map(s.projects.map((p) => [p.id, liveRates(s, p.id).length]));
    const without = projectsWithoutPrice(handle(s, 'get_snapshot', {}) as Parameters<typeof projectsWithoutPrice>[0], s.now);
    expect(without.length).toBeGreaterThan(0);
    const section = await openSection(user, s);
    await user.click(section.getByRole('button', { name: /^Give (it|them) the default price$/ }));
    await waitFor(() => expect(section.getByTestId('default-rate-done')).toHaveTextContent(`Gave ${without.length}`));
    for (const p of s.projects) {
      const added = liveRates(s, p.id).length - (before.get(p.id) ?? 0);
      expect(added, p.name).toBe(without.some((w) => w.id === p.id) ? 1 : 0);
    }
    const given = liveRates(s, without[0]?.id ?? '').at(-1);
    expect(given).toMatchObject({ rateCents: 5000, currency: 'EUR' });
    expect(Date.parse(given?.effectiveFrom ?? '')).toBeGreaterThanOrEqual(s.now * 1000 - 1000);
    expect(section.queryByTestId('default-rate-apply')).toBeNull();
  });

  it('a new project starts with the default price, as its own', async () => {
    const user = userEvent.setup();
    const s = demoState();
    s.settings.defaultRate = { rateCents: 9000, currency: 'USD' };
    boot(s);
    await user.click(await screen.findByRole('tab', { name: 'Projects' }));
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const form = within(screen.getByRole('region', { name: 'New project' }));
    expect(form.getByRole('textbox', { name: 'Price' })).toHaveValue('90');
    expect(form.getByText(/Starts with the default price from Settings/)).toBeInTheDocument();
  });
});
