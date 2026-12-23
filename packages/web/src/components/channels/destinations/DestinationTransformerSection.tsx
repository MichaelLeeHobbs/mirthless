import { useCallback, type ReactNode } from 'react';
import Accordion from '@mui/material/Accordion';
import AccordionSummary from '@mui/material/AccordionSummary';
import AccordionDetails from '@mui/material/AccordionDetails';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import AddIcon from '@mui/icons-material/Add';
import type { TransformerFormValues, TransformerStepFormValues } from '../source/types.js';
import { createDefaultTransformerStep } from '../source/types.js';
import { TransformerStepEditor } from '../source/TransformerStepEditor.js';
import { OutboundTemplateField, TransformerDataTypes, transformerSummary } from '../common/TransformerMessages.js';
import { earlierStepNames } from '../../editors/surface-state.js';
import { useListKeys } from '../../../hooks/use-list-keys.js';

interface DestinationTransformerSectionProps {
  readonly transformer: TransformerFormValues;
  readonly onChange: (transformer: TransformerFormValues) => void;
}

export function DestinationTransformerSection({ transformer, onChange }: DestinationTransformerSectionProps): ReactNode {
  const handleAdd = useCallback((): void => {
    onChange({ ...transformer, steps: [...transformer.steps, createDefaultTransformerStep()] });
  }, [transformer, onChange]);

  const handleStepChange = useCallback((index: number, updates: Partial<TransformerStepFormValues>): void => {
    const updated = transformer.steps.map((s, i) => (i === index ? { ...s, ...updates } : s));
    onChange({ ...transformer, steps: updated });
  }, [transformer, onChange]);

  const { keys, remove: removeKey, swap: swapKeys } = useListKeys(transformer.steps.length);

  const handleRemove = useCallback((index: number): void => {
    removeKey(index);
    onChange({ ...transformer, steps: transformer.steps.filter((_, i) => i !== index) });
  }, [transformer, onChange, removeKey]);

  const handleMoveUp = useCallback((index: number): void => {
    if (index <= 0) return;
    const updated = [...transformer.steps];
    const temp = updated[index - 1]!;
    updated[index - 1] = updated[index]!;
    updated[index] = temp;
    swapKeys(index - 1, index);
    onChange({ ...transformer, steps: updated });
  }, [transformer, onChange, swapKeys]);

  const handleMoveDown = useCallback((index: number): void => {
    if (index >= transformer.steps.length - 1) return;
    const updated = [...transformer.steps];
    const temp = updated[index + 1]!;
    updated[index + 1] = updated[index]!;
    updated[index] = temp;
    swapKeys(index, index + 1);
    onChange({ ...transformer, steps: updated });
  }, [transformer, onChange, swapKeys]);

  return (
    <Accordion disableGutters>
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Typography sx={{ fontWeight: 600, mr: 2 }}>Destination Transformer</Typography>
        <Typography variant="body2" sx={{
          color: 'text.secondary'
        }}>
          {transformerSummary(transformer)}
        </Typography>
      </AccordionSummary>
      <AccordionDetails>
        {transformer.steps.length === 0 ? (
          <Typography
            variant="body2"
            sx={{
              color: 'text.secondary',
              mb: 2
            }}>
            No transformer steps.
          </Typography>
        ) : (
          <Box sx={{ mb: 2 }}>
            {transformer.steps.map((step, index) => (
              <TransformerStepEditor
                key={keys[index]}
                stage="destination"
                earlierNames={earlierStepNames(transformer.steps, index)}
                step={step}
                index={index}
                total={transformer.steps.length}
                onChange={(updates) => { handleStepChange(index, updates); }}
                onRemove={() => { handleRemove(index); }}
                onMoveUp={() => { handleMoveUp(index); }}
                onMoveDown={() => { handleMoveDown(index); }}
              />
            ))}
          </Box>
        )}
        <TransformerDataTypes
          transformer={transformer}
          onChange={onChange}
          start={(
            <Button startIcon={<AddIcon />} onClick={handleAdd} size="small" sx={{ mr: 'auto' }}>
              Add Step
            </Button>
          )}
        />
        <OutboundTemplateField transformer={transformer} onChange={onChange} />
      </AccordionDetails>
    </Accordion>
  );
}
