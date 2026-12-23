import { acceptMirthDraft, mirthDraftText, type ChannelExportEntry } from '@galvanigraph/core-models';
import { describe, expect, it } from 'vitest';
import { acceptedDrafts, draftRefusal, openDrafts, withScriptsFromHere, type ScriptedChannel } from '../mirth-drafts.js';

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
    expect(openDrafts(channel)).toEqual([{ name, left: 0 }]);
    expect(withScriptsFromHere(channel as ChannelExportEntry, channel)).toEqual({ channel, kept: 0 });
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

  it('lets a channel pass where a Mapper took the place of a draft, whose text the step still holds', () => {
    const replaced: ScriptedChannel = { ...EMPTY, transformers: [{ connectorId: null, steps: [{ ...step(draft('x')), type: 'MAPPER' }] }] };
    expect(draftRefusal(replaced)).toBeNull();
    expect(openDrafts(replaced)).toEqual([]);
    expect(acceptedDrafts(source(step(draft('x'))), replaced)).toEqual([]);
  });

  it.each(['EXTERNAL_SCRIPT', 'javascript', 'RULE_BUILDER'])('refuses a step of the type %s, whose script the engine runs', (type) => {
    const channel: ScriptedChannel = { ...EMPTY, transformers: [{ connectorId: null, steps: [{ ...step(draft('x')), type }] }] };
    expect(draftRefusal(channel)).toContain(REASON);
  });

  it('refuses a rule of another type, but for one of the Rule Builder', () => {
    const ofType = (type: string): ScriptedChannel => ({ ...EMPTY, filters: [{ connectorId: null, rules: [{ ...step(draft('x')), type }] }] });
    expect(draftRefusal(ofType('EXTERNAL_SCRIPT'))).toContain(REASON);
    expect(draftRefusal(ofType('RULE_BUILDER'))).toBeNull();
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

  it('names one that was written anew, without its script in Mirth, after it moved or got another name', () => {
    expect(acceptedDrafts(source(step(draft('x'))), source(step("$c('mine', 1);", 'Renamed')))).toEqual(['Source transformer step "Renamed"']);
    const moved = source(step('return;', null), step("$c('a', 1);", null));
    expect(acceptedDrafts(source(step(draft('x'), null)), moved)).toEqual(['Source transformer step "Step 2"']);
  });

  it('names each of two that have the same script in Mirth, and only those that were accepted', () => {
    const before = source(step(draft('x'), 'A'), step(draft('x'), 'B'));
    const mine = acceptMirthDraft(draft('x'));
    expect(acceptedDrafts(before, source(step(mine, 'A'), step(draft('x'), 'B')))).toEqual(['Source transformer step "A"']);
    expect(acceptedDrafts(before, source(step(mine, 'A'), step(mine, 'B')))).toEqual(['Source transformer step "A"', 'Source transformer step "B"']);
    expect(acceptedDrafts(before, source(step(draft('x'), 'A'), step('own();', 'B')))).toEqual(['Source transformer step "B"']);
    expect(acceptedDrafts(before, source(step(mine, 'A')))).toEqual(['Source transformer step "A"']);
  });

  it('names an accepted copy of a draft that stays one, and not a script that was accepted before and is changed', () => {
    const before = source(step(draft('x'), 'A'), step(acceptMirthDraft(draft('x')), 'Old'));
    expect(acceptedDrafts(before, source(step(draft('x'), 'A'), step(acceptMirthDraft(draft('x', 'more();')), 'Old')))).toEqual([]);
    expect(acceptedDrafts(source(step(draft('x'), 'A')), source(step(draft('x'), 'A'), step(acceptMirthDraft(draft('x')), 'Copy')))).toEqual(['Source transformer step "Copy"']);
  });

  it('names one that lost its script in Mirth before it was accepted', () => {
    const cut = draft('x').split('\n').slice(0, 2).join('\n');
    expect(acceptedDrafts(source(step(draft('x'))), source(step(cut)))).toEqual([]);
    expect(acceptedDrafts(source(step(cut)), source(step(acceptMirthDraft(cut))))).toEqual(['Source transformer step "Map"']);
  });

  it('does not take a script of another place for the one that was written anew', () => {
    const elsewhere: ScriptedChannel = { ...EMPTY, filters: [{ connectorId: null, rules: [step('return true;')] }] };
    expect(acceptedDrafts(source(step(draft('x'))), elsewhere)).toEqual([]);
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

describe('openDrafts', () => {
  it('says how much of each is left to write, and names those that are off', () => {
    const two = draft('x', "notConverted('a', 'b'); notConverted('c', 'd');");
    expect(openDrafts(source(step(two, 'A', false), step(draft('y'), 'B'), step('return;', 'C')))).toEqual([{ name: 'Source transformer step "A"', left: 2 }, { name: 'Source transformer step "B"', left: 0 }]);
  });
});

describe('withScriptsFromHere', () => {
  const MINE = acceptMirthDraft(draft('x', '$c("mine", 1);'));
  const inFile = (channel: ScriptedChannel): ChannelExportEntry => channel as ChannelExportEntry;

  it.each<[string, (script: string) => ScriptedChannel]>([
    ['a channel script', (script) => ({ ...EMPTY, scripts: [{ scriptType: 'DEPLOY', script }] })],
    ['a filter rule', (script) => ({ ...EMPTY, filters: [{ connectorId: null, rules: [step(script)] }] })],
    ['a JavaScript source', (script) => ({ ...EMPTY, sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script, pollingIntervalMs: 5 } })],
    ['a JavaScript destination', (script) => ({ ...EMPTY, destinations: [destination({ connectorType: 'JAVASCRIPT', properties: { script } })] })],
    ['a response transformer', (script) => ({ ...EMPTY, destinations: [destination({ responseTransformer: script })] })],
  ])('keeps %s that someone accepted', (_, having) => {
    expect(withScriptsFromHere(inFile(having(draft('x'))), having(MINE))).toEqual({ channel: having(MINE), kept: 1 });
  });

  it('knows a step by its script in Mirth, wherever it is among the steps and whatever its name', () => {
    const { channel, kept } = withScriptsFromHere(inFile(source(step(draft('new'), 'New'), step(draft('x'), 'Renamed'))), source(step(MINE)));
    expect(kept).toBe(1);
    expect(channel.transformers[0]?.steps).toEqual([step(draft('new'), 'New'), step(MINE, 'Renamed')]);
  });

  it('knows the destination of a stored step by its number', () => {
    const here: ScriptedChannel = { ...EMPTY, destinations: [destination()], transformers: [{ connectorId: 'd1', steps: [step(MINE)] }] };
    const file = (metaDataId: number): ChannelExportEntry => inFile({ ...EMPTY, destinations: [destination({ id: undefined, metaDataId })], transformers: [{ connectorId: null, metaDataId, steps: [step(draft('x'))] }] });
    expect(withScriptsFromHere(file(1), here).kept).toBe(1);
    expect(withScriptsFromHere(file(2), here).kept).toBe(0);
  });

  it('keeps an open draft with what someone wrote in it', () => {
    const begun = draft('x', '$c("begun", 1);');
    expect(withScriptsFromHere(inFile(source(step(draft('x')))), source(step(begun))).channel.transformers[0]?.steps[0]?.script).toBe(begun);
  });

  it('takes the new draft where the script changed in Mirth, where there are two versions here, and for a script of another place', () => {
    const file = inFile(source(step(draft('y'))));
    expect(withScriptsFromHere(file, source(step(MINE)))).toEqual({ channel: file, kept: 0 });
    const same = inFile(source(step(draft('x'))));
    expect(withScriptsFromHere(same, source(step(MINE), step(draft('x', '$c("other", 1);')))).kept).toBe(0);
    expect(withScriptsFromHere(same, { ...EMPTY, filters: [{ connectorId: null, rules: [step(MINE)] }] }).kept).toBe(0);
  });
});
