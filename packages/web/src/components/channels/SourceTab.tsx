import { type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Divider from '@mui/material/Divider';
import type { SourceTabProps } from './source/types.js';
import { ConnectorSettingsSection } from './source/ConnectorSettingsSection.js';
import { SourceFilterSection } from './source/SourceFilterSection.js';
import { SourceTransformerSection } from './source/SourceTransformerSection.js';
import { OutboundTemplateContext, outboundTemplateOf } from '../editors/script-context.js';
import { ResponseSettingsSection } from './source/ResponseSettingsSection.js';

export function SourceTab({
  control,
  errors,
  sourceConnectorType,
  sourceConnectorProperties,
  onPropertiesChange,
  sourceFilter,
  onSourceFilterChange,
  sourceTransformer,
  onSourceTransformerChange,
  destinations,
}: SourceTabProps): ReactNode {
  return (
    <Box>
      <ConnectorSettingsSection
        connectorType={sourceConnectorType}
        properties={sourceConnectorProperties}
        onChange={onPropertiesChange}
      />

      <Divider sx={{ my: 2 }} />

      {/* Filter and transformer are bordered cards: a gap separates them, not a divider. */}
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        <OutboundTemplateContext.Provider value={outboundTemplateOf(sourceTransformer)}>
          <SourceFilterSection filter={sourceFilter} onChange={onSourceFilterChange} />
          <SourceTransformerSection transformer={sourceTransformer} onChange={onSourceTransformerChange} />
        </OutboundTemplateContext.Provider>
      </Box>

      <Divider sx={{ my: 2 }} />

      <ResponseSettingsSection control={control} errors={errors} destinations={destinations} />
    </Box>
  );
}
