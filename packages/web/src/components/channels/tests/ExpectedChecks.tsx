import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import DeleteIcon from '@mui/icons-material/Delete';
import type { TestDifference } from '@galvanigraph/core-models';
import { humanize } from '../../../lib/format.js';
import { toLf } from '../../../lib/line-ends.js';
import { canExpect, checkLabel, choicesFor, withoutCheck, withValue, type TestCheck } from '../../../lib/test-case-form.js';
import { FONT_FAMILY_MONO } from '../../../styles/tokens.js';
import { StatusDot } from '../../common/StatusChip.js';
import { CodeDiffEditor } from '../../editors/CodeDiffEditor.js';
import { CaseText, textLanguage } from './CaseText.js';
import { destinationName, type TestedChannelDestination } from './tested-channel.js';

const LONG: ReadonlySet<string> = new Set(['content', 'response', 'reply.response']);

const hasLineEnd = (value: unknown): boolean => typeof value === 'string' && /[\r\n]/.test(value);

/** Text in quotes, so that a space at its end and a number are told from it. */
function shown(value: unknown): string {
  return value === null || value === undefined ? 'nothing' : JSON.stringify(value);
}

function cameOut({ what, expected, actual }: TestDifference): string {
  if (typeof actual === 'string' && choicesFor(what) !== null) return humanize(actual);
  const isOtherType = typeof expected === 'string' && (typeof actual === 'number' || typeof actual === 'boolean');
  return isOtherType ? `${shown(actual)}, which is a ${typeof actual} and not text` : shown(actual);
}

const MONO = { fontFamily: FONT_FAMILY_MONO, fontSize: 12.5, overflowWrap: 'anywhere' } as const;

const END_NAMES: Readonly<Record<string, string>> = { '\r': 'CR', '\n': 'LF', '\r\n': 'CRLF' };

function endsOf(text: string): string {
  const ends = [...new Set(text.match(/\r\n|\r|\n/g))].map((end) => END_NAMES[end] ?? end);
  return ends.length === 0 ? 'no line end' : ends.join(' and ');
}

/** An editor shows every line end alike. */
function LineEndNote({ expected, actual }: { readonly expected: string; readonly actual: string }): ReactNode {
  if (toLf(expected) !== toLf(actual)) return null;
  return <Typography variant="body2" sx={{ mt: 0.5 }}>Only the line ends differ: expected {endsOf(expected)}, came out {endsOf(actual)}.</Typography>;
}

interface ValueProps {
  readonly label: string;
  readonly check: TestCheck;
  readonly difference: TestDifference | undefined;
  readonly onChange: (value: unknown) => void;
}

function CameOut({ difference }: { readonly difference: TestDifference | undefined }): ReactNode {
  return difference === undefined ? null : <Typography variant="body2" sx={{ ...MONO, mt: 0.5 }}>Came out: {cameOut(difference)}</Typography>;
}

interface LongValueProps extends ValueProps {
  readonly check: TestCheck & { readonly value: string };
  readonly isEditing: boolean;
  readonly onEdit: (isEditing: boolean) => void;
}

function LongValue({ label, check, difference, onChange, isEditing, onEdit }: LongValueProps): ReactNode {
  const { value } = check;
  const actual = difference?.actual;
  const isDiff = typeof actual === 'string' && !isEditing;
  return (
    <>
      {isDiff ? (
        <>
          <CodeDiffEditor
            label={`${label}, expected and came out`} originalLabel="− Expected" modifiedLabel="+ Came out"
            original={value} modified={actual} language={textLanguage(value)} height="200px"
          />
          <LineEndNote expected={value} actual={actual} />
        </>
      ) : null}
      {isEditing ? <CaseText label={label} showLabel={false} value={value} onChange={onChange} /> : null}
      {!isDiff && !isEditing ? <Typography variant="body2" noWrap sx={{ ...MONO, overflow: 'hidden' }}>{value === '' ? 'empty' : value}</Typography> : null}
      {typeof actual === 'string' ? null : <CameOut difference={difference} />}
      <Button size="small" onClick={() => { onEdit(!isEditing); }} aria-label={`${isEditing ? 'Done with' : 'Edit'} ${label}`}>{isEditing ? 'Done' : 'Edit'}</Button>
    </>
  );
}

function Value(props: ValueProps): ReactNode {
  const { label, check, difference, onChange } = props;
  const { what, value } = check;
  // Here, so that a text that loses its last line end stays in the editor it is typed in.
  const [isEditing, setEditing] = useState(false);
  // A field of one line drops the line ends of its text.
  const isLong = isEditing || LONG.has(what) || hasLineEnd(value) || hasLineEnd(difference?.actual);
  if (typeof value === 'string' && isLong) return <LongValue {...props} check={{ ...check, value }} isEditing={isEditing} onEdit={setEditing} />;
  const choices = choicesFor(what);
  return (
    <>
      {typeof value === 'string' ? (
        <TextField
          size="small" fullWidth select={choices !== null} value={value} onChange={(e) => { onChange(e.target.value); }}
          slotProps={{ htmlInput: { 'aria-label': label } }}
        >
          {choices?.map((choice) => <MenuItem key={choice} value={choice}>{humanize(choice)}</MenuItem>)}
        </TextField>
      ) : <Typography variant="body2" sx={MONO}>{shown(value)}</Typography>}
      <CameOut difference={difference} />
    </>
  );
}

interface ExpectedChecksProps {
  readonly destinations: readonly TestedChannelDestination[];
  readonly checks: readonly TestCheck[];
  /** Null before the case has run. */
  readonly found: readonly TestDifference[] | null;
  readonly onChange: (checks: readonly TestCheck[]) => void;
}

/** The difference that a check is in. One of a whole destination, or of all its variables, has no value to take over. */
function differenceOf(found: readonly TestDifference[], { metaDataId, what }: TestCheck): TestDifference | undefined {
  return found.find((d) => d.metaDataId === metaDataId && (d.what === what || d.what === 'destination' || (d.what === 'variables' && what.startsWith('variables.'))));
}

function CheckRow({ check, name, found, checks, onChange }: Omit<ExpectedChecksProps, 'destinations'> & { readonly check: TestCheck; readonly name: string }): ReactNode {
  const difference = found === null ? undefined : differenceOf(found, check);
  const label = `${name}: ${checkLabel(check.what)}`;
  const differs = difference !== undefined;
  return (
    <Box role="group" aria-label={label} sx={{ py: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', minHeight: 34 }}>
        {found === null ? null : <StatusDot level={differs ? 'critical' : 'healthy'} />}
        <Typography variant="body2" sx={{ fontWeight: 600 }}>{checkLabel(check.what)}</Typography>
        {found === null ? null : <Typography variant="body2" sx={{ color: 'text.secondary' }}>{differs ? 'differs' : 'same'}</Typography>}
        <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center' }}>
          {difference?.what === check.what && canExpect(difference) ? (
            <Button size="small" aria-label={`Expect the new value of ${label}`} onClick={() => { onChange(withValue(checks, check, difference.actual)); }}>Expect the new value</Button>
          ) : null}
          <Tooltip title="Do not check this">
            <IconButton size="small" aria-label={`Do not check ${label}`} onClick={() => { onChange(withoutCheck(checks, check)); }}><DeleteIcon fontSize="small" /></IconButton>
          </Tooltip>
        </Box>
      </Box>
      <Value label={label} check={check} difference={difference} onChange={(value) => { onChange(withValue(checks, check, value)); }} />
    </Box>
  );
}

export function ExpectedChecks({ destinations, checks, found, onChange }: ExpectedChecksProps): ReactNode {
  const places = [...new Set(checks.map((c) => c.metaDataId))];
  return (
    <>
      {places.map((metaDataId) => {
        const name = metaDataId === null ? 'The channel' : destinationName(destinations, metaDataId);
        return (
          <Box key={metaDataId ?? 'channel'} sx={{ pt: 1, mb: 1, borderTop: 1, borderColor: 'divider' }}>
            <Typography variant="subtitle2" component="h4">{name}</Typography>
            {checks.filter((c) => c.metaDataId === metaDataId).map((check) => (
              <CheckRow key={check.what} check={check} name={name} checks={checks} found={found} onChange={onChange} />
            ))}
          </Box>
        );
      })}
    </>
  );
}
