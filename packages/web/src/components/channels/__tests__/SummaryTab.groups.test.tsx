// The group changes in one server call, so a failure cannot leave the channel in no group (#223).

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { useForm } from 'react-hook-form';
import type { ReactNode } from 'react';
import { darkTheme } from '../../../styles/theme.js';
import type { ChannelFormData } from '../../../pages/ChannelEditorPage.js';
import type { AdvancedFormValues } from '../AdvancedTab.js';

const setGroups = vi.fn();
const notify = vi.fn();
let granted = new Set<string>();
let memberships: Array<{ channelGroupId: string; channelId: string }> | undefined = [];
let membershipsError: Error | null = null;
const refetchMemberships = vi.fn();

vi.mock('../../../hooks/use-channel-groups.js', () => ({
  useChannelGroups: () => ({ data: [{ id: 'g1', name: 'Lab' }, { id: 'g2', name: 'Radiology' }], error: null, refetch: vi.fn() }),
  useGroupMemberships: () => ({ data: memberships, error: membershipsError, refetch: refetchMemberships }),
  useSetChannelGroups: () => ({ mutateAsync: setGroups }),
}));
vi.mock('../../../hooks/use-permissions.js', () => ({
  usePermissions: () => ({ has: (p: string) => granted.has(p), hasEverywhere: () => true, hasOnGroups: (p: string) => granted.has(p) }),
}));
vi.mock('../../../stores/notification.store.js', () => ({
  useNotification: () => ({ notify }),
}));

import { SummaryTab } from '../SummaryTab.js';

const ADVANCED: AdvancedFormValues = {
  messageStorageMode: 'DEVELOPMENT', encryptData: false, removeContentOnCompletion: false, removeAttachmentsOnCompletion: false,
  pruningEnabled: false, pruningMaxAgeDays: null, pruningArchiveEnabled: false, scriptTimeoutSeconds: 30, metadataColumns: [],
};

function Harness(): ReactNode {
  const { control, formState } = useForm<ChannelFormData>();
  return (
    <SummaryTab
      control={control}
      errors={formState.errors}
      isEditMode
      channelId="ch-1"
      revision={1}
      advancedValues={ADVANCED}
      onAdvancedChange={vi.fn()}
      onSourceTypeChange={vi.fn()}
    />
  );
}

function renderTab(): void {
  render(<ThemeProvider theme={darkTheme}><Harness /></ThemeProvider>);
}

function groupField(): HTMLElement {
  return screen.getByRole('combobox', { name: 'Channel Group' });
}

function choose(groupName: string): void {
  fireEvent.mouseDown(groupField());
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: groupName }));
}

beforeEach(() => {
  setGroups.mockReset();
  setGroups.mockResolvedValue(undefined);
  notify.mockClear();
  granted = new Set(['channels:read', 'channels:write']);
  memberships = [{ channelGroupId: 'g1', channelId: 'ch-1' }];
  membershipsError = null;
  refetchMemberships.mockClear();
});
afterEach(() => { cleanup(); });

describe('SummaryTab channel group', () => {
  it('moves the channel with one call naming only the new group', async () => {
    renderTab();
    choose('Radiology');
    await waitFor(() => { expect(notify).toHaveBeenCalledWith('Channel group updated', 'success'); });
    expect(setGroups).toHaveBeenCalledTimes(1);
    expect(setGroups).toHaveBeenCalledWith({ channelId: 'ch-1', groupIds: ['g2'] });
  });

  it('takes the channel out of every group when None is chosen', async () => {
    renderTab();
    choose('None');
    await waitFor(() => { expect(setGroups).toHaveBeenCalledWith({ channelId: 'ch-1', groupIds: [] }); });
  });

  it('reports a failed change', async () => {
    setGroups.mockRejectedValue(new Error('Channel group not found: g2'));
    renderTab();
    choose('Radiology');
    await waitFor(() => { expect(notify).toHaveBeenCalledWith('Channel group not found: g2', 'error'); });
  });

  it('is read-only without channels:write', () => {
    granted = new Set(['channels:read']);
    renderTab();
    expect(groupField().getAttribute('aria-disabled')).toBe('true');
  });

  it('stays disabled and says why when the memberships could not be loaded (#459)', () => {
    memberships = undefined;
    membershipsError = new Error('Server unavailable');
    renderTab();
    expect(groupField().getAttribute('aria-disabled')).toBe('true');
    expect(groupField().textContent).not.toContain('None');
    expect(screen.getByText("Couldn't load this channel's group, so it can't be changed")).toBeTruthy();
    expect(screen.getByText('Server unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetchMemberships).toHaveBeenCalledTimes(1);
  });

  it('is disabled without an error while the memberships load', () => {
    memberships = undefined;
    renderTab();
    expect(groupField().getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('stays usable when a later refresh fails and the earlier memberships still stand', () => {
    membershipsError = new Error('Server unavailable');
    renderTab();
    expect(groupField().getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.queryByText('Server unavailable')).toBeNull();
  });

  it('names every group a channel in several belongs to', () => {
    memberships = [{ channelGroupId: 'g1', channelId: 'ch-1' }, { channelGroupId: 'g2', channelId: 'ch-1' }];
    renderTab();
    expect(screen.getByText('In 2 groups: Lab, Radiology. Saving keeps only the group you choose.')).toBeTruthy();
  });
});
