import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../../styles/theme.js';
import { MessageResultsTable } from '../MessageResultsTable.js';
import type { CrossChannelSearchItem } from '../../../hooks/use-cross-channel-search.js';

vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));

const items: CrossChannelSearchItem[] = [
  { messageId: 42, channelId: 'ch-1', channelName: 'Lab Feed', channelDeleted: false, receivedAt: new Date().toISOString(), processed: true, status: 'ERROR', connectorName: 'File Writer' },
];

function renderTable(props: Partial<Parameters<typeof MessageResultsTable>[0]> = {}): void {
  render(
    <ThemeProvider theme={darkTheme}>
      <MessageResultsTable
        items={items}
        total={1}
        limit={25}
        offset={0}
        isLoading={false}
        emptyTitle="Nothing here"
        emptyDescription="empty"
        onPageChange={vi.fn()}
        onRowsPerPageChange={vi.fn()}
        {...props}
      />
    </ThemeProvider>,
  );
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** Every media query matches: the layout of a phone. */
function onPhone(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: true, media: query, onchange: null,
    addListener: (): void => undefined, removeListener: (): void => undefined,
    addEventListener: (): void => undefined, removeEventListener: (): void => undefined,
    dispatchEvent: (): boolean => false,
  }));
}

describe('MessageResultsTable', () => {
  it('renders message rows with channel + connector', () => {
    renderTable();
    expect(screen.getByText('42')).toBeTruthy();
    expect(screen.getByText('Lab Feed')).toBeTruthy();
    expect(screen.getByText('File Writer')).toBeTruthy();
  });

  it('shows a Reprocess action only when onReprocess is provided', () => {
    renderTable();
    expect(screen.queryByRole('button', { name: /reprocess/i })).toBeNull();
    cleanup();
    const onReprocess = vi.fn();
    renderTable({ onReprocess, mayReprocess: () => true });
    fireEvent.click(screen.getByRole('button', { name: /reprocess/i }));
    expect(onReprocess).toHaveBeenCalledWith('ch-1', 42);
  });

  it('marks the row of a deleted channel, and offers no reprocessing of it (#202)', () => {
    renderTable({ items: [...items, { ...items[0]!, messageId: 43, channelId: 'ch-2', channelName: 'Old Feed', channelDeleted: true }], total: 2, onReprocess: vi.fn(), mayReprocess: () => true });
    const live = within(screen.getByText('Lab Feed').closest('tr')!);
    const deleted = within(screen.getByText('Old Feed').closest('tr')!);

    expect(live.queryByText('Deleted')).toBeNull();
    expect(deleted.getByText('Deleted')).toBeTruthy();
    expect(live.getByRole('button', { name: 'Reprocess' })).toHaveProperty('disabled', false);
    expect(deleted.getByRole('button', { name: 'Reprocess' })).toHaveProperty('disabled', true);
    expect(deleted.getByLabelText('The channel is deleted: its messages cannot be reprocessed')).toBeTruthy();
  });

  it('offers no reprocessing of a deleted channel\'s message on a phone either', () => {
    onPhone();
    renderTable({ items: [...items, { ...items[0]!, messageId: 43, channelId: 'ch-2', channelName: 'Old Feed', channelDeleted: true }], total: 2, onReprocess: vi.fn(), mayReprocess: () => true });
    const reprocess = (name: string): HTMLElement => within(screen.getByText(name).closest('tr')!).getByRole('button', { name: 'Reprocess' });

    expect(screen.queryByText('Open')).toBeNull();
    expect([reprocess('Lab Feed'), reprocess('Old Feed')].map((b) => (b as HTMLButtonElement).disabled)).toEqual([false, true]);
  });

  it('renders the empty state when there are no items', () => {
    renderTable({ items: [], total: 0 });
    expect(screen.getByText('Nothing here')).toBeTruthy();
  });
});
