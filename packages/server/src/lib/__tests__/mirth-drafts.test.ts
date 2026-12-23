import { acceptMirthDraft, mirthDraftText } from '@galvanigraph/core-models';
import { describe, expect, it } from 'vitest';
import { acceptedDrafts, draftRefusal, openDrafts, type ScriptedChannel } from '../mirth-drafts.js';

const draft = (original: string, script = "$c('a', 1);"): string => mirthDraftText({ script, notes: [], original });

const EMPTY: ScriptedChannel = { sourceConnectorType: 'TCP_MLLP', sourceConnectorProperties: {}, scripts: [], destinations: [], filters: [], transformers: [] };

const destination = (more: Partial<ScriptedChannel['destinations'][number]> = {}): ScriptedChannel['destinations'][number] =>
  ({ id: 'd1', metaDataId: 1, name: 'Lab', enabled: true, connectorType: 'TCP_MLLP', properties: {}, ...more });

const step = (script: string, name: string | null = 'Map', enabled = true): { readonly enabled: boolean; readonly name: string | null; readonly script: string } => ({ enabled, name, script });

const source = (...steps: ReturnType<typeof step>[]): ScriptedChannel => ({ ...EMPTY, transformers: [{ connectorId: null, steps }] });

const REASON = 'is a draft made from a Mirth script, which nobody has accepted';

describe('draftRefusal', () => {
  it.each<[string, ScriptedChannel, string]>([
    ['a channel script', { ...EMPTY, scripts: [{ scriptType: 'PREPROCESSOR', script: draft('x') }] }, 'Channel preprocessor'],
    ['a filter rule without a name', { ...EMPTY, filters: [{ connectorId: null, rules: [step('return true;', 'A'), step(draft('x'), null)] }] }, 'Source filter rule "Rule 2"'],
    ['a transformer step', source(step(draft('x'))), 'Source transformer step "Map"'],
    ['a step of a stored destination', { ...EMPTY, destinations: [destination()], transformers: [{ connectorId: 'd1', steps: [step(draft('x'))] }] }, 'Destination "Lab" transformer step "Map"'],
    ['a step of a destination in a file', { ...EMPTY, destinations: [destination({ id: undefined })], transformers: [{ connectorId: null, metaDataId: 1, steps: [step(draft('x'))] }] }, 'Destination "Lab" transformer step "Map"'],
    ['a response transformer', { ...EMPTY, destinations: [destination({ responseTransformer: draft('x') })] }, 'Response transformer of destination "Lab"'],
    ['a JavaScript source', { ...EMPTY, sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: draft('x') } }, 'JavaScript source polling script'],
    ['a JavaScript destination', { ...EMPTY, destinations: [destination({ connectorType: 'JAVASCRIPT', properties: { script: draft('x') } })] }, 'Script of JavaScript destination "Lab"'],
  ])('refuses %s, and names it', (_, channel, name) => {
    expect(draftRefusal(channel)).toBe(`${name} ${REASON}. Read each in the channel editor, and accept it there`);
    expect(openDrafts(channel)).toEqual([name]);
  });

  it('refuses an accepted script with a piece that was not converted', () => {
    expect(draftRefusal(source(step(acceptMirthDraft(draft('x', "notConverted('x', 'why');")))))).toContain("still has 1 piece of Mirth's script");
  });

  it('lets a channel pass whose drafts do not run', () => {
    const off = [destination({ enabled: false, responseTransformer: draft('x'), connectorType: 'JAVASCRIPT', properties: { script: draft('y') } })];
    expect(draftRefusal(source(step(draft('x'), 'Map', false)))).toBeNull();
    expect(draftRefusal({ ...EMPTY, destinations: off, transformers: [{ connectorId: 'd1', steps: [step(draft('z'))] }] })).toBeNull();
  });

  it('lets a channel pass whose drafts were accepted', () => {
    expect(draftRefusal(source(step(acceptMirthDraft(draft('x'))), step('return;')))).toBeNull();
  });

  it('names the first five of many', () => {
    const why = draftRefusal(source(...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => step(draft(name), name))));
    expect(why).toContain('step "e"');
    expect(why).not.toContain('step "f"');
    expect(why).toContain('; and 2 more.');
  });
});

describe('acceptedDrafts', () => {
  it('names one whose mark was taken away, also when it moved and got another name', () => {
    const before = source(step(draft('x')), step('return;', 'Next'));
    expect(acceptedDrafts(before, source(step(acceptMirthDraft(draft('x'))), step('return;', 'Next')))).toEqual(['Source transformer step "Map"']);
    expect(acceptedDrafts(before, source(step('return;', 'Next'), step(acceptMirthDraft(draft('x')), 'Moved')))).toEqual(['Source transformer step "Moved"']);
  });

  it('names one that was written anew in its place', () => {
    expect(acceptedDrafts(source(step(draft('x'))), source(step("$c('mine', 1);")))).toEqual(['Source transformer step "Map"']);
  });

  it('names none for a draft that is still one, was taken out, or was accepted before', () => {
    expect(acceptedDrafts(source(step(draft('x'))), source(step(draft('x', 'changed();'))))).toEqual([]);
    expect(acceptedDrafts(source(step(draft('x'))), source())).toEqual([]);
    expect(acceptedDrafts(source(step(draft('x'))), source(step('')))).toEqual([]);
    expect(acceptedDrafts(source(step(acceptMirthDraft(draft('x')))), source(step(acceptMirthDraft(draft('x')))))).toEqual([]);
  });

  it('does not take one draft for another with a different script in Mirth', () => {
    const before = source(step(draft('x'), 'A'), step(draft('y'), 'B'));
    expect(acceptedDrafts(before, source(step(draft('x'), 'A'), step(acceptMirthDraft(draft('y')), 'B')))).toEqual(['Source transformer step "B"']);
  });
});
