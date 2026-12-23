import { type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import { MAPPER_TARGET_MAP, regexError, type MapperTargetMap, type TextReplacement } from '@galvanigraph/core-models';
import type { TransformerStepFormValues } from './types.js';

const MAP_LABEL: Readonly<Record<MapperTargetMap, string>> = {
  CHANNEL: 'Channel map ($c)',
  CONNECTOR: 'Connector map ($co)',
  GLOBAL_CHANNEL: 'Global channel map ($gc)',
  GLOBAL: 'Global map ($g)',
  RESPONSE: 'Response map ($r)',
};

interface FieldStepFieldsProps {
  readonly step: TransformerStepFormValues;
  readonly onChange: (updates: Partial<TransformerStepFormValues>) => void;
}

const FIELD = { flex: '1 1 220px' } as const;

/** A field of the message into a map variable, or into a field of the message that goes out. */
export function FieldStepFields({ step, onChange }: FieldStepFieldsProps): ReactNode {
  const Target = step.type === 'MAPPER' ? MapTarget : MessageTarget;
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
      <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
        <TextField
          label="Source field"
          value={step.sourceField}
          onChange={(e) => { onChange({ sourceField: e.target.value }); }}
          size="small"
          placeholder="e.g. PID.5.1"
          helperText="A path: PID.5.1 or OBX[2].5.1 in HL7, patient.id in JSON, order.id or *.id in XML, 0.column1 in Delimited"
          sx={FIELD}
        />
        <TextField
          label="Default value"
          value={step.defaultValue}
          onChange={(e) => { onChange({ defaultValue: e.target.value }); }}
          size="small"
          helperText="Used when the field is empty or missing. Without a source field, always"
          sx={FIELD}
        />
      </Box>
      <Target step={step} onChange={onChange} />
      <Replacements replacements={step.replacements} onChange={(replacements) => { onChange({ replacements }); }} />
    </Box>
  );
}

function MapTarget({ step, onChange }: FieldStepFieldsProps): ReactNode {
  return (
    <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
      <TextField
        label="Variable"
        value={step.targetField}
        onChange={(e) => { onChange({ targetField: e.target.value }); }}
        size="small"
        placeholder="e.g. patientId"
        sx={FIELD}
      />
      <TextField
        label="Save in"
        value={step.targetMap}
        onChange={(e) => { onChange({ targetMap: e.target.value as MapperTargetMap }); }}
        select
        size="small"
        sx={FIELD}
      >
        {Object.values(MAPPER_TARGET_MAP).map((map) => <MenuItem key={map} value={map}>{MAP_LABEL[map]}</MenuItem>)}
      </TextField>
    </Box>
  );
}

function MessageTarget({ step, onChange }: FieldStepFieldsProps): ReactNode {
  return (
    <TextField
      label="Target field"
      value={step.targetField}
      onChange={(e) => { onChange({ targetField: e.target.value }); }}
      size="small"
      placeholder="e.g. PID.5.1"
      helperText="A path in the message that goes out, which is made from the outbound template if there is one. Number a segment or field that repeats, as in OBX[2].5.1, or the message fails"
      fullWidth
    />
  );
}

interface ReplacementsProps {
  readonly replacements: readonly TextReplacement[];
  readonly onChange: (replacements: readonly TextReplacement[]) => void;
}

function Replacements({ replacements, onChange }: ReplacementsProps): ReactNode {
  const change = (index: number, updates: Partial<TextReplacement>): void => {
    onChange(replacements.map((entry, at) => (at === index ? { ...entry, ...updates } : entry)));
  };
  return (
    <Box>
      <Typography variant="subtitle2">Replacements</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Each changes every match of a regular expression, in this order, in a default value too. $1 is what the first group matched.
      </Typography>
      {replacements.map(({ pattern, replacement }, index) => {
        const problem = regexError(pattern);
        const nth = String(index + 1);
        return (
          <Box key={index} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start', mb: 1.5 }}>
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', flexGrow: 1 }}>
              <TextField
                label="Replace"
                value={pattern}
                onChange={(e) => { change(index, { pattern: e.target.value }); }}
                size="small"
                error={problem !== null}
                helperText={problem}
                slotProps={{ htmlInput: { 'aria-label': `Replacement ${nth}: pattern` } }}
                sx={{ flex: '1 1 160px' }}
              />
              <TextField
                label="With"
                value={replacement}
                onChange={(e) => { change(index, { replacement: e.target.value }); }}
                size="small"
                slotProps={{ htmlInput: { 'aria-label': `Replacement ${nth}: new text` } }}
                sx={{ flex: '1 1 160px' }}
              />
            </Box>
            <Tooltip title="Remove replacement">
              <IconButton aria-label={`Remove replacement ${nth}`} onClick={() => { onChange(replacements.filter((_entry, at) => at !== index)); }}>
                <DeleteIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Box>
        );
      })}
      <Button size="small" startIcon={<AddIcon />} onClick={() => { onChange([...replacements, { pattern: '', replacement: '' }]); }}>
        Add replacement
      </Button>
    </Box>
  );
}
