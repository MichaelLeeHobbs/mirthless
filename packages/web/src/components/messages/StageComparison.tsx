import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import { alpha, type Theme } from '@mui/material/styles';
import { plural } from '../../lib/format.js';
import { compareHl7, type Hl7Change } from '../../lib/hl7-compare.js';
import { isHl7 } from '../../lib/hl7-view.js';
import { toLf } from '../../lib/line-ends.js';
import { laidOut, showControls } from '../../lib/stored-text.js';
import { splitAtDifference, type SplitText } from '../../lib/text-difference.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';
import { LoadingBlock } from '../common/states/LoadingState.js';
import { Hl7ViewToggle, type Hl7View } from './Hl7Content.js';
import { cut, LongText } from './LongText.js';

// The editor is large, and most readers of a message never compare a text.
const CodeDiffEditor = lazy(async () => ({ default: (await import('../editors/CodeDiffEditor.js')).CodeDiffEditor }));

export interface ComparedStage {
  readonly label: string;
  readonly content: string;
}

interface Compared {
  readonly before: ComparedStage;
  readonly after: ComparedStage;
}

const readable = (text: string): string => showControls(toLf(text));

/** So much of what both values have is shown beside what differs. */
const CONTEXT = 120;

const leftOut = (length: number): ReactNode => <span className="quiet">{` … ${length.toLocaleString('en-US')} characters that are the same … `}</span>;

const endOf = (text: string): string => text.slice(/^[\uDC00-\uDFFF]/.test(text.slice(-CONTEXT)) ? -CONTEXT - 1 : -CONTEXT);

function Value({ text }: { readonly text: SplitText }): ReactNode {
  const { start, differs, end } = text;
  if (start + differs + end === '') return <span className="quiet">empty</span>;
  return (
    <>
      {start.length > CONTEXT * 2 ? <>{leftOut(start.length - CONTEXT)}{readable(endOf(start))}</> : readable(start)}
      {differs === '' ? null : <mark><LongText text={differs} show={readable} /></mark>}
      {end.length > CONTEXT * 2 ? <>{readable(cut(end, CONTEXT))}{leftOut(end.length - CONTEXT)}</> : readable(end)}
    </>
  );
}

/** A value in one text. A segment that only one of them has is one line, whole. */
function Side({ change, text, label }: { readonly change: Hl7Change; readonly text: SplitText | null; readonly label: string }): ReactNode {
  const own = text === null ? <span className="quiet">not there</span>
    : change.before === null || change.after === null ? <LongText text={text.differs} show={readable} start={400} />
      : <Value text={text} />;
  return <td><span className="side">{label}</span>{own}</td>;
}

const NOTHING: SplitText = { start: '', differs: '', end: '' };

function ChangeRow({ change, before, after }: { readonly change: Hl7Change; readonly before: string; readonly after: string }): ReactNode {
  const [old, now] = useMemo(() => {
    if (change.before === null) return [null, { ...NOTHING, differs: change.after ?? '' }];
    if (change.after === null) return [{ ...NOTHING, differs: change.before }, null];
    return splitAtDifference(change.before, change.after);
  }, [change]);
  return (
    <tr>
      <th scope="row">
        {change.path ?? 'Line'}
        {change.was === null ? null : <span className="was">{`${change.was} in ${before}`}</span>}
        <span className="name">{change.name}</span>
      </th>
      <Side change={change} text={old} label={before} />
      <Side change={change} text={now} label={after} />
    </tr>
  );
}

const TABLE_SX = {
  borderRadius: 1, bgcolor: 'action.hover', overflow: 'auto', maxHeight: '60vh', fontSize: '0.8125rem',
  '& table': { width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse' },
  '& thead': { display: { xs: 'none', sm: 'table-header-group' } },
  '& thead th': { position: 'sticky', top: 0, zIndex: 1, bgcolor: 'background.paper', fontWeight: 600 },
  '& th, & td': { verticalAlign: 'top', textAlign: 'left', py: 0.75, px: 1.5, lineHeight: 1.6, overflowWrap: 'anywhere' },
  '& tbody th': { fontWeight: 400, fontFamily: FONT_FAMILY_MONO },
  '& td': { whiteSpace: 'pre-wrap', fontFamily: FONT_FAMILY_MONO },
  '& tr': { borderBottom: 1, borderColor: 'divider' },
  // On a phone the two values stand under each other, each with the name of its stage.
  '& tbody tr, & tbody th, & tbody td': { display: { xs: 'block', sm: 'revert' } },
  '& .side': { display: { xs: 'block', sm: 'none' } },
  '& .name, & .was': { display: 'block' },
  '& .side, & .name, & .was, & .quiet': { color: 'text.secondary', fontSize: '0.75rem', fontFamily: (t: Theme) => t.typography.fontFamily },
  '& mark': { bgcolor: (t: Theme) => alpha(t.palette.warning.main, 0.35), color: 'inherit', borderRadius: 0.5 },
} as const;

const ROWS_STEP = 200;

function FieldChanges({ changes, before, after }: Compared & { readonly changes: readonly Hl7Change[] }): ReactNode {
  const [shown, setShown] = useState(ROWS_STEP);
  const left = changes.length - shown;
  return (
    <Box>
      <Typography role="status" variant="body2" sx={{ mb: 1 }}>
        {changes.length > 0 ? plural(changes.length, 'difference')
          : before.content === after.content ? 'The two are the same, character for character.'
            : 'Every field has the same value. The texts differ only in how they are written, such as line ends, separators or empty fields.'}
      </Typography>
      {changes.length === 0 ? null : (
        <Box sx={TABLE_SX} role="group" tabIndex={0} aria-label="Changed fields">
          <table aria-label={`${before.label} compared with ${after.label}`}>
            <thead><tr><th scope="col" style={{ width: 220 }}>Field</th><th scope="col">{before.label}</th><th scope="col">{after.label}</th></tr></thead>
            <tbody>{changes.slice(0, shown).map((change, i) => <ChangeRow key={i} change={change} before={before.label} after={after.label} />)}</tbody>
          </table>
          {left > 0 ? <Button size="small" sx={{ m: 1 }} onClick={() => { setShown(shown + ROWS_STEP); }}>{`Show more: ${plural(left, 'difference')} left`}</Button> : null}
        </Box>
      )}
    </Box>
  );
}

/** Of a longer line, the editor shows only the start. */
const EDITOR_LINE = 10_000;

/** XML is mostly stored as one line. */
const inLines = (text: string): string => toLf(text.trimStart().startsWith('<') ? text.replaceAll('><', '>\n<') : laidOut(text));

/** Why two texts have no difference to show, or null when they have one. */
function whyAlike(before: string, after: string): string | null {
  if (before === after) return 'The two are the same, character for character.';
  const [old, now] = [inLines(before), inLines(after)];
  if (old === now) return 'The two differ only in line ends or in the spacing of their layout.';
  return showControls(old) === showControls(now) ? 'The two differ only in characters that are not seen: one has such a character where the other has the sign that stands for it here.' : null;
}

function TextChanges({ before, after }: Compared): ReactNode {
  const old = useMemo(() => showControls(inLines(before.content)), [before.content]);
  const now = useMemo(() => showControls(inLines(after.content)), [after.content]);
  const alike = useMemo(() => whyAlike(before.content, after.content), [before.content, after.content]);
  if (alike !== null) return <Typography role="status" variant="body2">{alike}</Typography>;
  const isCut = [old, now].some((text) => text.split('\n').some((line) => line.length > EDITOR_LINE));
  return (
    <Suspense fallback={<LoadingBlock />}>
      {isCut ? <Typography variant="body2" sx={{ mb: 1 }}>Of a line with more than 10,000 characters, only the start is shown. A change after that is counted but not seen.</Typography> : null}
      <CodeDiffEditor label={`${before.label} compared with ${after.label}`} originalLabel={before.label} modifiedLabel={after.label}
        original={old} modified={now} language={isHl7(before.content) && isHl7(after.content) ? 'hl7' : 'plaintext'} height="50vh" />
    </Suspense>
  );
}

interface StageComparisonProps extends Compared {
  readonly view: Hl7View;
  readonly onViewChange: (view: Hl7View) => void;
}

/** Two stored stages of a message: HL7 v2 by field, and anything else line by line. */
export function StageComparison({ before, after, view, onViewChange }: StageComparisonProps): ReactNode {
  const changes = useMemo(() => compareHl7(before.content, after.content), [before.content, after.content]);
  return (
    <Box>
      {changes === null ? null : <Box sx={{ mb: 1 }}><Hl7ViewToggle view={view} onViewChange={onViewChange} /></Box>}
      {changes === null && isHl7(before.content) && isHl7(after.content) ? (
        <Alert severity="info" sx={{ mb: 1 }}>
          Compared as text. A batch, a message whose fields cannot be told apart, or one with too many changed segments cannot be compared field by field.
        </Alert>
      ) : null}
      {changes !== null && view.as === 'fields'
        ? <FieldChanges changes={changes} before={before} after={after} />
        : <TextChanges before={before} after={after} />}
    </Box>
  );
}
