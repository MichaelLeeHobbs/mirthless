// Run Now deletes messages, so it asks first and says what it did (#417).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';

interface RunState {
  readonly data?: Record<string, unknown>;
  readonly isSuccess: boolean;
  readonly isError: boolean;
  readonly isPending: boolean;
  readonly error: Error | null;
}

const runNow = vi.hoisted(() => ({ mutate: vi.fn(), state: {} as unknown }));
const schedule = vi.hoisted(() => ({ lastRunResult: null as unknown }));

vi.mock('../../../hooks/use-pruner.js', () => ({
  usePrunerStatus: () => ({ data: { enabled: false, cronExpression: '0 3 * * *', revisions: { enabled: 1, cronExpression: 1 }, lastRunAt: null, lastRunResult: schedule.lastRunResult }, isLoading: false }),
  useUpdatePrunerSchedule: () => ({ mutate: vi.fn(), isPending: false, isError: false, isSuccess: false, error: null }),
  useRunPrunerNow: () => ({ mutate: runNow.mutate, ...(runNow.state as RunState) }),
}));

vi.mock('../../../hooks/use-permissions.js', () => ({ usePermissions: () => ({ has: () => true }) }));

const { PrunerSection } = await import('../PrunerSection.js');

const IDLE: RunState = { isSuccess: false, isError: false, isPending: false, error: null };
const PRUNED = { channelsPruned: 1, totalDeleted: 20, failedChannelIds: [] };

const LAST = {
  channelsPruned: 2, totalDeleted: 9, failed: false, failedChannelIds: [], completedAt: '2026-11-25T03:00:00Z',
};

function show(state: RunState = IDLE): void {
  runNow.state = state;
  render(<ThemeProvider theme={lightTheme}><PrunerSection /></ThemeProvider>);
}

beforeEach(() => {
  runNow.mutate.mockReset();
  schedule.lastRunResult = null;
});

afterEach(() => { cleanup(); });

describe('Run Now', () => {
  it('says what it deletes and that it cannot be undone, and runs only once that is confirmed', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Run Now' }));

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/old messages.*cannot be undone/i);
    expect(dialog.textContent).not.toMatch(/collection/i);
    expect(runNow.mutate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Run pruner' }));
    expect(runNow.mutate).toHaveBeenCalledTimes(1);
  });

  it('does nothing when it is cancelled', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Run Now' }));
    await screen.findByRole('dialog');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(runNow.mutate).not.toHaveBeenCalled();
  });

  it('says how many messages it deleted', () => {
    show({ ...IDLE, isSuccess: true, data: PRUNED });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('1 channels pruned, 20 messages deleted');
    expect(alert.className).toContain('Info');
  });

  it('is an error when it failed for channels', () => {
    show({ ...IDLE, isSuccess: true, data: { ...PRUNED, failedChannelIds: ['c1'] } });

    const alert = screen.getByRole('alert');
    expect(alert.className).toContain('Error');
    expect(alert.textContent).toContain('20 messages deleted. Pruning failed for 1 channels; see the server log.');
  });
});

describe('the last scheduled run', () => {
  it('shows its counts', () => {
    schedule.lastRunResult = LAST;
    show();

    expect(screen.getByText('2 channels pruned, 9 messages deleted')).toBeTruthy();
  });

  it.each([
    ['a channel', { failedChannelIds: ['c1'] }, /Pruning failed for 1 channels/],
    ['everything', { failed: true, totalDeleted: 0 }, /The run failed\. See the server log\./],
  ])('says that it failed for %s', (_what, failure, text) => {
    schedule.lastRunResult = { ...LAST, ...failure };
    show();

    expect(screen.getByText(text)).toBeTruthy();
  });
});
