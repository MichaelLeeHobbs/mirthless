import type { ReactNode } from 'react';
import { isHl7 } from '../../../lib/hl7-view.js';
import { mixesLineEnds, typedOver } from '../../../lib/line-ends.js';
import { TextEditor, type TextLanguage } from '../../editors/TextEditor.js';

export function textLanguage(text: string): TextLanguage {
  if (isHl7(text)) return 'hl7';
  return /^\s*[{[]/.test(text) ? 'json' : 'plaintext';
}

interface CaseTextProps {
  readonly label: string;
  readonly value: string;
  /** Omit for a read-only view. */
  readonly onChange?: (value: string) => void;
  readonly height?: string;
  readonly showLabel?: boolean;
}

/** A text of a test, which is compared exactly: an edit keeps the line ends it has. */
export function CaseText({ label, value, onChange, height = '140px', showLabel = true }: CaseTextProps): ReactNode {
  const hasLineEnds = /[\r\n]/.test(value) && !mixesLineEnds(value);
  return (
    <TextEditor
      label={label} showLabel={showLabel} value={value} language={textLanguage(value)} height={height}
      {...(onChange ? { onChange: (typed: string) => { onChange(hasLineEnds ? typedOver(value, typed) : typed); } } : {})}
    />
  );
}
