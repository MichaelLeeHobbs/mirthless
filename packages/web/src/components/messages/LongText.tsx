import { useState, type ReactNode } from 'react';
import Button from '@mui/material/Button';

/** Longer than any coded value. An embedded document is thousands of times longer, and laying it out would hold up the page. */
const LONG_TEXT_START = 1_000;
const LONG_TEXT_STEP = 50_000;

const count = (n: number): string => n.toLocaleString('en-US');

/** The start of a text, without half a character at its end. */
export function cut(text: string, length: number): string {
  const start = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(start) ? text.slice(0, length + 1) : start;
}

interface LongTextProps {
  readonly text: string;
  /** Applied to what is shown. */
  readonly show: (text: string) => ReactNode;
  readonly start?: number;
}

/** A text of any length: its start, and more of it on request. */
export function LongText({ text, show, start = LONG_TEXT_START }: LongTextProps): ReactNode {
  const [shown, setShown] = useState(start);
  if (text.length <= shown) return show(text);
  const next = Math.min(LONG_TEXT_STEP, text.length - shown);
  return (
    <>
      {show(cut(text, shown))}
      {'… '}
      <Button size="small" sx={{ py: 0, minWidth: 0 }} onClick={() => { setShown(shown + next); }}>
        {`Show ${count(next)} more of ${count(text.length)} characters`}
      </Button>
    </>
  );
}
