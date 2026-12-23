// The connector dispatchers spread `headers` as a Record, so the form must produce an object, never a raw string.

import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import TextField from '@mui/material/TextField';
import IconButton from '@mui/material/IconButton';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import { parseHeaderLines } from '@galvanigraph/core-models';

interface HeadersEditorProps {
  readonly value: Record<string, string>;
  readonly onChange: (headers: Record<string, string>) => void;
  readonly label?: string;
  /** What a row is. */
  readonly noun?: string;
}

/** Also accepts header text, as records saved before this editor hold. */
export function coerceHeaders(raw: unknown): Record<string, string> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  // The deploy schema reads saved header text with the same parser.
  return typeof raw === 'string' ? parseHeaderLines(raw) : {};
}

type Row = readonly [name: string, value: string];

/** A map holds one value a name, and none without a name. Null for a row that is saved. */
function whyNotSaved(rows: readonly Row[], index: number): string | null {
  const [name, value] = rows[index] ?? ['', ''];
  if (name === '') return value === '' ? '' : 'Without a name, this one is not saved';
  return rows.findIndex(([other]) => other === name) < index ? 'Another row has this name, so this one is not saved' : null;
}

function savedOf(rows: readonly Row[]): Record<string, string> {
  return Object.fromEntries(rows.filter((_, index) => whyNotSaved(rows, index) === null));
}

function areSame(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => Object.hasOwn(b, name) && a[name] === b[name]);
}

/** Keeps the rows as they are typed: a name on its way to another can be that of a second row, whose value must stay. */
export function HeadersEditor({ value, onChange, label = 'Headers', noun = 'Header' }: HeadersEditorProps): ReactNode {
  const stored: readonly Row[] = Object.entries(value);
  const [typed, setTyped] = useState(stored);
  const rows = areSame(savedOf(typed), savedOf(stored)) ? typed : stored;

  const change = (next: readonly Row[]): void => {
    setTyped(next);
    const saved = savedOf(next);
    if (!areSame(saved, value)) onChange(saved);
  };
  const setRow = (index: number, row: Row): void => { change(rows.map((other, i) => (i === index ? row : other))); };

  return (
    <Box role="group" aria-label={label}>
      <Typography
        variant="caption"
        sx={{
          color: 'text.secondary',
          display: 'block',
          mb: 1
        }}>
        {label}
      </Typography>
      {rows.map(([name, text], index) => (
        <Box key={index} sx={{ display: 'flex', gap: 1, mb: 1, alignItems: 'flex-start' }}>
          <TextField
            label="Name"
            value={name}
            onChange={(e) => { setRow(index, [e.target.value, text]); }}
            error={Boolean(whyNotSaved(rows, index))}
            helperText={whyNotSaved(rows, index)}
            size="small"
            sx={{ flex: 1 }}
          />
          <TextField
            label="Value"
            value={text}
            onChange={(e) => { setRow(index, [name, e.target.value]); }}
            size="small"
            sx={{ flex: 2 }}
          />
          <IconButton size="small" onClick={() => { change(rows.filter((_, i) => i !== index)); }} aria-label={`remove ${noun.toLowerCase()}`}>
            <DeleteIcon fontSize="small" />
          </IconButton>
        </Box>
      ))}
      <Button size="small" startIcon={<AddIcon />} onClick={() => { change([...rows, ['', '']]); }} sx={{ mt: 0.5 }}>
        Add {noun}
      </Button>
    </Box>
  );
}
