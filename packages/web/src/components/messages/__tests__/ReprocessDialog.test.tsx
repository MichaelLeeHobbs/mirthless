import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import type { ReprocessPreview } from '@galvanigraph/core-models';
import type { ChannelDetail } from '../../../hooks/use-channels.js';
import { darkTheme } from '../../../styles/theme.js';
import { ReprocessDialog } from '../ReprocessDialog.js';

const post = vi.hoisted(() => vi.fn());
vi.mock('../../../api/client.js', () => ({ api: { post } }));

const destination = (metaDataId: number, name: string, queueMode: string, enabled = true): ChannelDetail['destinations'][number] =>
  ({ metaDataId, name, queueMode, enabled }) as ChannelDetail['destinations'][number];
const DESTINATIONS = [destination(1, 'Lab', 'ALWAYS'), destination(2, 'Billing', 'NEVER'), destination(3, 'Archive', 'ALWAYS', false)];
const CONFIRMED = { throughId: 9, list: 'l', deployment: 'd' };
const preview = (change: Partial<ReprocessPreview> = {}): { readonly success: true; readonly data: ReprocessPreview } => ({
  success: true,
  data: { items: 3, messages: 3, receivedFrom: '2026-12-23T10:00:00Z', receivedTo: '2026-12-23T11:00:00Z', destinations: [{ metaDataId: 1, name: 'Lab', delivered: 0 }], leftOut: {}, confirmed: CONFIRMED, ...change },
});

const onStarted = vi.fn();
const onClose = vi.fn();
const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole('button', { name });
const look = (): void => { fireEvent.click(button('Show what it would do')); };

describe('ReprocessDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider theme={darkTheme}>
          <ReprocessDialog channelId="c1" selection={{ filter: { status: ['ERROR'] } }} selected="3 messages now." destinations={DESTINATIONS} onClose={onClose} onStarted={onStarted} />
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  afterEach(() => { cleanup(); });

  it('shows what it would do before it can start, and starts what was shown', async () => {
    post.mockResolvedValueOnce(preview({ leftOut: { REPROCESSED: 2 } })).mockResolvedValueOnce({ success: true, data: { id: 'j1', items: 3 } });
    expect(screen.queryByRole('button', { name: /^Reprocess/ })).toBeNull();

    look();

    expect(await screen.findByText('3 new messages, each to Lab')).toBeTruthy();
    expect(screen.getByText('2 reprocessed before')).toBeTruthy();
    expect(post).toHaveBeenCalledExactlyOnceWith('/channels/c1/reprocess-jobs/preview', { filter: { status: ['ERROR'] }, again: false });
    fireEvent.change(screen.getByLabelText('Messages per minute'), { target: { value: '120' } });
    fireEvent.click(button('Reprocess 3'));

    await waitFor(() => { expect(onStarted).toHaveBeenCalledOnce(); });
    expect(post).toHaveBeenLastCalledWith('/channels/c1/reprocess-jobs', { filter: { status: ['ERROR'] }, again: false, ratePerMinute: 120, confirmed: CONFIRMED });
  });

  it('warns of what a destination gets a second time', async () => {
    post.mockResolvedValue(preview({ destinations: [{ metaDataId: 1, name: 'Lab', delivered: 0 }, { metaDataId: 2, name: 'Billing', delivered: 3 }] }));
    look();
    expect(await screen.findByText('Billing has 3 of these already, or may have, and gets them again.')).toBeTruthy();
  });

  it('asks for the number to be typed when it is large', async () => {
    post.mockResolvedValue(preview({ items: 101, messages: 101 }));
    look();
    const field = await screen.findByLabelText('Type 101 to confirm');
    expect(button('Reprocess 101').disabled).toBe(true);
    fireEvent.change(field, { target: { value: '100' } });
    expect(button('Reprocess 101').disabled).toBe(true);
    fireEvent.change(field, { target: { value: '101' } });
    expect(button('Reprocess 101').disabled).toBe(false);
  });

  it.each(['', '0', '1.5', '6001'])('does not start at a rate of "%s"', async (value) => {
    post.mockResolvedValue(preview());
    look();
    await screen.findByText('3 new messages, each to Lab');
    fireEvent.change(screen.getByLabelText('Messages per minute'), { target: { value } });
    expect(button('Reprocess 3').disabled).toBe(true);
    expect(screen.getByText('A whole number from 1 to 6,000')).toBeTruthy();
  });

  it('sends to chosen destinations alone, and offers only those that can', async () => {
    post.mockResolvedValue(preview());
    fireEvent.click(screen.getByRole('radio', { name: /Only the send to chosen destinations/ }));
    expect(button('Show what it would do').disabled).toBe(true);
    const boxes = [/^Lab/, /^Billing \(does not queue/, /^Archive \(switched off/].map((name) => screen.getByRole<HTMLInputElement>('checkbox', { name }).disabled);
    expect(boxes).toEqual([false, true, true]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Lab' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /^Also those that are delivered already/ }));

    look();

    expect(await screen.findByText('3 sends of 3 messages again to Lab')).toBeTruthy();
    expect(post).toHaveBeenCalledExactlyOnceWith('/channels/c1/reprocess-jobs/preview', { filter: { status: ['ERROR'] }, destinations: [1], again: true });
  });

  it('must be looked at again after a choice was changed', async () => {
    post.mockResolvedValue(preview());
    look();
    await screen.findByText('3 new messages, each to Lab');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Also those that were reprocessed before' }));
    expect(screen.queryByRole('button', { name: /^Reprocess/ })).toBeNull();
    expect(button('Show what it would do').disabled).toBe(false);
  });

  it('has nothing to start when no message is left', async () => {
    post.mockResolvedValue(preview({ items: 0, messages: 0, receivedFrom: null, receivedTo: null, leftOut: { IN_WORK: 1 } }));
    look();
    expect(await screen.findByText('No message is left to reprocess.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Reprocess/ })).toBeNull();
  });

  it.each([
    ['refused', { code: 'CONFLICT', message: 'The channel was deployed anew since you looked.' }, 'The channel was deployed anew since you looked.'],
    ['not answered', { code: 'NETWORK_ERROR', message: 'offline' }, 'It is not known whether the job was started. The message list shows a job that runs: look there first.'],
  ])('says so when the start is %s, and asks for another look', async (_what, error, said) => {
    post.mockResolvedValueOnce(preview()).mockResolvedValueOnce({ success: false, error });
    look();
    await screen.findByText('3 new messages, each to Lab');
    fireEvent.click(button('Reprocess 3'));

    expect(await screen.findByText(said)).toBeTruthy();
    expect(button('Show what it would do').disabled).toBe(false);
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('says why it could not look', async () => {
    post.mockResolvedValue({ success: false, error: { code: 'CONFLICT', message: 'Channel is STOPPED; deploy and start it to reprocess messages.' } });
    look();
    expect(await screen.findByText(/^Channel is STOPPED/)).toBeTruthy();
  });
});
