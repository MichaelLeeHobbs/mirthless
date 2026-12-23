import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { useState, type ReactElement } from 'react';
import { darkTheme } from '../../../styles/theme.js';
import { BulkMessageActionsToolbar } from '../BulkMessageActionsToolbar.js';
import { useAuthStore } from '../../../stores/auth.store.js';
import { useNotificationStore } from '../../../stores/notification.store.js';
import { PERMISSION } from '../../../lib/permissions.js';

const { apiFetch, post } = vi.hoisted(() => ({ apiFetch: vi.fn(), post: vi.fn() }));
vi.mock('../../../api/client.js', () => ({ api: { post }, apiFetch }));

function renderToolbar(node: ReactElement): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={darkTheme}>{node}</ThemeProvider>
    </QueryClientProvider>,
  );
}

function setPermissions(permissions: readonly string[]): void {
  useAuthStore.setState({
    user: { id: 'u1', username: 't', email: 't@e.com', role: 'admin', permissions },
    accessToken: 'tok',
    isAuthenticated: true,
  });
}

describe('BulkMessageActionsToolbar', () => {
  beforeEach(() => { setPermissions([]); useNotificationStore.setState({ notifications: [] }); });
  afterEach(() => { cleanup(); });

  it('renders nothing when no messages are selected', () => {
    renderToolbar(
      <BulkMessageActionsToolbar channelId="c1" channelDeleted={false} selectedIds={new Set()} onClear={() => {}} />,
    );
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('shows the selected count and both actions', () => {
    setPermissions([PERMISSION.MESSAGES_REPROCESS, PERMISSION.MESSAGES_DELETE]);
    renderToolbar(
      <BulkMessageActionsToolbar channelId="c1" channelDeleted={false} selectedIds={new Set([1, 2, 3])} onClear={() => {}} />,
    );
    expect(screen.getByText('3 selected')).toBeTruthy();
    expect(screen.getByRole('button', { name: /reprocess/i })).not.toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: /^delete$/i })).toBeTruthy();
  });

  it('names the messages that were not deleted because something still works on them', async () => {
    setPermissions([PERMISSION.MESSAGES_DELETE]);
    apiFetch.mockResolvedValue({ success: true, data: { deletedCount: 1, refusedIds: [2] } });
    const onClear = vi.fn();
    renderToolbar(<BulkMessageActionsToolbar channelId="c1" channelDeleted={false} selectedIds={new Set([1, 2])} onClear={onClear} />);

    fireEvent.click(screen.getByRole('button', { name: /^delete$/i }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('still waits on a queue is not sent');
    fireEvent.click(within(dialog).getByRole('button', { name: /^delete$/i }));

    await waitFor(() => { expect(onClear).toHaveBeenCalledOnce(); });
    expect(apiFetch).toHaveBeenCalledExactlyOnceWith('/channels/c1/messages/bulk', { method: 'DELETE', body: { messageIds: [1, 2] } });
    expect(useNotificationStore.getState().notifications).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringContaining('not deleted: #2') as string })]);
  });

  async function reprocess(data: unknown, selected: ReadonlySet<number>): Promise<void> {
    setPermissions([PERMISSION.MESSAGES_REPROCESS]);
    post.mockResolvedValue({ success: true, data });
    // As the page does, which leaves nothing selected.
    const Page = (): ReactElement => {
      const [ids, setIds] = useState(selected);
      return <BulkMessageActionsToolbar channelId="c1" channelDeleted={false} selectedIds={ids} onClear={() => { setIds(new Set()); }} />;
    };
    renderToolbar(<Page />);
    fireEvent.click(screen.getByRole('button', { name: /reprocess/i }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reprocess' }));
    // Behind the confirm dialog the toolbar is hidden from a query by role.
    await waitFor(() => { expect(screen.queryByRole('toolbar', { hidden: true })).toBeNull(); });
  }

  it('lists each message that was not reprocessed with its reason, until it is closed (#769)', async () => {
    await reprocess({ requested: 4, reprocessed: 1, results: [
      { messageId: 1, newMessageId: 9 },
      { messageId: 2, error: 'Raw content was pruned', code: 'CONFLICT' },
      { messageId: 3, error: 'The image is gone; put it back', code: 'CONFLICT' },
      { messageId: 4, error: 'Internal server error', code: 'INTERNAL' },
    ] }, new Set([1, 2, 3, 4]));

    const dialog = await screen.findByRole('dialog', { name: 'Messages to check' });
    expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '#2: Raw content was pruned',
      '#3: The image is gone; put it back',
      '#4: It is not known whether it was reprocessed. Look for a new message in the channel before you reprocess it again.',
    ]);
    expect(useNotificationStore.getState().notifications).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/^Reprocessed 1\/4; 2 failed: #2, #3\. It is not known whether these were reprocessed: #4\./) as string })]);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('lists nothing when every message was reprocessed', async () => {
    await reprocess({ requested: 1, reprocessed: 1, results: [{ messageId: 1, newMessageId: 9 }] }, new Set([1]));

    expect(screen.queryByRole('dialog', { name: 'Messages to check' })).toBeNull();
    expect(useNotificationStore.getState().notifications).toEqual([expect.objectContaining({ severity: 'success', message: 'Reprocessed 1/1' })]);
  });

  it('offers no reprocessing of the messages of a deleted channel, and their deletion (#202)', () => {
    setPermissions([PERMISSION.MESSAGES_REPROCESS, PERMISSION.MESSAGES_DELETE]);
    renderToolbar(
      <BulkMessageActionsToolbar channelId="c1" channelDeleted selectedIds={new Set([1])} onClear={() => {}} />,
    );
    expect(screen.getByRole('button', { name: /reprocess/i })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: /^delete$/i })).toHaveProperty('disabled', false);
  });

  it('disables actions when the user lacks permissions', () => {
    setPermissions([]);
    renderToolbar(
      <BulkMessageActionsToolbar channelId="c1" channelDeleted={false} selectedIds={new Set([1])} onClear={() => {}} />,
    );
    const reprocess = screen.getByRole('button', { name: /reprocess/i });
    const del = screen.getByRole('button', { name: /^delete$/i });
    expect((reprocess as HTMLButtonElement).disabled).toBe(true);
    expect((del as HTMLButtonElement).disabled).toBe(true);
  });
});
