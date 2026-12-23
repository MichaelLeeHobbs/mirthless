import { type ReactNode, type ChangeEvent } from 'react';
import Box from '@mui/material/Box';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import { ScriptEditor } from '../../editors/ScriptEditor.js';
import { ItemOrderActions } from './ItemOrderActions.js';
import { ItemCard } from './ItemCard.js';
import { DraftMark } from '../common/DraftMark.js';
import { FieldStepFields } from './FieldStepFields.js';
import { FILTER_TRANSFORMER_SURFACE, type ScriptStage } from '../../editors/script-context.js';
import type { TransformerStepFormValues } from './types.js';

interface TransformerStepEditorProps {
  readonly step: TransformerStepFormValues;
  readonly index: number;
  readonly total: number;
  readonly onChange: (updates: Partial<TransformerStepFormValues>) => void;
  readonly onRemove: () => void;
  readonly onMoveUp: () => void;
  readonly onMoveDown: () => void;
  readonly stage?: ScriptStage;
  /** Names the enabled steps before this one declare; deploy runs the steps joined. */
  readonly earlierNames?: readonly string[];
}

export function TransformerStepEditor({
  stage = 'source',
  earlierNames,
  step,
  index,
  total,
  onChange,
  onRemove,
  onMoveUp,
  onMoveDown,
}: TransformerStepEditorProps): ReactNode {
  const title = step.name || `Step ${String(index + 1)}`;
  const typeLabel =
    step.type === 'JAVASCRIPT' ? `Script · ${step.language === 'TYPESCRIPT' ? 'TypeScript' : 'JavaScript'}` :
    step.type === 'MAPPER' ? 'Mapper' : 'Message Builder';

  const summary = (
    <>
      {typeLabel}
      <DraftMark script={step.type === 'JAVASCRIPT' ? step.script : ''} />
      {!step.enabled ? <Box component="span" sx={{ color: 'warning.main', ml: 1 }}>Disabled</Box> : null}
    </>
  );
  const settings = (
        <>
          <TextField
            label="Name"
            value={step.name}
            onChange={(e: ChangeEvent<HTMLInputElement>) => { onChange({ name: e.target.value }); }}
            size="small"
            sx={{ flexGrow: 1, minWidth: 200 }}
          />
          <TextField
            label="Type"
            value={step.type}
            onChange={(e: ChangeEvent<HTMLInputElement>) => {
              onChange({ type: e.target.value as TransformerStepFormValues['type'] });
            }}
            select
            size="small"
            sx={{ minWidth: 170 }}
          >
            {/* JAVASCRIPT is the stored name for any script step, JavaScript or TypeScript. */}
            <MenuItem value="JAVASCRIPT">Script</MenuItem>
            <MenuItem value="MAPPER">Mapper</MenuItem>
            <MenuItem value="MESSAGE_BUILDER">Message Builder</MenuItem>
          </TextField>
          <FormControlLabel
            control={
              <Switch
                checked={step.enabled}
                onChange={(_e, checked) => { onChange({ enabled: checked }); }}
                size="small"
              />
            }
            label="Enabled"
          />
          <ItemOrderActions noun="step" index={index} total={total} onMoveUp={onMoveUp} onMoveDown={onMoveDown} onRemove={onRemove} />
        </>
  );

  return (
    <ItemCard title={title} summary={summary} settings={settings}>

        {step.type === 'JAVASCRIPT' ? (
          <ScriptEditor
            height="auto"
            showLabel={false}
            label={`${step.name || 'Step'} script`}
            surface={FILTER_TRANSFORMER_SURFACE[stage]}
            testKind="transformer"
            earlierNames={earlierNames}
            language={step.language}
            onLanguageChange={(language) => { onChange({ language }); }}
            value={step.script}
            onChange={(value) => { onChange({ script: value ?? '' }); }}
            showLanguageToggle
          />
        ) : (
          <FieldStepFields step={step} onChange={onChange} />
        )}
    </ItemCard>
  );
}
