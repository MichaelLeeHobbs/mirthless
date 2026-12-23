import type { ReactNode } from 'react';
import Typography from '@mui/material/Typography';
import { isHl7 } from '../../../lib/hl7-view.js';
import { MIXED_HL7_LINE_ENDS_NOTE, MIXED_LINE_ENDS_NOTE, mixesLineEnds, typedMessage } from '../../../lib/line-ends.js';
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

/** A text of a test, which is compared exactly: an edit keeps the line ends it has, and a pasted HL7 message gets those a sender uses. */
export function CaseText({ label, value, onChange, height = '140px', showLabel = true }: CaseTextProps): ReactNode {
  const isMixed = onChange !== undefined && mixesLineEnds(value);
  return (
    <>
    <TextEditor
      label={label} showLabel={showLabel} value={value} language={textLanguage(value)} height={height}
      {...(onChange ? { onChange: (typed: string) => { onChange(typedMessage(value, typed)); } } : {})}
    />
    {isMixed ? <Typography variant="caption" sx={{ color: 'text.secondary' }}>{isHl7(value) ? MIXED_HL7_LINE_ENDS_NOTE : MIXED_LINE_ENDS_NOTE}</Typography> : null}
    </>
  );
}
