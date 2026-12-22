import { Fragment, useState, useMemo, useCallback, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import {
  DndContext, DragOverlay, useDraggable, useDroppable,
  PointerSensor, useSensor, useSensors,
  type DragEndEvent, type DragStartEvent,
} from '@dnd-kit/core';
import DragIndicatorIcon from '@mui/icons-material/DragIndicator';
import Box from '@mui/material/Box';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Paper from '@mui/material/Paper';
import Link from '@mui/material/Link';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Divider from '@mui/material/Divider';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import EditIcon from '@mui/icons-material/Edit';
import DeleteIcon from '@mui/icons-material/Delete';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import StopIcon from '@mui/icons-material/Stop';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import CloudOffIcon from '@mui/icons-material/CloudOff';
import { DEFAULT_GROUP_NAME } from '@galvanigraph/core-models';
import type { ChannelStatisticsSummary } from '../../hooks/use-statistics.js';
import type { ChannelStatus } from '../../hooks/use-deployment.js';
import type { TagSummary } from '../../hooks/use-tags.js';
import { TagChips } from '../common/TagChips.js';
import { channelGroupIds, type KnownGroups } from '../../hooks/use-known-groups.js';
import { useDeleteChannelGroup, useSetChannelGroups, type ChannelGroupSummary } from '../../hooks/use-channel-groups.js';
import { useDeploymentAction } from '../../hooks/use-deployment.js';
import { usePermissions } from '../../hooks/use-permissions.js';
import { PERMISSION } from '../../lib/permissions.js';
import { ChannelContextMenu } from '../common/ChannelContextMenu.js';
import { AssignGroupDialog } from '../common/AssignGroupDialog.js';
import { ConfirmDialog } from '../common/ConfirmDialog.js';
import { useContextMenu } from '../../hooks/use-context-menu.js';
import { useNotification } from '../../stores/notification.store.js';
import { errorMessage } from '../../lib/error-message.js';
import { plural } from '../../lib/format.js';
import Tooltip from '@mui/material/Tooltip';
import { ChannelStateChip, StatusChip, StatusDot } from '../common/StatusChip.js';
import { channelStateLevel, groupAccessLevel } from '../../lib/status.js';
import { DASHBOARD_COLUMNS, DEFAULT_VISIBLE_COLUMNS, type DashboardColumnId } from '../../lib/dashboard-columns.js';
import { ChannelBodyCells, GroupTotalCells } from './ChannelColumnCells.js';
import { EditGroupDialog } from './EditGroupDialog.js';

interface GroupedChannelTableProps {
  readonly statistics: readonly ChannelStatisticsSummary[];
  readonly deploymentStatuses: readonly ChannelStatus[];
  /** Undefined while the groups are not known: every channel is then in one section, and none can be dragged. */
  readonly known: KnownGroups | undefined;
  /** Called when a group's menu opens: nothing else tells this page that someone changed a group. */
  readonly onRefreshGroups: () => void;
  readonly onSendMessage?: ((channelId: string, channelName: string) => void) | undefined;
  readonly onClone?: ((channelId: string, channelName: string) => void) | undefined;
  readonly onDelete?: ((channelId: string, channelName: string) => void) | undefined;
  readonly onExport?: ((channelId: string) => void) | undefined;
  readonly tagsByChannel?: ReadonlyMap<string, readonly TagSummary[]> | undefined;
  readonly visibleColumns?: ReadonlySet<DashboardColumnId> | undefined;
}

interface ChannelRow {
  readonly channelId: string;
  readonly channelName: string;
  readonly enabled: boolean;
  readonly state: string;
  readonly sourceConnectorType: string;
  readonly inboundDataType: string;
  readonly outboundDataType: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly received: number;
  readonly filtered: number;
  readonly sent: number;
  readonly errored: number;
  readonly queued: number;
}

const DEFAULT_VISIBLE = new Set<DashboardColumnId>(DEFAULT_VISIBLE_COLUMNS);

interface GroupSection {
  readonly groupId: string;
  readonly groupName: string;
  readonly description: string | null;
  /** A live assignment is scoped to the group (D-310). */
  readonly givesAccess: boolean;
  readonly channels: readonly ChannelRow[];
  readonly totals: { received: number; filtered: number; sent: number; errored: number; queued: number };
}

function deleteGroupMessage(name: string, members: number | undefined): string {
  const question = `Are you sure you want to delete the group "${name}"?`;
  if (members === undefined) return `${question} This cannot be undone.`;
  return `${question} ${members === 0 ? 'It has no channels.' : `${plural(members, 'channel')} will be taken out of it, and kept.`} This cannot be undone.`;
}

/** Why the menu does not offer to delete the group, if there is something to say. */
function keepsGroup(name: string | undefined, members: number | undefined): string | undefined {
  if (name === DEFAULT_GROUP_NAME) return 'This group always stays';
  return members ? `It has ${plural(members, 'channel')}` : undefined;
}

function sumTotals(channels: readonly ChannelRow[]): { received: number; filtered: number; sent: number; errored: number; queued: number } {
  let received = 0, filtered = 0, sent = 0, errored = 0, queued = 0;
  for (const ch of channels) {
    received += ch.received;
    filtered += ch.filtered;
    sent += ch.sent;
    errored += ch.errored;
    queued += ch.queued;
  }
  return { received, filtered, sent, errored, queued };
}

function DraggableChannelRow({ channelId, fromGroupId, canDrag, onContextMenu, children }: {
  readonly channelId: string;
  readonly fromGroupId: string;
  readonly canDrag: boolean;
  readonly onContextMenu: (e: React.MouseEvent) => void;
  readonly children: ReactNode;
}): ReactNode {
  const { setNodeRef, listeners, attributes, isDragging } = useDraggable({ id: channelId, data: { fromGroupId }, disabled: !canDrag });
  return (
    <TableRow ref={setNodeRef} hover onContextMenu={onContextMenu} sx={{ opacity: isDragging ? 0.4 : 1 }}>
      <TableCell width={40} sx={{ px: 0.5 }}>
        {canDrag ? (
          <IconButton size="small" aria-label="Drag to change group" {...listeners} {...attributes} sx={{ cursor: 'grab', touchAction: 'none' }}>
            <DragIndicatorIcon fontSize="small" sx={{ color: 'text.disabled' }} />
          </IconButton>
        ) : null}
      </TableCell>
      {children}
    </TableRow>
  );
}

function DroppableGroupRow({ groupId, onClick, onContextMenu, children }: {
  readonly groupId: string;
  readonly onClick: () => void;
  readonly onContextMenu?: ((e: React.MouseEvent) => void) | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const { setNodeRef, isOver } = useDroppable({ id: groupId });
  return (
    <TableRow
      ref={setNodeRef}
      onClick={onClick}
      onContextMenu={onContextMenu}
      sx={{
        backgroundColor: isOver ? 'primary.dark' : 'action.hover',
        outline: isOver ? (theme) => `2px dashed ${theme.palette.primary.main}` : 'none',
        outlineOffset: '-2px',
        cursor: 'pointer',
        '&:hover .group-menu-btn': { opacity: 1 },
      }}
    >
      {children}
    </TableRow>
  );
}

export function GroupedChannelTable({ statistics, deploymentStatuses, known, onRefreshGroups, onSendMessage, onClone, onDelete, onExport, tagsByChannel, visibleColumns }: GroupedChannelTableProps): ReactNode {
  const visible = visibleColumns ?? DEFAULT_VISIBLE;
  const shownColumns = DASHBOARD_COLUMNS.filter((c) => visible.has(c.id));
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const { menuState, menuTarget, handleContextMenu, handleClose } = useContextMenu<ChannelRow>();
  const { notify } = useNotification();

  const [groupMenuPos, setGroupMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [groupMenuTarget, setGroupMenuTarget] = useState<GroupSection | null>(null);
  // The target outlives the menu, because its items are on screen, and take clicks, until the menu has faded.
  const openMenuTarget = groupMenuPos === null ? null : groupMenuTarget;
  const deployAction = useDeploymentAction();

  const { hasEverywhere, hasOnGroups } = usePermissions();
  const mayChangeGroup = (channelId: string): boolean =>
    known !== undefined && hasOnGroups(PERMISSION.CHANNELS_WRITE, channelGroupIds(known, channelId));
  const mayEditGroups = hasEverywhere(PERMISSION.CHANNELS_WRITE);
  const mayDeployChannel = useCallback(
    (channelId: string): boolean => hasOnGroups(PERMISSION.CHANNELS_DEPLOY, channelGroupIds(known, channelId)),
    [hasOnGroups, known],
  );
  const mayDeployIn = (section: GroupSection): boolean =>
    hasOnGroups(PERMISSION.CHANNELS_DEPLOY, [section.groupId]) || section.channels.some((c) => mayDeployChannel(c.channelId));
  const hasMenu = (section: GroupSection): boolean => section.groupId !== '__ungrouped__' && (mayEditGroups || mayDeployIn(section));
  const setChannelGroups = useSetChannelGroups();
  const [dragOverride, setDragOverride] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const [editTarget, setEditTarget] = useState<ChannelGroupSummary | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<GroupSection | null>(null);
  const deleteGroup = useDeleteChannelGroup();

  const [assignGroupTarget, setAssignGroupTarget] = useState<{ readonly channelId: string; readonly movingTo?: string | null } | null>(null);

  const handleGroupMenuOpen = useCallback((e: React.MouseEvent, section: GroupSection): void => {
    e.preventDefault();
    e.stopPropagation();
    setGroupMenuPos({ top: e.clientY, left: e.clientX });
    setGroupMenuTarget(section);
    onRefreshGroups();
  }, [onRefreshGroups]);

  // Only channels that the person may deploy, in a state the action applies to, so the rest raise no error toasts.
  const handleGroupBulk = useCallback((action: 'deploy' | 'start' | 'stop' | 'undeploy'): void => {
    const section = openMenuTarget;
    setGroupMenuPos(null);
    if (!section) return;
    const applies = (state: string): boolean => {
      switch (action) {
        case 'deploy': return state === 'UNDEPLOYED';
        case 'start': return state === 'STOPPED';
        case 'stop': return state === 'STARTED' || state === 'PAUSED';
        case 'undeploy': return state === 'STOPPED';
        default: return false;
      }
    };
    const targets = section.channels.filter((c) => applies(c.state) && mayDeployChannel(c.channelId));
    if (targets.length === 0) {
      notify(`No channels in "${section.groupName}" to ${action}`, 'info');
      return;
    }
    for (const c of targets) {
      deployAction.mutate({ channelId: c.channelId, action });
    }
    notify(`${action.charAt(0).toUpperCase() + action.slice(1)} sent to ${String(targets.length)} channel(s)`, 'success');
  }, [openMenuTarget, mayDeployChannel, deployAction, notify]);

  const handleGroupMenuClose = useCallback((): void => {
    setGroupMenuPos(null);
  }, []);

  const handleEditOpen = useCallback((): void => {
    if (!openMenuTarget) return;
    setEditTarget(known?.groups.find((g) => g.id === openMenuTarget.groupId) ?? null);
    handleGroupMenuClose();
  }, [known, openMenuTarget, handleGroupMenuClose]);

  // The group's own count: a filter hides channels, and one in several groups is listed in one of them.
  const memberCountOf = (section: GroupSection | null): number | undefined => known?.groups.find((g) => g.id === section?.groupId)?.memberCount;
  const menuMemberCount = memberCountOf(groupMenuTarget);
  const menuDeploys = groupMenuTarget !== null && mayDeployIn(groupMenuTarget);

  const handleDeleteOpen = useCallback((): void => {
    if (!openMenuTarget) return;
    setDeleteTarget(openMenuTarget);
    handleGroupMenuClose();
  }, [openMenuTarget, handleGroupMenuClose]);

  const handleDeleteConfirm = useCallback((): void => {
    if (!deleteTarget) return;
    deleteGroup.mutate(deleteTarget.groupId, {
      onSuccess: () => {
        notify(`Group "${deleteTarget.groupName}" deleted`, 'success');
        setDeleteTarget(null);
      },
      onError: (err) => {
        notify(`Failed to delete group: ${err.message}`, 'error');
        setDeleteTarget(null);
      },
    });
  }, [deleteTarget, deleteGroup, notify]);

  const handleChangeGroup = useCallback((channelId: string): void => {
    setAssignGroupTarget({ channelId });
  }, []);

  const handleDragStart = useCallback((e: DragStartEvent): void => {
    setActiveDragId(String(e.active.id));
  }, []);

  const handleDragEnd = useCallback((e: DragEndEvent): void => {
    setActiveDragId(null);
    const channelId = String(e.active.id);
    const overId = e.over ? String(e.over.id) : null;
    if (!overId) return;
    const fromGroupId = (e.active.data.current?.['fromGroupId'] as string | undefined) ?? '__ungrouped__';
    if (overId === fromGroupId) return;
    const targetGroupId = overId === '__ungrouped__' ? null : overId;
    // The table shows such a channel in one group only; the dialog names them all before the move drops the rest.
    if (channelGroupIds(known, channelId).length > 1) {
      setAssignGroupTarget({ channelId, movingTo: targetGroupId });
      return;
    }

    setDragOverride((prev) => new Map(prev).set(channelId, targetGroupId));

    // One call replaces every membership (one group per channel in the UI, D-126), so a failure leaves it where it was, never in no group.
    void (async () => {
      try {
        await setChannelGroups.mutateAsync({ channelId, groupIds: targetGroupId === null ? [] : [targetGroupId] });
      } catch (err) {
        notify(errorMessage(err, 'Failed to move channel'), 'error');
      } finally {
        // mutateAsync settles after the hook's onSettled has refetched the
        // memberships, so from here the server's data shows where the channel is.
        // Drop only this drag's override: another channel's, or a later drag of
        // this one, stays until its own call settles.
        setDragOverride((prev) => {
          if (prev.get(channelId) !== targetGroupId) return prev;
          const next = new Map(prev);
          next.delete(channelId);
          return next;
        });
      }
    })();
  }, [known, setChannelGroups, notify]);

  const toggleGroup = (groupId: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const deploymentMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const status of deploymentStatuses) {
      map.set(status.channelId, status.state);
    }
    return map;
  }, [deploymentStatuses]);

  const allRows = useMemo((): readonly ChannelRow[] => {
    return statistics.map((s) => ({
      channelId: s.channelId,
      channelName: s.channelName,
      enabled: s.enabled,
      state: deploymentMap.get(s.channelId) ?? 'UNDEPLOYED',
      sourceConnectorType: s.sourceConnectorType,
      inboundDataType: s.inboundDataType,
      outboundDataType: s.outboundDataType,
      revision: s.revision,
      updatedAt: s.updatedAt,
      received: s.received,
      filtered: s.filtered,
      sent: s.sent,
      errored: s.errored,
      queued: s.queued,
    }));
  }, [statistics, deploymentMap]);

  // A null drag override means moved to Ungrouped.
  const channelGroupMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of known?.memberships ?? []) {
      map.set(m.channelId, m.channelGroupId);
    }
    for (const [channelId, groupId] of dragOverride) {
      if (groupId === null) map.delete(channelId);
      else map.set(channelId, groupId);
    }
    return map;
  }, [known, dragOverride]);

  const sections = useMemo((): readonly GroupSection[] => {
    const groupMap = new Map<string, ChannelRow[]>();
    const ungrouped: ChannelRow[] = [];

    for (const row of allRows) {
      const gid = channelGroupMap.get(row.channelId);
      if (gid) {
        const list = groupMap.get(gid);
        if (list) list.push(row);
        else groupMap.set(gid, [row]);
      } else {
        ungrouped.push(row);
      }
    }

    const result: GroupSection[] = [];
    for (const group of known?.groups ?? []) {
      const channels = groupMap.get(group.id) ?? [];
      result.push({
        groupId: group.id,
        groupName: group.name,
        description: group.description,
        givesAccess: group.givesAccess === true,
        channels,
        totals: sumTotals(channels),
      });
    }

    if (ungrouped.length > 0) {
      result.push({
        groupId: '__ungrouped__',
        groupName: known ? 'Ungrouped' : 'Channels',
        description: null,
        givesAccess: false,
        channels: ungrouped,
        totals: sumTotals(ungrouped),
      });
    }

    return result;
  }, [allRows, channelGroupMap, known]);

  return (
    <Paper>
      <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
      <TableContainer>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell width={40} />
              <TableCell width={40} />
              <TableCell>Channel Name</TableCell>
              <TableCell>State</TableCell>
              {shownColumns.map((c) => (
                <TableCell key={c.id} align={c.align}>{c.label}</TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {sections.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4 + shownColumns.length} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                  No channels configured.
                </TableCell>
              </TableRow>
            ) : (
              sections.map((section) => {
                const isOpen = !collapsed.has(section.groupId);
                return (
                  <Fragment key={section.groupId}>
                    <DroppableGroupRow
                      groupId={section.groupId}
                      onClick={() => toggleGroup(section.groupId)}
                      onContextMenu={hasMenu(section) ? (e) => handleGroupMenuOpen(e, section) : undefined}
                    >
                      <TableCell>
                        <IconButton size="small" aria-label={isOpen ? `Collapse ${section.groupName}` : `Expand ${section.groupName}`}>
                          {isOpen ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                        </IconButton>
                      </TableCell>
                      <TableCell />
                      <TableCell colSpan={2}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                          <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                            {section.groupName} ({section.channels.length})
                          </Typography>
                          {section.givesAccess && (
                            <Tooltip title="People have access to this group's channels. Adding a channel gives them access to it.">
                              <span tabIndex={0} aria-label="Gives access: people have access to this group's channels"><StatusChip label="Gives access" level={groupAccessLevel()} /></span>
                            </Tooltip>
                          )}
                          {hasMenu(section) ? (
                            <IconButton
                              className="group-menu-btn"
                              size="small"
                              aria-label={`Group actions for ${section.groupName}`}
                              sx={{ opacity: 0, transition: 'opacity 0.15s' }}
                              onClick={(e) => { handleGroupMenuOpen(e, section); }}
                            >
                              <MoreVertIcon fontSize="small" />
                            </IconButton>
                          ) : null}
                        </Box>
                        {section.description ? (
                          <Typography variant="caption" component="p" sx={{ color: 'text.secondary', maxWidth: 480, whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>
                            {section.description}
                          </Typography>
                        ) : null}
                      </TableCell>
                      <GroupTotalCells totals={section.totals} visible={visible} />
                    </DroppableGroupRow>
                    {/* In the header's table body, so the columns align. */}
                    {isOpen && section.channels.map((row) => (
                      <DraggableChannelRow
                        key={row.channelId}
                        channelId={row.channelId}
                        fromGroupId={section.groupId}
                        canDrag={mayChangeGroup(row.channelId)}
                        onContextMenu={(e) => handleContextMenu(e, row)}
                      >
                        <TableCell width={40}>
                          <StatusDot level={channelStateLevel(row.state)} title={row.state} />
                        </TableCell>
                        <TableCell>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                            <Link
                              component="button"
                              variant="body2"
                              underline="hover"
                              onClick={() => navigate(`/channels/${row.channelId}/messages`)}
                              sx={{ fontWeight: 500 }}
                            >
                              {row.channelName}
                            </Link>
                            <TagChips tags={tagsByChannel?.get(row.channelId) ?? []} />
                          </Box>
                        </TableCell>
                        <TableCell>
                          <ChannelStateChip state={row.state} />
                        </TableCell>
                        <ChannelBodyCells row={row} visible={visible} />
                      </DraggableChannelRow>
                    ))}
                  </Fragment>
                );
              })
            )}
          </TableBody>
        </Table>
      </TableContainer>
        <DragOverlay>
          {activeDragId ? (
            <Box sx={{ px: 1.5, py: 0.5, borderRadius: 1, bgcolor: 'primary.main', color: 'primary.contrastText', fontSize: '0.8rem', fontWeight: 600, boxShadow: 3 }}>
              {allRows.find((r) => r.channelId === activeDragId)?.channelName ?? 'Channel'}
            </Box>
          ) : null}
        </DragOverlay>
      </DndContext>
      <ChannelContextMenu
        menuState={menuState}
        channelId={menuTarget?.channelId ?? null}
        channelName={menuTarget?.channelName ?? null}
        groupIds={channelGroupIds(known, menuTarget?.channelId)}
        state={menuTarget === null ? null : (menuTarget.state === 'UNDEPLOYED' ? null : menuTarget.state)}
        enabled={menuTarget?.enabled}
        onClose={handleClose}
        onSendMessage={onSendMessage}
        onChangeGroup={handleChangeGroup}
        onClone={onClone}
        onDelete={onDelete}
        onExport={onExport}
      />
      <Menu
        open={groupMenuPos !== null}
        onClose={handleGroupMenuClose}
        anchorReference="anchorPosition"
        anchorPosition={groupMenuPos ?? { top: 0, left: 0 }}
        slotProps={{ root: { onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); handleGroupMenuClose(); } } }}
      >
        <MenuItem disabled sx={{ opacity: '1 !important' }}>
          <ListItemText slotProps={{
            primary: { variant: 'subtitle2', sx: { fontWeight: 600 } }
          }}>
            {groupMenuTarget?.groupName}
          </ListItemText>
        </MenuItem>
        <Divider />
        {menuDeploys ? [
          <MenuItem key="deploy" onClick={() => handleGroupBulk('deploy')}>
            <ListItemIcon><CloudUploadIcon fontSize="small" /></ListItemIcon>
            <ListItemText>Deploy all</ListItemText>
          </MenuItem>,
          <MenuItem key="start" onClick={() => handleGroupBulk('start')}>
            <ListItemIcon><PlayArrowIcon fontSize="small" /></ListItemIcon>
            <ListItemText>Start all</ListItemText>
          </MenuItem>,
          <MenuItem key="stop" onClick={() => handleGroupBulk('stop')}>
            <ListItemIcon><StopIcon fontSize="small" /></ListItemIcon>
            <ListItemText>Stop all</ListItemText>
          </MenuItem>,
          <MenuItem key="undeploy" onClick={() => handleGroupBulk('undeploy')}>
            <ListItemIcon><CloudOffIcon fontSize="small" /></ListItemIcon>
            <ListItemText>Undeploy all</ListItemText>
          </MenuItem>,
        ] : null}
        {menuDeploys && mayEditGroups ? <Divider /> : null}
        {mayEditGroups ? [
          <MenuItem key="edit" onClick={handleEditOpen}>
            <ListItemIcon><EditIcon fontSize="small" /></ListItemIcon>
            <ListItemText>Edit</ListItemText>
          </MenuItem>,
          <MenuItem
            key="delete"
            onClick={handleDeleteOpen}
            disabled={
              (groupMenuTarget?.channels.length ?? 0) > 0 ||
              menuMemberCount !== 0 ||
              groupMenuTarget?.groupName === DEFAULT_GROUP_NAME
            }
          >
            <ListItemIcon><DeleteIcon fontSize="small" color="error" /></ListItemIcon>
            <ListItemText
              slotProps={{ primary: { color: 'error' } }}
              secondary={keepsGroup(groupMenuTarget?.groupName, menuMemberCount)}
            >
              Delete
            </ListItemText>
          </MenuItem>,
        ] : null}
      </Menu>
      {editTarget ? (
        <EditGroupDialog group={editTarget} onClose={() => { setEditTarget(null); }} />
      ) : null}
      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete Group"
        message={deleteGroupMessage(deleteTarget?.groupName ?? '', memberCountOf(deleteTarget))}
        confirmLabel="Delete"
        severity="error"
        isPending={deleteGroup.isPending}
        onConfirm={handleDeleteConfirm}
        onCancel={() => { setDeleteTarget(null); }}
      />
      {assignGroupTarget ? (
        <AssignGroupDialog
          open
          onClose={() => { setAssignGroupTarget(null); }}
          channelId={assignGroupTarget.channelId}
          movingTo={assignGroupTarget.movingTo}
        />
      ) : null}
    </Paper>
  );
}
