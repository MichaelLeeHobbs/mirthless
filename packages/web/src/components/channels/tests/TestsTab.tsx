import { useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import ScienceOutlinedIcon from '@mui/icons-material/ScienceOutlined';
import type { TestCaseRun, TestCaseSummary, TestChannelVersion } from '@galvanigraph/core-models';
import { useDeleteTestCase, useRunTestCases, useTestCase, useTestCases } from '../../../hooks/use-channel-tests.js';
import { formatTimestamp, humanize, plural } from '../../../lib/format.js';
import { HIDE_ON_PHONE } from '../../../lib/responsive.js';
import { testVerdictLevel } from '../../../lib/status.js';
import { ConfirmDialog } from '../../common/ConfirmDialog.js';
import { StatusChip } from '../../common/StatusChip.js';
import { EmptyState } from '../../common/states/EmptyState.js';
import { ErrorState } from '../../common/states/ErrorState.js';
import { LoadingBlock, TableSkeleton } from '../../common/states/LoadingState.js';
import { CompareMessages } from './CompareMessages.js';
import { TestCaseEditor } from './TestCaseEditor.js';
import { whatDiffers, type TestedChannel } from './tested-channel.js';

/** By the id of the case. */
type Runs = ReadonlyMap<string, TestCaseRun>;

interface CaseListProps {
  readonly channel: TestedChannel;
  readonly runs: Runs;
  readonly run: ReturnType<typeof useRunTestCases>;
  /** Runs those, or all of them. */
  readonly onRun: (ids?: readonly string[]) => void;
  /** Null: a new one. */
  readonly onOpen: (id: string | null) => void;
}

function RunSummary({ channel, run }: { readonly channel: TestedChannel; readonly run: TestCaseRun | undefined }): ReactNode {
  if (run === undefined) return <Typography variant="body2" sx={{ color: 'text.secondary' }}>Not run yet</Typography>;
  const detail = [
    whatDiffers(channel.destinations, run.differences),
    run.missing > 0 ? `Lacks ${plural(run.missing, 'thing')} that the channel asks for` : '',
    run.error ?? '',
  ].filter((part) => part !== '').join('. ');
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      <StatusChip label={humanize(run.verdict)} level={testVerdictLevel(run.verdict)} />
      <Typography variant="body2" sx={{ color: 'text.secondary', overflowWrap: 'anywhere', minWidth: 0 }}>{detail}</Typography>
    </Box>
  );
}

interface CaseRowProps {
  readonly channel: TestedChannel;
  readonly one: TestCaseSummary;
  readonly run: TestCaseRun | undefined;
  readonly isBusy: boolean;
  readonly onOpen: () => void;
  readonly onDelete: () => void;
}

function CaseRow({ channel, one, run, isBusy, onOpen, onDelete }: CaseRowProps): ReactNode {
  return (
    <TableRow hover>
      <TableCell sx={{ overflowWrap: 'anywhere' }}>
        <Link component="button" type="button" onClick={onOpen} sx={{ fontWeight: 600, textAlign: 'left' }}>{one.name}</Link>
        {one.description === '' ? null : <Typography variant="body2" sx={{ color: 'text.secondary' }}>{one.description}</Typography>}
      </TableCell>
      <TableCell><RunSummary channel={channel} run={run} /></TableCell>
      <TableCell sx={{ ...HIDE_ON_PHONE, whiteSpace: 'nowrap' }}>{formatTimestamp(one.updatedAt)}</TableCell>
      <TableCell align="right">
        <Tooltip title={channel.writeRefusal === '' ? 'Delete' : channel.writeRefusal}>
          <span><IconButton size="small" aria-label={`Delete ${one.name}`} disabled={isBusy || channel.writeRefusal !== ''} onClick={onDelete}><DeleteIcon fontSize="small" /></IconButton></span>
        </Tooltip>
      </TableCell>
    </TableRow>
  );
}

function CaseList({ channel, runs: allRuns, run, onRun, onOpen }: CaseListProps): ReactNode {
  const { data: cases, error, refetch } = useTestCases(channel.id);
  const remove = useDeleteTestCase(channel.id);
  const [deleting, setDeleting] = useState<TestCaseSummary | null>(null);

  // A run and a delete wait for each other: `reset` would drop the answer of the other one.
  const isBusy = run.isPending || remove.isPending;
  const start = (ids?: readonly string[]): void => { remove.reset(); onRun(ids); };
  // What came out of a case before somebody changed it says nothing of it now.
  const runs = new Map((cases ?? []).flatMap((c) => { const last = allRuns.get(c.id); return last?.revision === c.revision ? [[c.id, last] as const] : []; }));
  const newButton = (
    <Tooltip title={channel.writeRefusal}>
      <span><Button size="small" variant="outlined" startIcon={<AddIcon />} disabled={channel.writeRefusal !== ''} onClick={() => { onOpen(null); }}>New test case</Button></span>
    </Tooltip>
  );
  if (error !== null && cases === undefined) return <ErrorState title="Couldn't load the test cases" error={error} onRetry={() => { void refetch(); }} />;
  if (cases?.length === 0) {
    return (
      <EmptyState
        icon={<ScienceOutlinedIcon />} title="No test cases yet"
        description="A test case is a made-up message and what has to come out for it. Run them all after each change to see that the channel still does what it did."
        action={newButton}
      />
    );
  }
  const notRun = (cases ?? []).filter((c) => runs.get(c.id)?.verdict === 'NOT_RUN').map((c) => c.id);
  const passed = (cases ?? []).filter((c) => runs.get(c.id)?.verdict === 'PASSED').length;
  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 2 }}>
        <Typography variant="body2" role="status" sx={{ flexGrow: 1, fontWeight: 600 }}>
          {runs.size > 0 && cases !== undefined ? `${String(passed)} of ${String(cases.length)} passed` : ''}
        </Typography>
        {notRun.length > 0 ? <Button size="small" disabled={isBusy || channel.runRefusal !== ''} onClick={() => { start(notRun); }}>Run the {String(notRun.length)} that did not run</Button> : null}
        {newButton}
        <Tooltip title={channel.runRefusal}>
          <span>
            <Button size="small" variant="contained" startIcon={run.isPending ? <CircularProgress size={14} color="inherit" /> : <PlayArrowIcon />} disabled={cases === undefined || isBusy || channel.runRefusal !== ''} onClick={() => { start(); }}>Run all</Button>
          </span>
        </Tooltip>
      </Box>
      {run.error !== null ? <ErrorState title="Couldn't run the test cases" error={run.error} sx={{ mb: 2 }} /> : null}
      {remove.error !== null ? <ErrorState title="Couldn't delete the test case" error={remove.error} sx={{ mb: 2 }} /> : null}
      <TableContainer>
        <Table size="small" aria-label="Test cases">
          <TableHead><TableRow><TableCell>Name</TableCell><TableCell>Last run</TableCell><TableCell sx={HIDE_ON_PHONE}>Changed</TableCell><TableCell /></TableRow></TableHead>
          <TableBody>
            {cases === undefined ? <TableSkeleton columns={4} rows={3} /> : cases.map((one) => (
              <CaseRow key={one.id} channel={channel} one={one} run={runs.get(one.id)} isBusy={isBusy} onOpen={() => { onOpen(one.id); }} onDelete={() => { setDeleting(one); }} />
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      <ConfirmDialog
        open={deleting !== null} title="Delete the test case?" message={`"${deleting?.name ?? ''}" is deleted for everyone. This cannot be undone.`}
        confirmLabel="Delete" severity="error" onCancel={() => { setDeleting(null); }}
        onConfirm={() => { if (deleting !== null) { run.reset(); remove.mutate(deleting.id); } setDeleting(null); }}
      />
    </>
  );
}

type EditorProps = Omit<Parameters<typeof TestCaseEditor>[0], 'stored'>;

function StoredCase({ id, ...props }: EditorProps & { readonly id: string }): ReactNode {
  const { data, error, refetch } = useTestCase(props.channel.id, id);
  if (data !== undefined) return <TestCaseEditor {...props} stored={data} />;
  if (error === null) return <LoadingBlock />;
  return (
    <>
      <ErrorState title="Couldn't load the test case" error={error} onRetry={() => { void refetch(); }} />
      <Button size="small" sx={{ mt: 2 }} onClick={props.onClose}>All test cases</Button>
    </>
  );
}

interface TestsTabProps {
  readonly channel: Omit<TestedChannel, 'version'>;
  /** A test runs what is saved, not what is typed. */
  readonly hasUnsavedChanges: boolean;
  readonly onDirtyChange: (isDirty: boolean) => void;
}

const NO_RUNS: Runs = new Map();

export function TestsTab({ channel: saved, hasUnsavedChanges, onDirtyChange }: TestsTabProps): ReactNode {
  const [version, setVersion] = useState<TestChannelVersion>('SAVED');
  const [open, setOpen] = useState<{ readonly id: string | null } | null>(null);
  const [ran, setRan] = useState<{ readonly of: string; readonly runs: Runs }>({ of: '', runs: NO_RUNS });
  const channel: TestedChannel = { ...saved, version };
  // What came out of another revision or version says nothing of this one.
  const of = `${version} ${String(saved.revision)}`;
  const runs = ran.of === of ? ran.runs : NO_RUNS;
  // Here and not in the list, which an open case takes the place of while a run goes on.
  const run = useRunTestCases(saved.id);
  const start = (ids?: readonly string[]): void => {
    run.mutate({ version, ...(ids === undefined ? {} : { ids: [...ids] }) }, {
      onSuccess: ({ cases }) => { setRan({ of, runs: new Map([...(ids === undefined ? [] : runs), ...cases.map((c) => [c.id, c] as const)]) }); },
    });
  };
  const editor = { channel, onDirtyChange, onClose: (): void => { setOpen(null); } };

  return (
    <Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', mb: 2 }}>
        <Typography variant="body2" sx={{ flex: '1 1 260px', color: 'text.secondary' }}>
          A test runs one message through the whole channel, sends it nowhere and stores nothing.
        </Typography>
        <TextField select size="small" label="Test the channel" value={version} disabled={run.isPending} onChange={(e) => { setVersion(e.target.value as TestChannelVersion); }} sx={{ minWidth: 180 }}>
          <MenuItem value="SAVED">As last saved</MenuItem>
          <MenuItem value="DEPLOYED">As deployed</MenuItem>
        </TextField>
      </Box>
      {hasUnsavedChanges ? <Alert severity="info" sx={{ mb: 2 }}>The channel has unsaved changes. A test does not see them until you save the channel.</Alert> : null}
      {open === null ? <CaseList channel={channel} runs={runs} run={run} onRun={start} onOpen={(id) => { setOpen({ id }); }} /> : null}
      {/* Kept while a case is open, so that a comparison goes on. One of another revision says nothing of this one. */}
      <Box hidden={open !== null}><CompareMessages key={saved.revision} channel={channel} /></Box>
      {open !== null && open.id === null ? <TestCaseEditor {...editor} stored={null} /> : null}
      {open !== null && open.id !== null ? <StoredCase {...editor} id={open.id} /> : null}
    </Box>
  );
}
