// #223. jsdom has no layout for dnd-kit to measure, so a drop is delivered by calling the DndContext's onDragEnd with the event dnd-kit would send.

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { ComponentProps, ReactNode } from 'react';
import type { DragEndEvent } from '@dnd-kit/core';
import { darkTheme } from '../../../styles/theme.js';

const setGroups = vi.fn();
const deleteGroup = vi.fn();
const refreshGroups = vi.fn();
const notify = vi.fn();
const IN_BOTH = [{ channelGroupId: 'g1', channelId: 'c1' }, { channelGroupId: 'g2', channelId: 'c1' }];
let granted = new Set<string>(['channels:read', 'channels:write']);
let onDragEnd: ((e: DragEndEvent) => void) | undefined;

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: ComponentProps<typeof actual.DndContext>): ReactNode => {
      onDragEnd = props.onDragEnd;
      return <actual.DndContext {...props} />;
    },
  };
});
vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../../../hooks/use-channel-groups.js', () => ({
  useUpdateChannelGroup: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteChannelGroup: () => ({ mutate: deleteGroup, isPending: false }),
  useSetChannelGroups: () => ({ mutateAsync: setGroups, isPending: false }),
  useChannelGroups: () => ({ data: [{ id: 'g1', name: 'Lab' }, { id: 'g2', name: 'Radiology' }, { id: 'g3', name: 'Pharmacy' }], error: null, refetch: vi.fn() }),
  useGroupMemberships: () => ({ data: IN_BOTH, error: null, refetch: vi.fn() }),
}));
vi.mock('../../../hooks/use-deployment.js', () => ({
  useDeploymentAction: () => ({ mutate: vi.fn() }),
}));
vi.mock('../../../hooks/use-channels.js', () => ({
  useToggleChannelEnabled: () => ({ mutate: vi.fn() }),
}));
vi.mock('../../../hooks/use-permissions.js', () => ({
  usePermissions: () => ({ has: (p: string) => granted.has(p) }),
}));
vi.mock('../../../stores/notification.store.js', () => ({
  useNotification: () => ({ notify }),
}));

import { GroupedChannelTable } from '../GroupedChannelTable.js';

function stats(channelId: string, channelName: string): ComponentProps<typeof GroupedChannelTable>['statistics'][number] {
  return {
    channelId, channelName, enabled: true, sourceConnectorType: 'TCP_MLLP', inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
    revision: 1, updatedAt: '2026-11-15T12:00:00.000Z', received: 0, filtered: 0, sent: 0, errored: 0, queued: 0,
  };
}

type Known = NonNullable<ComponentProps<typeof GroupedChannelTable>['known']>;

function group(id: string, name: string, memberCount = 1): Known['groups'][number] {
  return { id, name, description: null, revision: 1, memberCount, createdAt: '', updatedAt: '' };
}

function renderTable(): void {
  const { rerender } = render(table(INITIAL_MEMBERSHIPS));
  rerenderWith = (memberships) => { rerender(table(memberships)); };
}

type Memberships = Known['memberships'];

const INITIAL_MEMBERSHIPS: Memberships = [{ channelGroupId: 'g1', channelId: 'c1' }, { channelGroupId: 'g2', channelId: 'c2' }];

let rerenderWith: (memberships: Memberships | undefined) => void = () => undefined;

function table(memberships: Memberships | undefined, pharmacyMembers = 1, lastGroup = 'Pharmacy'): ReactNode {
  return (
    <ThemeProvider theme={darkTheme}>
      <GroupedChannelTable
        statistics={[stats('c1', 'ADT In'), stats('c2', 'Orders Out')]}
        deploymentStatuses={[]}
        known={memberships && { groups: [group('g1', 'Lab'), group('g2', 'Radiology'), group('g3', lastGroup, pharmacyMembers)], memberships }}
        onRefreshGroups={refreshGroups}
      />
    </ThemeProvider>
  );
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
  let resolve: () => void = () => undefined;
  let reject: (e: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function drop(channelId: string, fromGroupId: string, overId: string | null): Promise<void> {
  const event = {
    active: { id: channelId, data: { current: { fromGroupId } } },
    over: overId === null ? null : { id: overId },
  } as unknown as DragEndEvent;
  await act(async () => { onDragEnd?.(event); });
}

function sectionOf(channelName: string): string | null {
  const rows = screen.getAllByRole('row');
  let section: string | null = null;
  for (const row of rows) {
    const heading = /^(.+) \(\d+\)$/.exec(row.querySelector('h6, .MuiTypography-subtitle2')?.textContent ?? '');
    if (heading) section = heading[1] ?? null;
    if (row.textContent?.includes(channelName) && !heading) return section;
  }
  return null;
}

beforeEach(() => {
  setGroups.mockReset();
  setGroups.mockResolvedValue(undefined);
  notify.mockClear();
  deleteGroup.mockClear();
  refreshGroups.mockClear();
  onDragEnd = undefined;
  granted = new Set(['channels:read', 'channels:write']);
});
afterEach(() => { cleanup(); });

describe('GroupedChannelTable drag handle', () => {
  it('shows a drag handle on each channel for a user with channels:write', () => {
    renderTable();
    expect(screen.getAllByRole('button', { name: 'Drag to change group' })).toHaveLength(2);
  });

  it('hides the drag handle without channels:write', () => {
    granted = new Set(['channels:read']);
    renderTable();
    expect(screen.queryByRole('button', { name: 'Drag to change group' })).toBeNull();
    expect(screen.getByText('ADT In')).toBeTruthy();
  });
});

describe('GroupedChannelTable without the memberships (#459)', () => {
  it('lists every channel in one section that is not called Ungrouped, with nothing to drag', () => {
    renderTable();
    rerenderWith(undefined);
    expect(sectionOf('ADT In')).toBe('Channels');
    expect(sectionOf('Orders Out')).toBe('Channels');
    expect(screen.queryByRole('button', { name: 'Drag to change group' })).toBeNull();
  });
});

describe('GroupedChannelTable group delete (#553)', () => {
  const openMenu = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Group actions for Pharmacy' })); };

  it('is not offered for a group whose channels the table does not list, and says how many it has', () => {
    render(table(INITIAL_MEMBERSHIPS, 2));
    expect(screen.getByText('Pharmacy (0)')).toBeTruthy();
    openMenu();
    const item = screen.getByRole('menuitem', { name: /Delete/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toBe('DeleteIt has 2 channels');
  });

  it('is offered for an empty group, and says that it is empty before it deletes it', () => {
    render(table(INITIAL_MEMBERSHIPS, 0));
    openMenu();
    const item = screen.getByRole('menuitem', { name: 'Delete' });
    expect(item.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(item);
    const dialog = screen.getByRole('dialog', { name: 'Delete Group' });
    expect(dialog.textContent).toContain('delete the group "Pharmacy"? It has no channels.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(deleteGroup.mock.calls.map(([id]) => id as string)).toEqual(['g3']);
  });

  it('is not offered for the Default group, whatever it has', () => {
    render(table(INITIAL_MEMBERSHIPS, 0, 'Default'));
    fireEvent.click(screen.getByRole('button', { name: 'Group actions for Default' }));
    const item = screen.getByRole('menuitem', { name: /Delete/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toBe('DeleteThis group always stays');
  });

  it('is not offered while a channel dropped on the group is on its way', async () => {
    setGroups.mockReturnValue(new Promise(() => undefined));
    render(table(INITIAL_MEMBERSHIPS, 0));
    await drop('c1', 'g1', 'g3');
    openMenu();
    expect(screen.getByRole('menuitem', { name: 'Delete' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('asks for the groups again when the menu opens, and names the channels that joined since', () => {
    const { rerender } = render(table(INITIAL_MEMBERSHIPS, 0));
    expect(refreshGroups).not.toHaveBeenCalled();
    openMenu();
    expect(refreshGroups).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    rerender(table(INITIAL_MEMBERSHIPS, 1));
    expect(screen.getByRole('dialog', { name: 'Delete Group' }).textContent).toContain('1 channel will be taken out of it, and kept.');
  });
});

describe('GroupedChannelTable drop', () => {
  it.each([
    { over: 'g3', choice: 'Pharmacy', sent: ['g3'] },
    { over: '__ungrouped__', choice: 'None', sent: [] },
  ])('asks in the Change Group dialog, naming every group, before moving a channel in several to $choice (#459)', async ({ over, choice, sent }) => {
    renderTable();
    rerenderWith(IN_BOTH);
    await drop('c1', 'g2', over);

    expect(setGroups).not.toHaveBeenCalled();
    expect(screen.getByText('In 2 groups: Lab, Radiology. Saving keeps only the group you choose.')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Group' }).textContent).toBe(choice);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => { expect(setGroups).toHaveBeenCalledWith({ channelId: 'c1', groupIds: sent }); });
  });

  it('moves the channel with one call naming only the target group, showing it there while the call runs', async () => {
    setGroups.mockImplementation(() => new Promise<void>(() => undefined));
    renderTable();
    await drop('c1', 'g1', 'g2');

    expect(setGroups).toHaveBeenCalledTimes(1);
    expect(setGroups).toHaveBeenCalledWith({ channelId: 'c1', groupIds: ['g2'] });
    expect(sectionOf('ADT In')).toBe('Radiology');
  });

  it('takes the channel out of every group with one call when dropped on Ungrouped', async () => {
    renderTable();
    await drop('c1', 'g1', '__ungrouped__');

    expect(setGroups).toHaveBeenCalledTimes(1);
    expect(setGroups).toHaveBeenCalledWith({ channelId: 'c1', groupIds: [] });
  });

  it('does nothing when dropped back on its own group or outside any group', async () => {
    renderTable();
    await drop('c1', 'g1', 'g1');
    await drop('c1', 'g1', null);

    expect(setGroups).not.toHaveBeenCalled();
  });

  it('puts the row back in its old group and reports the error when the move fails', async () => {
    setGroups.mockRejectedValue(new Error('Channel group not found: g2'));
    renderTable();
    await drop('c1', 'g1', 'g2');

    await waitFor(() => { expect(notify).toHaveBeenCalledWith('Channel group not found: g2', 'error'); });
    expect(sectionOf('ADT In')).toBe('Lab');
  });

  it('follows the server after a move, so a later Change Group back to the old group shows', async () => {
    renderTable();
    await drop('c1', 'g1', 'g2');
    // The memberships refetch after the move...
    rerenderWith([{ channelGroupId: 'g2', channelId: 'c1' }, { channelGroupId: 'g2', channelId: 'c2' }]);
    expect(sectionOf('ADT In')).toBe('Radiology');
    // ...then the Change Group dialog puts it back in Lab.
    rerenderWith([{ channelGroupId: 'g1', channelId: 'c1' }, { channelGroupId: 'g2', channelId: 'c2' }]);

    expect(sectionOf('ADT In')).toBe('Lab');
  });

  it('keeps another channel\'s move in flight when one move fails', async () => {
    const first = deferred();
    setGroups.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => new Promise<void>(() => undefined));
    renderTable();
    await drop('c1', 'g1', 'g2');
    await drop('c2', 'g2', 'g1');

    await act(async () => { first.reject(new Error('boom')); await first.promise.catch(() => undefined); });

    await waitFor(() => { expect(sectionOf('ADT In')).toBe('Lab'); });
    expect(sectionOf('Orders Out')).toBe('Lab');
  });
});
