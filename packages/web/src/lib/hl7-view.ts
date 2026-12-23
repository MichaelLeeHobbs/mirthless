import {
  hexEscapeCharset, outlineRows, unescapeValue,
  type HexEscapeCharset, type Hl7Encoding, type Hl7OutlineMessage, type Hl7OutlineSegment, type Hl7Row,
} from '@galvanigraph/core-util';
import { HL7_COMPONENTS, HL7_FIELDS } from './hl7-names.js';

/** In our own words: the source of the field names has no segment titles for most of these (D-578). */
const SEGMENT_TITLES: Readonly<Record<string, string>> = {
  ADD: 'Continuation', AIG: 'Appointment resource', AIL: 'Appointment location', AIP: 'Appointment staff', AIS: 'Appointment service',
  AL1: 'Allergy', DG1: 'Diagnosis', DSC: 'Continues in another message', ERR: 'Error', EVN: 'Event', FT1: 'Charge or payment', GT1: 'Guarantor',
  IAM: 'Allergy change', IN1: 'Insurance', IN2: 'Insurance, more', IN3: 'Insurance certification', MFE: 'Master file entry',
  MFI: 'Master file', MRG: 'Merged from', MSA: 'Acknowledgment', MSH: 'Message header', NK1: 'Next of kin', NTE: 'Note',
  OBR: 'Order or report', OBX: 'Observation', ORC: 'Order control', PD1: 'Patient, more', PID: 'Patient', PR1: 'Procedure',
  PRT: 'Participant', PV1: 'Visit', PV2: 'Visit, more', QAK: 'Query answer', QPD: 'Query', ROL: 'Role', RXA: 'Medication given',
  RXD: 'Medication dispensed', RXE: 'Medication order, encoded', RXO: 'Medication order', RXR: 'Medication route', SCH: 'Appointment',
  SFT: 'Sending software', SPM: 'Specimen', TQ1: 'Timing', TXA: 'Document', ZDS: 'Study',
};

export function segmentTitle(name: string): string {
  return Object.hasOwn(SEGMENT_TITLES, name) ? SEGMENT_TITLES[name]! : '';
}

export interface NamedRow extends Hl7Row {
  /** Empty where no name is known. */
  readonly name: string;
}

const entry = (names: readonly string[] | undefined, position: number): readonly [name: string, type: string] => {
  const [name = '', type = ''] = (names?.[position - 1] ?? '').split('|');
  return [name, type];
};

/** `valueType` is OBX-2, which says what OBX-5 is made of. */
function rowName(segment: string, row: Hl7Row, valueType: string): string {
  const [field, fieldType] = entry(HL7_FIELDS[segment], row.field);
  if (row.level === 'field') return field;
  if (row.level === 'repetition') return `${field} ${/\[(\d+)\]$/.exec(row.path ?? '')?.[1] ?? ''}`.trim();
  const type = segment === 'OBX' && row.field === 5 ? valueType : fieldType;
  const [component, componentType] = entry(HL7_COMPONENTS[type], row.component ?? 0);
  return row.level === 'component' ? component : entry(HL7_COMPONENTS[componentType], row.subComponent ?? 0)[0];
}

export function namedRows(segment: Hl7OutlineSegment, encoding: Hl7Encoding): NamedRow[] {
  const rows = outlineRows(segment, encoding);
  const valueType = rows.find((r) => r.field === 2)?.value ?? '';
  return rows.map((row) => ({ ...row, name: rowName(segment.name, row, valueType) }));
}

export interface Hl7Reading {
  readonly encoding: Hl7Encoding;
  readonly charset: HexEscapeCharset;
  readonly codePoints: boolean;
}

/** How `getText` reads the values of this message. */
export function readingOf(message: Hl7OutlineMessage, codePoints: boolean): Hl7Reading | null {
  if (message.encoding === null) return null;
  const header = message.segments[0];
  const charset = header === undefined ? undefined : outlineRows(header, message.encoding).find((r) => r.field === 18 && !r.whole)?.value;
  return { encoding: message.encoding, charset: hexEscapeCharset(charset), codePoints };
}

export function readText(value: string, reading: Hl7Reading): string {
  return value.includes(reading.encoding.escapeChar) ? unescapeValue(value, reading.encoding, reading.charset, reading.codePoints) : value;
}

function isBlank(row: Hl7Row, encoding: Hl7Encoding): boolean {
  if (!row.whole) return row.value === '';
  const separators = [encoding.componentSep, encoding.repetitionSep, encoding.subComponentSep];
  for (const char of row.value) if (!separators.includes(char)) return false;
  return true;
}

interface Match {
  readonly row: boolean;
  /** The row is what was asked for, and not only a part of it. */
  readonly itself: boolean;
}

export type RowMatcher = (row: NamedRow, reading: Hl7Reading) => Match;

export interface Finder {
  readonly row: RowMatcher;
  /** For a text that has no fields: a line that is no segment, or one around the messages of a batch. */
  readonly line: (text: string) => boolean;
}

const PATH_QUERY = /^([A-Z][A-Z0-9]{2})(?:\[(\d{1,6})\])?(?:[.-](\d{1,6})(?:\[(\d{1,6})\])?(?:[.-](\d{1,6})(?:[.-](\d{1,6}))?)?)?[.-]?$/i;

const indexPattern = (index: string | undefined): string => {
  if (index === undefined) return '(?:\\[\\d+\\])?';
  // The only OBX is OBX[1] too, but OBX[2] is not.
  return Number(index) === 1 ? '(?:\\[1\\]|(?!\\[))' : `\\[${String(Number(index))}\\]`;
};

/** A script reads the only value of `MSH.10` by `MSH.10.1` too, which is how Mirth writes it. */
const partPattern = (part: string): string => (Number(part) === 1 ? '(?:\\.1)?' : `\\.${String(Number(part))}`);

const repeats = (row: Hl7Row, encoding: Hl7Encoding): boolean => row.level === 'field' && row.whole && row.value.includes(encoding.repetitionSep);

/** Null when the text is not a path. */
function pathMatcher(query: string): RowMatcher | null {
  const [, segment, segmentIndex, field, repetition, ...parts] = PATH_QUERY.exec(query) ?? [];
  if (segment === undefined) return null;
  const given = parts.filter((p) => p !== undefined);
  const start = `^${segment.toUpperCase()}${indexPattern(segmentIndex)}`;
  const upToField = field === undefined ? start : `${start}\\.${String(Number(field))}${indexPattern(repetition)}`;
  const within = new RegExp(`${upToField}${given.map((p) => `\\.${String(Number(p))}`).join('')}(?=[.[]|$)`);
  const exactly = new RegExp(`${upToField}${given.map((p) => `\\.${String(Number(p))}`).join('')}$`);
  const onlyValue = new RegExp(`${upToField}${given.map(partPattern).join('')}$`);
  return (row, reading) => {
    const path = row.path ?? '';
    if (repetition !== undefined && repeats(row, reading.encoding)) return { row: false, itself: false };
    const isOnlyValue = !row.whole && onlyValue.test(path);
    return { row: isOnlyValue || within.test(path), itself: isOnlyValue || (field !== undefined && exactly.test(path)) };
  };
}

/** What a value of more than one part is split by. */
function splitterOf(row: Hl7Row, encoding: Hl7Encoding): string {
  if (repeats(row, encoding)) return encoding.repetitionSep;
  return row.level !== 'component' && row.value.includes(encoding.componentSep) ? encoding.componentSep : encoding.subComponentSep;
}

function textFinder(query: string): Finder {
  const wanted = query.toLowerCase();
  const line = (text: string): boolean => text.toLowerCase().includes(wanted);
  const inValue = (row: NamedRow, reading: Hl7Reading): boolean => {
    // Its parts have rows of their own, but for a text that goes over the end of one.
    if (row.whole) return wanted.includes(splitterOf(row, reading.encoding)) && line(row.value);
    return line(readText(row.value, reading)) || line(row.value);
  };
  return {
    line,
    row: (row, reading) => {
      const inName = line(row.name);
      return { row: inName || inValue(row, reading), itself: inName };
    },
  };
}

/** A path first, then the text of names and values: `SEX` could be either. */
export function findersFor(query: string): readonly Finder[] {
  const text = query.trim();
  if (text === '') return [];
  const byPath = pathMatcher(text);
  return byPath === null ? [textFinder(text)] : [{ row: byPath, line: () => false }, textFinder(text)];
}

const DEPTH = { field: 0, repetition: 1, component: 2, subComponent: 3 } as const;

/** The rows that match, what they are part of and what they are made of. */
function withTheirPlace(rows: readonly NamedRow[], matches: readonly Match[]): readonly boolean[] {
  const kept = matches.map((m) => m.row);
  let matchedDepth: number | null = null;
  rows.forEach((row, i) => {
    const depth = DEPTH[row.level];
    if (matchedDepth !== null && depth <= matchedDepth) matchedDepth = null;
    if (matchedDepth !== null) kept[i] = true;
    else if (matches[i]!.row) matchedDepth = depth;
  });
  let neededAbove = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const depth = DEPTH[rows[i]!.level];
    if (depth < neededAbove) kept[i] = true;
    if (kept[i]) neededAbove = depth;
  }
  return kept;
}

/** Without a matcher every row; a blank one only when `showEmpty` is on or it is what was looked for. */
export function visibleRows(rows: readonly NamedRow[], reading: Hl7Reading, matcher: RowMatcher | undefined, showEmpty: boolean): readonly NamedRow[] {
  if (matcher === undefined) return showEmpty ? rows : rows.filter((row) => !isBlank(row, reading.encoding));
  const matches = rows.map((row) => matcher(row, reading));
  const kept = withTheirPlace(rows, matches);
  return rows.filter((row, i) => kept[i] && (showEmpty || matches[i]!.itself || !isBlank(row, reading.encoding)));
}

/** Whether a stored text is an HL7 v2 message or batch, whatever its separators. */
export function isHl7(content: string): boolean {
  return /^\s*(?:MSH|FHS|BHS)[^A-Za-z0-9\s]/.test(content);
}
