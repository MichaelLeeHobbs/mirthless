import { useDeferredValue, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import { ContentViewer } from './ContentViewer.js';
import { Hl7Fields } from './Hl7Fields.js';

export interface Hl7View {
  readonly as: 'fields' | 'text';
  readonly find: string;
  readonly showEmpty: boolean;
}

export const FIRST_HL7_VIEW: Hl7View = { as: 'fields', find: '', showEmpty: false };

interface Hl7ViewToggleProps {
  readonly view: Hl7View;
  readonly onViewChange: (view: Hl7View) => void;
}

export function Hl7ViewToggle({ view, onViewChange }: Hl7ViewToggleProps): ReactNode {
  return (
    <ToggleButtonGroup size="small" exclusive aria-label="Show the message as" value={view.as}
      onChange={(_e, as: Hl7View['as'] | null) => { if (as !== null) onViewChange({ ...view, as }); }}>
      <ToggleButton value="fields" sx={{ px: 1.5 }}>Fields</ToggleButton>
      <ToggleButton value="text" sx={{ px: 1.5 }}>Text</ToggleButton>
    </ToggleButtonGroup>
  );
}

interface Hl7ContentProps extends Hl7ViewToggleProps {
  readonly content: string;
  /** Kept by the caller, so that a search goes along to the next stage or message. */
  readonly view: Hl7View;
  readonly codePoints: boolean;
}

/** A stored HL7 v2 text, field by field or as it is stored. */
export function Hl7Content({ content, view, onViewChange, codePoints }: Hl7ContentProps): ReactNode {
  const find = useDeferredValue(view.find);
  return (
    <Box>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5, mb: 1 }}>
        <Hl7ViewToggle view={view} onViewChange={onViewChange} />
        {view.as === 'fields' ? (
          <>
            <TextField size="small" type="search" label="Find a field" placeholder="PID.5, birth or a value" value={view.find}
              onChange={(e) => { onViewChange({ ...view, find: e.target.value }); }}
              sx={{ flex: '1 1 180px', maxWidth: { sm: 320 } }} />
            <FormControlLabel label="Empty fields" slotProps={{ typography: { variant: 'body2' } }}
              control={<Switch size="small" checked={view.showEmpty} onChange={(_e, showEmpty) => { onViewChange({ ...view, showEmpty }); }} />} />
          </>
        ) : null}
      </Box>
      {view.as === 'fields'
        ? <Hl7Fields content={content} find={find} showEmpty={view.showEmpty} codePoints={codePoints} />
        : <ContentViewer content={content} showLineEnds />}
    </Box>
  );
}
