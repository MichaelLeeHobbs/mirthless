import { acceptMirthDraft, mirthDraftText } from '@galvanigraph/core-models';
import { describe, expect, it } from 'vitest';
import type { DestinationFormValues } from '../../components/channels/destinations/types.js';
import { createDefaultFilterRule, createDefaultTransformer, createDefaultTransformerStep } from '../../components/channels/source/types.js';
import { destinationDrafts, openDraftsText } from '../open-drafts.js';

const DRAFT = mirthDraftText({ script: 'return;', notes: [], original: 'return;' });

const NONE = { sourceConnectorProperties: {}, sourceFilter: { rules: [] }, sourceTransformer: createDefaultTransformer(), destinations: [], scripts: ['', 'return;'] };

const step = (script: string, type: 'JAVASCRIPT' | 'MAPPER' = 'JAVASCRIPT'): ReturnType<typeof createDefaultTransformerStep> => ({ ...createDefaultTransformerStep(), type, script });

const destination = (more: Partial<DestinationFormValues>): DestinationFormValues => ({
  id: 'd1', metaDataId: 1, name: 'Lab', enabled: true, connectorType: 'JAVASCRIPT', properties: {}, queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 0,
  rotateQueue: false, queueThreadCount: 1, waitForPrevious: false, filter: { rules: [] }, transformer: createDefaultTransformer(), responseTransformer: '', responseTransformerLanguage: 'JAVASCRIPT', ...more,
});

describe('openDraftsText', () => {
  it('says nothing when no script waits, also for one that was accepted', () => {
    expect(openDraftsText({ ...NONE, scripts: [acceptMirthDraft(DRAFT)] })).toBeNull();
  });

  it('counts the drafts of each tab', () => {
    expect(openDraftsText({ ...NONE, scripts: [DRAFT] })).toBe('1 script converted from Mirth waits for someone to check and accept: 1 on Scripts.');
    expect(openDraftsText({
      sourceConnectorProperties: { script: DRAFT },
      sourceFilter: { rules: [{ ...createDefaultFilterRule(), type: 'JAVASCRIPT', script: DRAFT }] },
      sourceTransformer: { ...createDefaultTransformer(), steps: [step(DRAFT), step('return;')] },
      destinations: [destination({ responseTransformer: DRAFT })],
      scripts: [],
    })).toBe('4 scripts converted from Mirth wait for someone to check and accept: 3 on Source, 1 on Destinations.');
  });

  it('leaves out the text a step still holds of a script it no longer is', () => {
    expect(openDraftsText({ ...NONE, sourceTransformer: { ...createDefaultTransformer(), steps: [step(DRAFT, 'MAPPER')] } })).toBeNull();
  });
});

describe('destinationDrafts', () => {
  it("counts a destination's own script, its filter, its transformer and its response transformer", () => {
    expect(destinationDrafts(destination({
      properties: { script: DRAFT }, filter: { rules: [{ ...createDefaultFilterRule(), type: 'JAVASCRIPT', script: DRAFT }] },
      transformer: { ...createDefaultTransformer(), steps: [step(DRAFT)] }, responseTransformer: DRAFT,
    }))).toBe(4);
  });
});
