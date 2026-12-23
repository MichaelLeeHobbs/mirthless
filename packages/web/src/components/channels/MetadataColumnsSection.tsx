import { useState, type ReactNode } from 'react';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { METADATA_COLUMN_NAME_MAX } from '@galvanigraph/core-models';
import { columnNameProblems, mappingHint } from '../../lib/metadata-columns.js';
import type { MetadataColumnFormValues } from './AdvancedTab.js';

const TYPES = [
  { value: 'STRING', label: 'Text' },
  { value: 'NUMBER', label: 'Number' },
  { value: 'BOOLEAN', label: 'True or false' },
  { value: 'TIMESTAMP', label: 'Timestamp' },
] as const;

const NEW_COLUMN: MetadataColumnFormValues = { name: '', dataType: 'STRING', mappingExpression: null };

const BELOW_ON_PHONE = { xs: 1, sm: 0 } as const;

interface MetadataColumnsSectionProps {
  readonly columns: readonly MetadataColumnFormValues[];
  readonly encryptData: boolean;
  readonly onChange: (columns: readonly MetadataColumnFormValues[]) => void;
}

export function MetadataColumnsSection({ columns, encryptData, onChange }: MetadataColumnsSectionProps): ReactNode {
  const [open, setOpen] = useState(false);
  const problems = columnNameProblems(columns);
  // A name that keeps the channel from being saved stays in sight, and so does its field once it is right.
  if (!open && problems.some((p) => p !== null)) setOpen(true);
  const change = (index: number, updates: Partial<MetadataColumnFormValues>): void => {
    onChange(columns.map((c, i) => (i === index ? { ...c, ...updates } : c)));
  };

  return (
    <Accordion expanded={open} onChange={(_e, expanded) => { setOpen(expanded); }}>
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          {columns.length > 0 ? `Metadata Columns (${String(columns.length)})` : 'Metadata Columns'}
        </Typography>
      </AccordionSummary>
      <AccordionDetails>
        <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>
          Values to find a message by, such as an MRN or an accession number. The message browser shows them as columns.
          Each takes the value that a map variable has after the source transformer, for example one set
          with <code>{"$c('mrn', msg.get('PID.3.1'))"}</code>. A change counts for messages received after the next deploy.
        </Typography>
        {encryptData && columns.length > 0 ? (
          <Alert severity="warning" sx={{ mb: 2 }}>
            This channel encrypts its stored data, but not the values of these columns: the database holds them as readable text.
          </Alert>
        ) : null}
        {columns.map((column, index) => (
          <Box
            key={index} role="group" aria-label={`Metadata column ${String(index + 1)}`}
            sx={{ display: 'flex', gap: 1.5, mb: 2, flexWrap: { xs: 'wrap', sm: 'nowrap' }, alignItems: 'flex-start' }}
          >
            <TextField
              label="Column Name" size="small" value={column.name}
              onChange={(e) => { change(index, { name: e.target.value }); }}
              onBlur={() => { if (column.name !== column.name.trim()) change(index, { name: column.name.trim() }); }}
              error={problems[index] !== null} helperText={problems[index]}
              slotProps={{ htmlInput: { maxLength: METADATA_COLUMN_NAME_MAX } }}
              sx={{ flex: { xs: '1 1 calc(100% - 56px)', sm: '1 1 0' } }}
            />
            <TextField
              label="Type" size="small" select value={column.dataType}
              onChange={(e) => { change(index, { dataType: e.target.value }); }}
              sx={{ width: 140, flexShrink: 0, order: BELOW_ON_PHONE }}
            >
              {TYPES.map((t) => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)}
            </TextField>
            <TextField
              label="Variable" size="small" value={column.mappingExpression ?? ''}
              onChange={(e) => { change(index, { mappingExpression: e.target.value === '' ? null : e.target.value }); }}
              onBlur={() => {
                const trimmed = column.mappingExpression?.trim();
                if (trimmed !== undefined && trimmed !== column.mappingExpression) change(index, { mappingExpression: trimmed === '' ? null : trimmed });
              }}
              helperText={mappingHint(column.mappingExpression)}
              sx={{ flex: '1 1 0', minWidth: 120, order: BELOW_ON_PHONE }}
            />
            <IconButton aria-label={`Remove column ${column.name || String(index + 1)}`} sx={{ flexShrink: 0 }} onClick={() => { onChange(columns.filter((_, i) => i !== index)); }}>
              <DeleteIcon fontSize="small" />
            </IconButton>
          </Box>
        ))}
        <Button size="small" startIcon={<AddIcon />} onClick={() => { setOpen(true); onChange([...columns, NEW_COLUMN]); }}>
          Add column
        </Button>
      </AccordionDetails>
    </Accordion>
  );
}
