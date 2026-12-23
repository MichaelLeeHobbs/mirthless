import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { FONT_FAMILY_MONO } from '../../../styles/tokens.js';
import { MIXED_LINE_ENDS_NOTE, mixesLineEnds, typedOver } from '../../../lib/line-ends.js';
import { getBool, getStr } from '../common/connector-properties.js';

type FormPart = Readonly<Record<string, unknown>>;

export function readFormParts(value: unknown): readonly FormPart[] {
  return Array.isArray(value) ? value.map((part: unknown) => (typeof part === 'object' && part !== null ? { ...part } : {})) : [];
}

interface FormPartFieldsProps {
  readonly part: FormPart;
  readonly position: number;
  readonly onChange: (part: FormPart) => void;
  readonly onRemove: () => void;
}

function FormPartFields({ part, position, onChange, onRemove }: FormPartFieldsProps): ReactNode {
  const content = getStr(part, 'content', '');
  const field = (label: string, key: string, placeholder: string): ReactNode => (
    <TextField
      label={label}
      value={getStr(part, key, '')}
      onChange={(e) => { onChange({ ...part, [key]: e.target.value }); }}
      placeholder={placeholder}
      sx={{ flex: '1 1 180px' }}
    />
  );
  return (
    <Box role="group" aria-label={`Part ${String(position)}`} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 2, mb: 2 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, mb: 2 }}>
        {field('Part Name', 'name', 'report')}
        {field('File Name', 'filename', 'report-${messageId}.pdf')}
        {field('Part Content Type', 'contentType', 'application/pdf')}
      </Box>
      <TextField
        label="Part Content"
        value={content}
        onChange={(e) => { onChange({ ...part, content: typedOver(content, e.target.value) }); }}
        helperText={mixesLineEnds(content) ? MIXED_LINE_ENDS_NOTE : undefined}
        multiline
        fullWidth
        sx={{ '& .MuiInputBase-input': { fontFamily: FONT_FAMILY_MONO, fontSize: '0.875rem' } }}
      />
      <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', mt: 1 }}>
        <FormControlLabel
          control={<Switch checked={getBool(part, 'base64', false)} onChange={(e) => { onChange({ ...part, base64: e.target.checked }); }} />}
          label="Decode this part from base64"
        />
        <Button color="error" onClick={onRemove}>Remove part</Button>
      </Box>
    </Box>
  );
}

interface FormPartsEditorProps {
  readonly value: readonly FormPart[];
  readonly onChange: (next: readonly FormPart[]) => void;
}

export function FormPartsEditor({ value, onChange }: FormPartsEditorProps): ReactNode {
  return (
    <>
      <Typography variant="subtitle2" sx={{ color: 'text.secondary', mb: 1 }}>
        Multipart form
      </Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mb: 2 }}>
        With any part, the body is a multipart/form-data form of these parts, and not the content itself. Each field may use ${'{msg}'} for the content, ${'{messageId}'}, ${'{channelId}'}, ${'{metaDataId}'} and variables of the message. A part with a file name is a file.
      </Typography>
      {value.map((part, index) => (
        <FormPartFields
          key={index}
          part={part}
          position={index + 1}
          onChange={(next) => { onChange(value.map((old, i) => (i === index ? next : old))); }}
          onRemove={() => { onChange(value.filter((_, i) => i !== index)); }}
        />
      ))}
      <Button variant="outlined" onClick={() => { onChange([...value, { name: '', content: '' }]); }}>Add part</Button>
    </>
  );
}
