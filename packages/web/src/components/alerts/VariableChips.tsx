import { useLayoutEffect, useRef, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';

type TextInput = HTMLInputElement | HTMLTextAreaElement;

interface InsertAtCaret {
  readonly field: { readonly inputRef: (input: TextInput | null) => void; readonly onFocus: () => void };
  readonly insert: (text: string) => void;
}

/** Puts a text where the caret of a field is, or at its end until the field has been focused, and the caret after it. */
export function useInsertAtCaret(value: string, onChange: (value: string) => void): InsertAtCaret {
  const input = useRef<TextInput | null>(null);
  const focused = useRef(false);
  const pendingCaret = useRef<number | null>(null);

  // Once the new value has rendered.
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (caret === null || !input.current) return;
    pendingCaret.current = null;
    input.current.focus();
    input.current.setSelectionRange(caret, caret);
  });

  return {
    field: {
      inputRef: (el) => { input.current = el; },
      onFocus: () => { focused.current = true; },
    },
    insert: (text) => {
      const at = focused.current ? input.current : null;
      const start = at?.selectionStart ?? value.length;
      const end = at?.selectionEnd ?? value.length;
      pendingCaret.current = start + text.length;
      onChange(value.slice(0, start) + text + value.slice(end));
    },
  };
}

interface VariableChipsProps {
  readonly label: string;
  readonly variables: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly onInsert: (placeholder: string) => void;
}

export function VariableChips({ label, variables, onInsert }: VariableChipsProps): ReactNode {
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 }}>
      <Typography variant="caption" color="text.secondary" sx={{ mr: 0.5 }}>{label}</Typography>
      {variables.map(({ name, description }) => (
        <Tooltip key={name} title={description} describeChild>
          <Chip
            label={'${' + name + '}'}
            size="small"
            variant="outlined"
            // Keep focus (and the caret) in the field being edited.
            onMouseDown={(e) => { e.preventDefault(); }}
            onClick={() => { onInsert('${' + name + '}'); }}
            sx={{ fontFamily: (t) => t.palette.fontFamilyMono }}
          />
        </Tooltip>
      ))}
    </Box>
  );
}
