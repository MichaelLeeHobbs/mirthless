import { memo, useMemo, useState, type ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import { outlineHl7, readablePieces, type Hl7OutlineMessage, type Hl7OutlineSegment, type Hl7Piece } from '@galvanigraph/core-util';
import { useCopyText } from '../../hooks/use-copy-text.js';
import { plural } from '../../lib/format.js';
import {
  matchersFor, namedRows, readingOf, readText, segmentTitle, visibleRows,
  type Hl7Reading, type NamedRow, type RowMatcher,
} from '../../lib/hl7-view.js';
import { toLf } from '../../lib/line-ends.js';
import { showControls } from '../../lib/stored-text.js';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';
import { ContentViewer } from './ContentViewer.js';
import { LongText } from './LongText.js';

const ROWS_STEP = 200;
const SEGMENTS_STEP = 100;
/** Its values follow in rows of their own. */
const WHOLE_START = 200;

const readable = (text: string): string => showControls(toLf(text));

function Piece({ piece }: { readonly piece: Hl7Piece }): ReactNode {
  if (piece.kind === 'text') return <LongText text={piece.text} show={readable} />;
  return <><span className="formatting">{piece.meaning}</span>{'\n'.repeat(piece.lineBreaks)}</>;
}

function Value({ row, reading }: { readonly row: NamedRow; readonly reading: Hl7Reading }): ReactNode {
  if (row.value === '') return <span className="quiet">empty</span>;
  if (row.whole) return <span className="quiet"><LongText text={row.value} show={readable} start={WHOLE_START} /></span>;
  const pieces = readablePieces(row.value, reading.encoding, reading.charset, reading.codePoints);
  const isAsSent = pieces.length === 1 && pieces[0]!.kind === 'text' && pieces[0]!.text === row.value;
  return (
    <>
      {pieces.map((piece, i) => <Piece key={i} piece={piece} />)}
      {isAsSent ? null : <span className="sent"><span className="label">as sent</span> <LongText text={row.value} show={readable} /></span>}
    </>
  );
}

const INDENT = { field: 0, repetition: 1, component: 1, subComponent: 2 } as const;

/** A component of a repeated field stands one step below its repetition. */
function indentOf(row: NamedRow): number {
  return INDENT[row.level] + (row.level !== 'repetition' && row.component !== null && /\.\d+\[\d+\]/.test(row.path ?? '') ? 1 : 0);
}

const Row = memo(function Row({ row, reading }: { readonly row: NamedRow; readonly reading: Hl7Reading }): ReactNode {
  const copy = useCopyText();
  const { path } = row;
  return (
    <tr>
      <th scope="row" style={{ paddingLeft: `${String(indentOf(row) * 12 + 12)}px` }}>
        {path === null
          ? <span className="quiet">{String(row.field)}</span>
          : <button type="button" title="Copy path" aria-label={`Copy path ${path}`} onClick={() => { copy(path, path); }}>{path}</button>}
      </th>
      <td className="name">{row.name}</td>
      <td className="value"><Value row={row} reading={reading} /></td>
      <td className="copy">
        {row.value === '' ? null : (
          <IconButton size="small" title="Copy value" aria-label={`Copy value of ${path ?? `field ${String(row.field)}`}`}
            onClick={() => { copy(row.whole ? row.value : readText(row.value, reading), `Value of ${path ?? `field ${String(row.field)}`}`); }}>
            <ContentCopyIcon sx={{ fontSize: 14 }} />
          </IconButton>
        )}
      </td>
    </tr>
  );
});

interface ShownSegment {
  readonly segment: Hl7OutlineSegment;
  readonly rows: readonly NamedRow[];
}

function Segment({ segment, rows, reading }: ShownSegment & { readonly reading: Hl7Reading }): ReactNode {
  const [shown, setShown] = useState(ROWS_STEP);
  const title = segmentTitle(segment.name);
  const label = segment.path ?? 'Line that is not a segment';
  const left = rows.length - shown;
  return (
    <Box component="section" aria-label={title === '' ? label : `${label} ${title}`}>
      <Typography component="h4" className="segment"><b>{label}</b>{title === '' ? null : <span>{title}</span>}</Typography>
      {segment.path === null ? <Typography component="p" className="line"><LongText text={segment.text} show={readable} /></Typography> : (
        <table aria-label={`Fields of ${label}`}>
          <tbody>{rows.slice(0, shown).map((row, i) => <Row key={row.path ?? i} row={row} reading={reading} />)}</tbody>
        </table>
      )}
      {left > 0 && segment.path !== null ? <Button size="small" onClick={() => { setShown(shown + ROWS_STEP); }}>{`Show more: ${plural(left, 'row')} left`}</Button> : null}
    </Box>
  );
}

interface ShownMessage {
  readonly message: Hl7OutlineMessage;
  readonly reading: Hl7Reading | null;
  readonly number: number;
  readonly segments: readonly ShownSegment[];
}

type RowsOf = (segment: Hl7OutlineSegment, reading: Hl7Reading) => readonly NamedRow[];

/** Splits a segment into its rows once, when it is first shown or searched. */
function rowCache(): RowsOf {
  const known = new Map<Hl7OutlineSegment, readonly NamedRow[]>();
  return (segment, reading) => {
    const rows = known.get(segment) ?? namedRows(segment, reading.encoding);
    known.set(segment, rows);
    return rows;
  };
}

interface Shown {
  readonly messages: readonly ShownMessage[];
  readonly hasMore: boolean;
}

interface Looking {
  readonly rowsOf: RowsOf;
  readonly matcher: RowMatcher | undefined;
  readonly showEmpty: boolean;
  readonly limit: number;
}

/** Reads segments up to the limit, so that a long message or batch opens as fast as a short one. */
function takeShown(messages: readonly Omit<ShownMessage, 'segments'>[], { rowsOf, matcher, showEmpty, limit }: Looking): Shown {
  const shown: ShownMessage[] = [];
  let taken = 0;
  for (const message of messages) {
    const segments: ShownSegment[] = [];
    for (const segment of message.reading === null ? [] : message.message.segments) {
      const rows = visibleRows(rowsOf(segment, message.reading!), message.reading!, matcher, showEmpty);
      if (matcher !== undefined && rows.length === 0) continue;
      if (taken === limit) return { messages: segments.length > 0 ? [...shown, { ...message, segments }] : shown, hasMore: true };
      taken += 1;
      segments.push({ segment, rows });
    }
    if (segments.length > 0 || (matcher === undefined && message.reading === null)) shown.push({ ...message, segments });
  }
  return { messages: shown, hasMore: false };
}

function Message({ shown, total }: { readonly shown: ShownMessage; readonly total: number }): ReactNode {
  return (
    <>
      {total > 1 ? <Typography component="h3" variant="subtitle2" sx={{ px: 1.5, pt: 1.5, pb: 0.5 }}>{`Message ${String(shown.number)} of ${String(total)}`}</Typography> : null}
      {shown.reading === null ? (
        <Box sx={{ p: 1.5 }}>
          <Alert severity="warning" sx={{ mb: 1 }}>{`Its fields cannot be told apart, so it is shown as text. ${shown.message.problem ?? ''}`}</Alert>
          <ContentViewer content={shown.message.text} showLineEnds />
        </Box>
      ) : shown.segments.map((s, i) => <Segment key={i} segment={s.segment} rows={s.rows} reading={shown.reading!} />)}
    </>
  );
}

const FIELDS_SX = {
  borderRadius: 1, bgcolor: 'action.hover', overflow: 'auto', maxHeight: '60vh', fontSize: '0.8125rem', pb: 1,
  '& .segment': {
    position: 'sticky', top: 0, zIndex: 1, display: 'flex', gap: 1, px: 1.5, py: 0.5, fontSize: '0.8125rem',
    bgcolor: 'background.paper', borderBlock: 1, borderColor: 'divider',
    '& b': { fontFamily: FONT_FAMILY_MONO, fontWeight: 600 }, '& span': { color: 'text.secondary' },
  },
  '& .line': { m: 0, px: 1.5, py: 0.5, fontSize: 'inherit', fontFamily: FONT_FAMILY_MONO, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  '& table': { width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse' },
  '& th, & td': { verticalAlign: 'top', textAlign: 'left', py: 0.25, px: 0.5, lineHeight: 1.6 },
  // On a phone the name stands above the value, which then has the width for a date or an identifier.
  '& tr': { display: { xs: 'grid', sm: 'table-row' }, gridTemplate: '"path name copy" auto "path value copy" auto / 122px 1fr 34px' },
  '& tr:hover': { bgcolor: 'action.hover' },
  '& th': { gridArea: 'path', width: { sm: 170 }, fontWeight: 400, fontFamily: FONT_FAMILY_MONO },
  '& th button': {
    all: 'unset', cursor: 'pointer', borderRadius: 0.5, color: 'primary.main', overflowWrap: 'anywhere',
    '&:hover': { textDecoration: 'underline' }, '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 },
  },
  '& .name': { gridArea: 'name', width: { sm: 260 }, color: 'text.secondary', overflowWrap: 'anywhere' },
  '& .value': { gridArea: 'value', fontFamily: FONT_FAMILY_MONO, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  '& .copy': { gridArea: 'copy', width: 34, py: 0, '& button': { p: 0.5 } },
  '& .quiet, & .sent, & .label': { color: 'text.secondary' },
  '& .sent': { display: 'block', fontSize: '0.75rem' },
  '& .label, & .formatting': { fontFamily: (t: { typography: { fontFamily?: string } }) => t.typography.fontFamily },
  '& .formatting': { display: 'inline-block', fontSize: '0.6875rem', lineHeight: 1.4, color: 'text.secondary', border: 1, borderColor: 'divider', borderRadius: 0.5, px: 0.5, mx: 0.25 },
} as const;

interface Hl7FieldsProps {
  readonly content: string;
  readonly find: string;
  readonly showEmpty: boolean;
  /** The channel's setting for a sender that writes hex escapes as code points (D-392). */
  readonly codePoints: boolean;
}

export function Hl7Fields({ content, find, showEmpty, codePoints }: Hl7FieldsProps): ReactNode {
  const [limit, setLimit] = useState(SEGMENTS_STEP);
  const outline = useMemo(() => {
    const { envelope, messages } = outlineHl7(content);
    return { envelope, rowsOf: rowCache(), messages: messages.map((message, i) => ({ message, reading: readingOf(message, codePoints), number: i + 1 })) };
  }, [content, codePoints]);
  const { messages, hasMore } = useMemo(() => {
    const look = (matcher: RowMatcher | undefined): Shown => takeShown(outline.messages, { rowsOf: outline.rowsOf, matcher, showEmpty, limit });
    const [first, second] = matchersFor(find);
    const found = look(first);
    return found.messages.length === 0 && second !== undefined ? look(second) : found;
  }, [outline, find, showEmpty, limit]);
  const isSearching = find.trim() !== '';

  return (
    <Box role="group" tabIndex={0} aria-label="HL7 fields" sx={FIELDS_SX}>
      {isSearching && messages.length === 0 ? (
        <Typography role="status" variant="body2" sx={{ p: 1.5 }}>{`Nothing in this message matches "${find.trim()}".`}</Typography>
      ) : null}
      {isSearching ? null : outline.envelope.map((line, i) => <Typography key={i} component="p" className="line">{readable(line)}</Typography>)}
      {messages.map((m) => <Message key={m.number} shown={m} total={outline.messages.length} />)}
      {hasMore ? <Button size="small" sx={{ m: 1 }} onClick={() => { setLimit(limit + SEGMENTS_STEP); }}>{`Show ${String(SEGMENTS_STEP)} more segments`}</Button> : null}
    </Box>
  );
}
