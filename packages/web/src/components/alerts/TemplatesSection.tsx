import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import TextField from '@mui/material/TextField';
import Grid from '@mui/material/Grid';
import { ALERT_TEMPLATE_VARIABLES } from '@galvanigraph/core-models';
import { placeholderNames } from '@galvanigraph/core-util';
import { useInsertAtCaret, VariableChips } from './VariableChips.js';

export interface TemplateFormValues {
  readonly subjectTemplate: string;
  readonly bodyTemplate: string;
  readonly reAlertIntervalMs: number | null;
  readonly maxAlerts: number | null;
}

interface TemplatesSectionProps {
  readonly values: TemplateFormValues;
  /** Not for an alert that is sent a fixed number of times. */
  readonly hasLimits: boolean;
  readonly onChange: (values: TemplateFormValues) => void;
}

type TemplateField = 'subjectTemplate' | 'bodyTemplate';

const KNOWN_VARIABLES: ReadonlySet<string> = new Set(ALERT_TEMPLATE_VARIABLES.map((v) => v.name));

export function findUnknownVariables(template: string): readonly string[] {
  return placeholderNames(template).filter((n) => !KNOWN_VARIABLES.has(n));
}

function helperFor(template: string, hint: string): { readonly text: string; readonly warn: boolean } {
  const unknown = findUnknownVariables(template);
  if (unknown.length === 0) return { text: hint, warn: false };
  const list = unknown.map((n) => '${' + n + '}').join(', ');
  return { text: `Not a variable, will be sent as written: ${list}`, warn: true };
}

export function TemplatesSection({ values, hasLimits, onChange }: TemplatesSectionProps): ReactNode {
  const [activeField, setActiveField] = useState<TemplateField>('bodyTemplate');
  const subjectField = useInsertAtCaret(values.subjectTemplate, (subjectTemplate) => { onChange({ ...values, subjectTemplate }); });
  const bodyField = useInsertAtCaret(values.bodyTemplate, (bodyTemplate) => { onChange({ ...values, bodyTemplate }); });

  const subject = helperFor(values.subjectTemplate, 'Leave empty to use "Alert: <alert name>".');
  const body = helperFor(values.bodyTemplate, 'Leave empty for a summary of the alert.');

  return (
    <Box>
      <Typography variant="h6" gutterBottom>Notification Templates</Typography>
      <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>For email and channel actions. A webhook has a body of its own.</Typography>

      <TextField
        label="Subject Template"
        value={values.subjectTemplate}
        onChange={(e) => { onChange({ ...values, subjectTemplate: e.target.value }); }}
        inputRef={subjectField.field.inputRef}
        onFocus={() => { subjectField.field.onFocus(); setActiveField('subjectTemplate'); }}
        fullWidth
        size="small"
        sx={{ mb: 2 }}
        helperText={subject.text}
        slotProps={{ formHelperText: { sx: subject.warn ? { color: 'warning.main' } : {} } }}
      />

      <TextField
        label="Body Template"
        value={values.bodyTemplate}
        onChange={(e) => { onChange({ ...values, bodyTemplate: e.target.value }); }}
        inputRef={bodyField.field.inputRef}
        onFocus={() => { bodyField.field.onFocus(); setActiveField('bodyTemplate'); }}
        fullWidth
        size="small"
        multiline
        rows={4}
        sx={{ mb: 1 }}
        helperText={body.text}
        slotProps={{ formHelperText: { sx: body.warn ? { color: 'warning.main' } : {} } }}
      />

      <Box sx={{ mb: 3 }}>
        <VariableChips
          label={`Insert into ${activeField === 'subjectTemplate' ? 'subject' : 'body'}:`}
          variables={ALERT_TEMPLATE_VARIABLES}
          onInsert={(activeField === 'subjectTemplate' ? subjectField : bodyField).insert}
        />
      </Box>

      {hasLimits ? <LimitFields values={values} onChange={onChange} /> : null}
    </Box>
  );
}

function LimitFields({ values, onChange }: Omit<TemplatesSectionProps, 'hasLimits'>): ReactNode {
  return (
    <>
      <Typography variant="subtitle2" gutterBottom>Limits</Typography>
      <Grid container spacing={2}>
        <Grid
          size={{
            xs: 12,
            md: 6
          }}>
          <TextField
            label="Re-alert Interval (ms)"
            type="number"
            value={values.reAlertIntervalMs ?? ''}
            onChange={(e) => {
              const val = e.target.value;
              onChange({
                ...values,
                reAlertIntervalMs: val === '' ? null : parseInt(val, 10),
              });
            }}
            fullWidth
            size="small"
            helperText="Minimum time between alerts. Empty means one a minute for errors, and one for each silence, full queue or high error rate; 0 sends on every error."
          />
        </Grid>
        <Grid
          size={{
            xs: 12,
            md: 6
          }}>
          <TextField
            label="Max Alerts"
            type="number"
            value={values.maxAlerts ?? ''}
            onChange={(e) => {
              const val = e.target.value;
              onChange({
                ...values,
                maxAlerts: val === '' ? null : parseInt(val, 10),
              });
            }}
            fullWidth
            size="small"
            helperText="Maximum number of alerts to send (leave empty for no limit). An alert that also sends when it is over counts from the start again each time it is."
          />
        </Grid>
      </Grid>
    </>
  );
}
