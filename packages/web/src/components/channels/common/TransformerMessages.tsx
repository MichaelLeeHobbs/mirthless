import type { ChangeEvent, ReactNode } from 'react';
import Box from '@mui/material/Box';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { FONT_FAMILY_MONO } from '../../../styles/tokens.js';
import { mixesLineEnds, MIXED_LINE_ENDS_NOTE, typedOver } from '../../../lib/line-ends.js';
import { DelimitedSettings } from '../source/DelimitedSettings.js';
import type { TransformerFormValues } from '../source/types.js';

const DATA_TYPES = [
  { value: 'RAW', label: 'Raw' },
  { value: 'HL7V2', label: 'HL7 v2.x' },
  { value: 'HL7V3', label: 'HL7 v3' },
  { value: 'XML', label: 'XML' },
  { value: 'JSON', label: 'JSON' },
  { value: 'DICOM', label: 'DICOM' },
  { value: 'DELIMITED', label: 'Delimited' },
  { value: 'FHIR', label: 'FHIR' },
  { value: 'X12', label: 'X12 (EDI)' },
] as const;

interface TransformerMessagesProps {
  readonly transformer: TransformerFormValues;
  readonly onChange: (transformer: TransformerFormValues) => void;
}

export function savedSettings(properties: Readonly<Record<string, unknown>>, key: 'delimited' | 'hl7'): Record<string, unknown> {
  const saved = properties[key];
  return saved !== null && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
}

/** On one row with `start`, instead of each taking a row. */
export function TransformerDataTypes({ transformer, onChange, start }: TransformerMessagesProps & { readonly start: ReactNode }): ReactNode {
  const select = (label: string, key: 'inboundDataType' | 'outboundDataType'): ReactNode => (
    <TextField
      label={label}
      value={transformer[key]}
      onChange={(e: ChangeEvent<HTMLInputElement>) => { onChange({ ...transformer, [key]: e.target.value }); }}
      select
      size="small"
      sx={{ minWidth: 160 }}
    >
      {DATA_TYPES.map((dt) => (
        <MenuItem key={dt.value} value={dt.value}>{dt.label}</MenuItem>
      ))}
    </TextField>
  );
  return (
    <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', flexWrap: 'wrap' }}>
      {start}
      {select('Inbound Data Type', 'inboundDataType')}
      {select('Outbound Data Type', 'outboundDataType')}
    </Box>
  );
}

const TEMPLATE_HELP = 'Optional. The message to make: the steps fill it as tmp, and it goes out in the outbound data type. Without one, msg goes out in the type it came in, and the outbound data type is not used.';

export function OutboundTemplateField({ transformer, onChange }: TransformerMessagesProps): ReactNode {
  const stored = transformer.outboundTemplate ?? '';
  return (
    <Box sx={{ mt: 2 }}>
      <TextField
        label="Outbound Template"
        value={stored}
        onChange={(e: ChangeEvent<HTMLInputElement>) => {
          onChange({ ...transformer, outboundTemplate: e.target.value === '' ? null : typedOver(stored, e.target.value) });
        }}
        multiline
        minRows={3}
        maxRows={14}
        fullWidth
        size="small"
        helperText={mixesLineEnds(stored) ? `${TEMPLATE_HELP} ${MIXED_LINE_ENDS_NOTE}` : TEMPLATE_HELP}
        slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: FONT_FAMILY_MONO, fontSize: '0.8125rem' } } }}
      />
      {stored.trim() !== '' && transformer.outboundDataType === 'DELIMITED' && (
        <Box sx={{ mt: 2 }}>
          <DelimitedSettings
            settings={savedSettings(transformer.outboundProperties, 'delimited')}
            onChange={(delimited) => { onChange({ ...transformer, outboundProperties: { ...transformer.outboundProperties, delimited } }); }}
          />
        </Box>
      )}
    </Box>
  );
}

/** What the transformer does, for its closed accordion. */
export function transformerSummary(transformer: TransformerFormValues): string {
  const count = transformer.steps.length;
  const steps = count === 0 ? 'No transformer steps' : `${String(count)} step${count === 1 ? '' : 's'}`;
  return (transformer.outboundTemplate ?? '').trim() === '' ? steps : `${steps}, outbound template`;
}
