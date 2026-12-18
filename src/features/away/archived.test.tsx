// Time away on an archived task. Archiving puts a task away and takes none of its time out of the totals, so a stretch away on it that waits for an
// answer is still asked about, and the answer still counts: hiding it would leave the time unconfirmed with no way to confirm it, and the banner
// that reminds of it stuck. (The dialog has no task picker. It lists each stretch with its task's name and takes an answer per stretch.)
import { clearMocks } from '@tauri-apps/api/mocks';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boot as bootApp, polyfillDom } from '../../components/testKit';
import { demoP2State } from '../../mocks/demoSeed';
import { DEVICE_ID, type MockState } from '../../mocks/ipcMock';

beforeEach(polyfillDom);
afterEach(() => {
  cleanup();
  clearMocks();
  vi.restoreAllMocks();
});

let state: MockState;
const calls = (cmd: string) => state.calls.filter((c) => c.cmd === cmd).map((c) => c.args as Record<string, unknown>);
const dialog = () => screen.findByRole('dialog', { name: /You were away/ });

/** The demo world with a stretch away still waiting for an answer inside a stopped task's time, and that task archived. */
function archivedWithPendingGap(): MockState {
  const s = demoP2State();
  const home = s.tasks.find((t) => t.id === 't-home');
  const segment = s.segments.find((x) => x.taskId === 't-home' && x.start === '2026-03-10T09:00:00Z');
  if (!home || !segment) throw new Error('the seed has no such task or stretch');
  home.archived = true;
  s.gaps.push({ id: 'gap-archived', segmentId: segment.id, taskId: 't-home', deviceId: DEVICE_ID, start: '2026-03-10T09:30:00Z', end: '2026-03-10T09:50:00Z', kind: 'idle', decision: 'pending', decisionStamp: { at: '2026-03-10T09:50:00Z', by: DEVICE_ID } });
  return s;
}

describe('the time away dialog', () => {
  it('still lists a stretch away on an archived task next to the others, and sends the answer for it', async () => {
    const user = userEvent.setup();
    state = archivedWithPendingGap();
    bootApp(state);
    const d = await dialog();
    expect(within(d).getByRole('button', { name: /^Mark as thinking: Logo concepts/ })).toBeVisible();
    await user.click(within(d).getByRole('button', { name: /^Mark as thinking: Homepage layout/ }));
    await waitFor(() => expect(calls('decide_gap')).toEqual([{ id: 'gap-archived', decision: 'thinking' }]));
    // The stretch is answered, and the one on the running task is still waiting.
    expect(state.gaps.find((g) => g.id === 'gap-archived')?.decision).toBe('thinking');
    expect(state.gaps.find((g) => g.id === 'gap-pending')?.decision).toBe('pending');
  });
});
