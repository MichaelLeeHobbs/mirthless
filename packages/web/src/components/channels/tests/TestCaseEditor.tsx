import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import SaveIcon from '@mui/icons-material/Save';
import { TEST_CASE_DESCRIPTION_MAX, TEST_CASE_NAME_MAX, type ChannelTestResult, type TestCaseDetail } from '@galvanigraph/core-models';
import { testDifferences, testVerdict } from '@galvanigraph/core-util';
import { useSaveTestCase, useTryTestCase } from '../../../hooks/use-channel-tests.js';
import { sentDateTimeLocal, toDateTimeLocal } from '../../../lib/datetime-local.js';
import { errorMessage } from '../../../lib/error-message.js';
import { humanize } from '../../../lib/format.js';
import { testVerdictLevel } from '../../../lib/status.js';
import {
  blankTestCase, canExpect, checksOfResult, formOfTestCase, readExpected, readForSave, readTestCase, withMissing, withValue, type TestCaseForm,
} from '../../../lib/test-case-form.js';
import { ConfirmDialog } from '../../common/ConfirmDialog.js';
import { StatusChip } from '../../common/StatusChip.js';
import { GenerateAdtButton } from '../../editors/GenerateAdtButton.js';
import { TextEditor } from '../../editors/TextEditor.js';
import { CameOutOfTest, MissingNote } from './CameOutOfTest.js';
import { CaseText } from './CaseText.js';
import { ExpectedChecks } from './ExpectedChecks.js';
import { MadeUpDialog } from './MadeUpDialog.js';
import { PartnerAnswers } from './PartnerAnswers.js';
import type { TestedChannel } from './tested-channel.js';

interface TestCaseEditorProps {
  readonly channel: TestedChannel;
  /** Null for a new one. */
  readonly stored: TestCaseDetail | null;
  readonly onClose: () => void;
  readonly onDirtyChange: (isDirty: boolean) => void;
}

/** What a run read: another case, version or revision could come out otherwise. */
function readBy({ input, time, answers, surroundings }: TestCaseForm, { version, revision }: TestedChannel): string {
  return JSON.stringify([version, revision, input, time, answers, surroundings]);
}

function Heading({ children }: { readonly children: ReactNode }): ReactNode {
  return <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 600 }}>{children}</Typography>;
}

interface CaseFieldsProps {
  readonly channel: TestedChannel;
  readonly form: TestCaseForm;
  readonly savedTime: string;
  readonly onChange: (fields: Partial<TestCaseForm>) => void;
}

function CaseFields({ channel, form, savedTime, onChange }: CaseFieldsProps): ReactNode {
  return (
    <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
      <TextField size="small" label="Name" required value={form.name} onChange={(e) => { onChange({ name: e.target.value }); }} slotProps={{ htmlInput: { maxLength: TEST_CASE_NAME_MAX } }} />
      <TextField size="small" label="Description" multiline value={form.description} onChange={(e) => { onChange({ description: e.target.value }); }} slotProps={{ htmlInput: { maxLength: TEST_CASE_DESCRIPTION_MAX } }} />
      <Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
          <Box sx={{ flexGrow: 1 }}><Heading>Message</Heading></Box>
          {channel.isHl7 ? <GenerateAdtButton onGenerated={(input) => { onChange({ input }); }} /> : null}
        </Box>
        <CaseText label="Message that comes in" value={form.input} onChange={(input) => { onChange({ input }); }} height="200px" />
      </Box>
      <TextField
        size="small" type="datetime-local" label="Time" value={toDateTimeLocal(form.time)}
        onChange={(e) => { onChange({ time: sentDateTimeLocal(e.target.value, savedTime) ?? '' }); }}
        helperText="Your local time. The channel's clocks show it and stand still, so the result is the same each time."
        slotProps={{ inputLabel: { shrink: true }, htmlInput: { step: 1 } }}
      />
      <Box>
        <Heading>What the partners answer</Heading>
        <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1.5 }}>A test connects to nothing, so say here what each destination would get back.</Typography>
        <PartnerAnswers destinations={channel.destinations} answers={form.answers} onChange={(answers) => { onChange({ answers }); }} />
      </Box>
      <Box>
        <Heading>What else the channel reads</Heading>
        <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1 }}>
          Map values, and what httpFetch, dbQuery, routeMessage, getResource and collections give its scripts. Run the case to have what is missing added here.
        </Typography>
        <TextEditor label="What else the channel reads" showLabel={false} language="json" height="220px" value={form.surroundings} onChange={(surroundings) => { onChange({ surroundings }); }} />
      </Box>
    </Box>
  );
}

interface OutcomeProps {
  readonly channel: TestedChannel;
  readonly form: TestCaseForm;
  readonly result: ChannelTestResult | null;
  readonly isStale: boolean;
  readonly onChange: (fields: Partial<TestCaseForm>) => void;
}

function Outcome({ channel, form, result, isStale, onChange }: OutcomeProps): ReactNode {
  const { destinations } = channel;
  const { checks } = form;
  // A result of another case or channel says nothing of these: no verdict, and nothing to take over from it.
  const isJudged = result !== null && !isStale;
  const hasRun = isJudged && result.outcome !== 'NOT_RUN';
  const expected = useMemo(() => readExpected(checks), [checks]);
  const found = useMemo(() => (hasRun && expected !== null ? testDifferences(expected, result) : []), [hasRun, expected, result]);
  const changed = found.filter(canExpect);
  const verdict = !isJudged || (expected === null && hasRun) ? null : testVerdict(found, result);
  return (
    <Box role="region" aria-label="Result" sx={{ minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minHeight: 32 }}>
        <Heading>Result</Heading>
        {verdict === null ? null : <StatusChip label={humanize(verdict)} level={testVerdictLevel(verdict)} />}
        {hasRun ? <Typography variant="body2" sx={{ color: 'text.secondary' }}>The message ended as: {humanize(result.outcome)}</Typography> : null}
      </Box>
      {result === null ? <Typography variant="body2" sx={{ color: 'text.secondary', mt: 1 }}>Run the case to see what the channel makes of the message. Nothing is sent or stored.</Typography> : null}
      {isStale ? <Alert severity="info" sx={{ mt: 1 }}>The case or the channel changed after this run. Run it again.</Alert> : null}
      {result !== null && result.error !== null ? <Alert severity="error" sx={{ mt: 1, '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } }}>{result.error}</Alert> : null}
      {hasRun ? <MissingNote missing={result.missing} destinations={destinations} onAdd={() => { onChange(withMissing(form, result.missing)); }} /> : null}

      {hasRun || checks.length > 0 ? (
        <Box sx={{ mt: 3 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 1 }}>
            <Box sx={{ flexGrow: 1 }}><Heading>What has to come out</Heading></Box>
            {changed.length > 1 ? (
              <Button size="small" onClick={() => { onChange({ checks: changed.reduce((all, d) => withValue(all, d, d.actual), checks) }); }}>Expect all {String(changed.length)} new values</Button>
            ) : null}
            {hasRun ? (
              <Button size="small" variant={checks.length === 0 ? 'contained' : 'text'} onClick={() => { onChange({ checks: checksOfResult(result) }); }}>
                {checks.length === 0 ? 'Expect this result' : 'Check everything'}
              </Button>
            ) : null}
          </Box>
          {checks.length === 0
            ? <Typography variant="body2" sx={{ color: 'text.secondary' }}>If the result below is right, expect it. Then take out what you do not want to check.</Typography>
            : <ExpectedChecks destinations={destinations} checks={checks} found={hasRun && expected !== null ? found : null} onChange={(next) => { onChange({ checks: next }); }} />}
        </Box>
      ) : null}

      {result !== null && result.outcome !== 'NOT_RUN' ? (
        <Accordion key={checks.length === 0 ? 'open' : 'closed'} defaultExpanded={checks.length === 0} disableGutters variant="outlined" sx={{ mt: 2 }} slotProps={{ transition: { unmountOnExit: true } }}>
          <AccordionSummary expandIcon={<ExpandMoreIcon />}><Typography sx={{ fontWeight: 600 }}>Everything that came out</Typography></AccordionSummary>
          <AccordionDetails><CameOutOfTest result={result} destinations={destinations} /></AccordionDetails>
        </Accordion>
      ) : null}
    </Box>
  );
}

export function TestCaseEditor({ channel, stored, onClose, onDirtyChange }: TestCaseEditorProps): ReactNode {
  const [saved, setSaved] = useState(stored);
  const [base, setBase] = useState<TestCaseForm>(() => (stored === null ? blankTestCase(new Date()) : formOfTestCase(stored)));
  const [form, setForm] = useState(base);
  const [ran, setRan] = useState<{ readonly result: ChannelTestResult; readonly of: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState<'made-up' | 'discard' | null>(null);
  const attempt = useTryTestCase(channel.id);
  const save = useSaveTestCase(channel.id);

  const isDirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(base), [form, base]);
  useEffect(() => { onDirtyChange(isDirty); }, [isDirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange(false); }, [onDirtyChange]);

  // Over what is there by then: a generated message arrives after more was typed.
  const change = (fields: Partial<TestCaseForm>): void => { setForm((now) => ({ ...now, ...fields })); setProblem(null); };
  // Neither starts while the other is on: `reset` would drop its answer.
  const isBusy = attempt.isPending || save.isPending;
  const clear = (): void => { setProblem(null); attempt.reset(); save.reset(); };

  const run = (): void => {
    clear();
    const read = readTestCase(form);
    if (!read.ok) { setProblem(read.problem); return; }
    const of = readBy(form, channel);
    attempt.mutate({ version: channel.version, case: read.value }, { onSuccess: ({ result }) => { setRan({ result, of }); } });
  };
  const askToSave = (): void => {
    clear();
    const read = readForSave(form);
    if (read.ok) setAsking('made-up'); else setProblem(read.problem);
  };
  const saveIt = (): void => {
    setAsking(null);
    const read = readForSave(form);
    if (!read.ok) return;
    save.mutate({ input: read.value, saved }, {
      onSuccess: (detail) => {
        const now = formOfTestCase(detail);
        setSaved(detail);
        setBase(now);
        // The server fills in what the JSON left out, which is no other case.
        setRan((before) => (before !== null && before.of === readBy(form, channel) ? { ...before, of: readBy(now, channel) } : before));
        setForm((latest) => (latest === form ? now : latest));
      },
    });
  };

  const error = problem ?? (attempt.error ?? save.error ? errorMessage(attempt.error ?? save.error, 'The request failed') : null);
  return (
    <Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 2 }}>
        <Button size="small" startIcon={<ArrowBackIcon />} disabled={save.isPending} onClick={() => { if (isDirty) setAsking('discard'); else onClose(); }}>All test cases</Button>
        <Typography variant="h6" component="h2" sx={{ flexGrow: 1, overflowWrap: 'anywhere', minWidth: 0 }}>{saved?.name ?? 'New test case'}</Typography>
        <Tooltip title={channel.writeRefusal}>
          <span>
            <Button size="small" variant="contained" startIcon={attempt.isPending ? <CircularProgress size={14} color="inherit" /> : <PlayArrowIcon />} disabled={isBusy || channel.writeRefusal !== ''} onClick={run}>Run</Button>
          </span>
        </Tooltip>
        <Tooltip title={channel.writeRefusal}>
          <span>
            <Button size="small" variant="outlined" startIcon={save.isPending ? <CircularProgress size={14} /> : <SaveIcon />} disabled={!isDirty || isBusy || channel.writeRefusal !== ''} onClick={askToSave}>Save test case</Button>
          </span>
        </Tooltip>
      </Box>
      {error !== null ? <Alert severity="error" sx={{ mb: 2, '& .MuiAlert-message': { minWidth: 0, overflowWrap: 'anywhere' } }}>{error}</Alert> : null}
      {/* What was typed during a save would be lost with it. */}
      <Box inert={save.isPending} sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 1fr) minmax(0, 1fr)' }, gap: 3 }}>
        <CaseFields channel={channel} form={form} savedTime={base.time} onChange={change} />
        <Outcome channel={channel} form={form} result={ran?.result ?? null} isStale={ran !== null && ran.of !== readBy(form, channel)} onChange={change} />
      </Box>
      {asking === 'made-up' ? (
        <MadeUpDialog open input={form.input} onConfirm={saveIt} onCancel={() => { setAsking(null); }} />
      ) : null}
      <ConfirmDialog
        open={asking === 'discard'} title="Discard your changes?" message="The changes to this test case are not saved."
        confirmLabel="Discard" cancelLabel="Keep editing" onConfirm={onClose} onCancel={() => { setAsking(null); }}
      />
    </Box>
  );
}
