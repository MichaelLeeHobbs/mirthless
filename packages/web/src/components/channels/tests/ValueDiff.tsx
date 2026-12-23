import type { ReactNode } from 'react';
import Typography from '@mui/material/Typography';
import { toLf } from '../../../lib/line-ends.js';
import { FONT_FAMILY_MONO } from '../../../styles/tokens.js';
import { CodeDiffEditor } from '../../editors/CodeDiffEditor.js';
import { textLanguage } from './CaseText.js';

export const MONO = { fontFamily: FONT_FAMILY_MONO, fontSize: 12.5, overflowWrap: 'anywhere' } as const;

const LONG: ReadonlySet<string> = new Set(['content', 'response', 'reply.response']);

/** Whether a value of this check needs more than a line. */
export function isLongValue(what: string, ...values: readonly unknown[]): boolean {
  return LONG.has(what) || values.some((value) => typeof value === 'string' && /[\r\n]/.test(value));
}

/** Text in quotes, so that a space at its end and a number are told from it. */
export function shownValue(value: unknown): string {
  return value === null || value === undefined ? 'nothing' : JSON.stringify(value);
}

const END_NAMES: Readonly<Record<string, string>> = { '\r': 'CR', '\n': 'LF', '\r\n': 'CRLF' };

function endsOf(text: string): string {
  const ends = [...new Set(text.match(/\r\n|\r|\n/g))].map((end) => END_NAMES[end] ?? end);
  return ends.length === 0 ? 'no line end' : ends.join(' and ');
}

interface TextDiffProps {
  readonly label: string;
  readonly before: string;
  readonly after: string;
  /** What each of the two is. */
  readonly names: readonly [string, string];
}

export function TextDiff({ label, before, after, names: [was, is] }: TextDiffProps): ReactNode {
  const lower = (name: string): string => name.toLowerCase();
  return (
    <>
      <CodeDiffEditor
        label={`${label}, ${lower(was)} and ${lower(is)}`} originalLabel={`− ${was}`} modifiedLabel={`+ ${is}`}
        original={before} modified={after} language={textLanguage(before)} height="200px"
      />
      {/* An editor shows every line end alike. */}
      {toLf(before) === toLf(after) ? <Typography variant="body2" sx={{ mt: 0.5 }}>Only the line ends differ: {lower(was)} {endsOf(before)}, {lower(is)} {endsOf(after)}.</Typography> : null}
    </>
  );
}
