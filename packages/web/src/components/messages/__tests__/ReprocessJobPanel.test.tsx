import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import type { ReprocessItemView, ReprocessJobView } from '@galvanigraph/core-models';
import type { ChannelDetail } from '../../../hooks/use-channels.js';
import { darkTheme } from '../../../styles/theme.js';
import { useNotificationStore } from '../../../stores/notification.store.js';
import { ReprocessJobPanel } from '../ReprocessJobPanel.js';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../../api/client.js', () => ({ api: { get, post } }));

const JOB: ReprocessJobView = {
  id: 'j1', state: 'RUNNING', endReason: null, startedBy: 'kim', startedAt: '2026-12-23T10:00:00Z', endedAt: null, destinations: null, ratePerMinute: 60,
  total: 4, done: 1, failed: 1, ended: { error: 0, underWay: 0 }, waitsFor: null,
};
const item = (change: Partial<ReprocessItemView>): ReprocessItemView => ({ messageId: 1, metaDataId: null, state: 'WAITING', newMessageId: null, reason: null, ...change });
const onOpenMessage = vi.fn();

function show(job: ReprocessJobView | null, items: readonly ReprocessItemView[] = [], enabled = true): void {
  get.mockImplementation(async (path: string) => ({ success: true, data: path.endsWith('/latest') ? job : { items, total: items.length } }));
  const destinations = [{ metaDataId: 1, name: 'Lab' }] as unknown as ChannelDetail['destinations'];
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThemeProvider theme={darkTheme}><ReprocessJobPanel channelId="c1" enabled={enabled} destinations={destinations} onOpenMessage={onOpenMessage} /></ThemeProvider>
    </QueryClientProvider>,
  );
}

describe('ReprocessJobPanel', () => {
  beforeEach(() => { vi.clearAllMocks(); useNotificationStore.setState({ notifications: [] }); });
  afterEach(() => { cleanup(); });

  it('shows how far a job is, and cancels it', async () => {
    show(JOB);
    post.mockResolvedValue({ success: true, data: null });
    expect(await screen.findByText('Reprocessing messages')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Messages done' }).getAttribute('aria-valuenow')).toBe('50');
    const reads = get.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: 'Cancel job' }));

    await waitFor(() => { expect(get.mock.calls.length).toBeGreaterThan(reads); });
    expect(post).toHaveBeenCalledExactlyOnceWith('/channels/c1/reprocess-jobs/j1/cancel', {});
  });

  it.each([
    [{ code: 'CONFLICT', message: 'The job has ended already.' }, 'The job was not cancelled: The job has ended already.'],
    [{ code: 'NETWORK_ERROR', message: 'offline' }, 'It is not known whether the job was cancelled. Look at it again.'],
  ])('says that a cancel failed: %j', async (error, said) => {
    show(JOB);
    post.mockResolvedValue({ success: false, error });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel job' }));
    await waitFor(() => { expect(useNotificationStore.getState().notifications).toEqual([expect.objectContaining({ severity: 'error', message: said })]); });
  });

  it('keeps showing the last job, with nothing to cancel', async () => {
    show({ ...JOB, state: 'ENDED', endReason: 'NOT_ALLOWED', startedBy: null });
    expect(await screen.findByText(/ended early: the person who started it may not reprocess here any more/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel job' })).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('lists the messages with what became of each, and opens one', async () => {
    show(JOB, [item({ messageId: 5, state: 'DONE', newMessageId: 9 }), item({ messageId: 6, state: 'FAILED', reason: 'Raw content not found' }), item({ messageId: 7 })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Show messages' }));

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('#5');
    expect(within(dialog).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent))).toEqual([
      ['#5', 'Reprocessed', '#9'], ['#6', 'Not reprocessed', 'Raw content not found'], ['#7', 'To do', ''],
    ]);
    fireEvent.click(within(dialog).getByRole('button', { name: '#9' }));
    expect(onOpenMessage).toHaveBeenCalledExactlyOnceWith(9);
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('names the destination of each send, also of one the channel does not have any more', async () => {
    show({ ...JOB, destinations: [1, 2] }, [item({ messageId: 5, metaDataId: 1 }), item({ messageId: 5, metaDataId: 2 })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Show messages' }));
    expect(await screen.findByText('Lab')).toBeTruthy();
    expect(screen.getByText('Destination 2')).toBeTruthy();
  });

  it('shows only those of a state', async () => {
    show(JOB);
    fireEvent.click(await screen.findByRole('button', { name: 'Show messages' }));
    expect(await screen.findByText('No messages')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Show' }));
    fireEvent.click(screen.getByRole('option', { name: 'Not reprocessed' }));
    await waitFor(() => { expect(get).toHaveBeenCalledWith('/channels/c1/reprocess-jobs/j1/items?page=1&state=FAILED'); });
  });

  it('is not there for a channel without a job, and is not asked for by one who may not', async () => {
    show(null);
    await waitFor(() => { expect(get).toHaveBeenCalled(); });
    expect(screen.queryByRole('region', { name: 'Reprocess job' })).toBeNull();
    cleanup();
    get.mockClear();
    show(JOB, [], false);
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Reprocess job' })).toBeNull();
  });

  it('says that the job could not be loaded', async () => {
    get.mockResolvedValue({ success: false, error: { code: 'INTERNAL', message: 'The server failed.' } });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ThemeProvider theme={darkTheme}><ReprocessJobPanel channelId="c1" enabled destinations={[]} onOpenMessage={onOpenMessage} /></ThemeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Couldn't load the reprocess job")).toBeTruthy();
  });
});
