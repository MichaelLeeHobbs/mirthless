// The scripts of a channel that are drafts of a Mirth import (D-532): which may not run yet, which a
// save accepts, and which of a file's a person has worked on here already.

import { isOpenMirthDraft, mirthDraftRefusal, notConvertedCount, readMirthDraft, type ChannelExportEntry } from '@galvanigraph/core-models';
import { plural } from '@galvanigraph/core-util';
import { runsOwnScript } from '@galvanigraph/engine';
import {
  CHANNEL_SCRIPT_NAMES, JAVASCRIPT_SOURCE_NAME, destinationOf, isSourceStage, javascriptDestinationName, responseTransformerName, ruleName, stageName, stepName, type StageRef,
} from './script-names.js';

interface NamedScript {
  /** A step or rule of another type keeps the text of a script it was before. */
  readonly type?: string | undefined;
  readonly enabled: boolean;
  readonly name: string | null;
  readonly script: string | null;
}

interface ScriptedDestination {
  readonly id?: string | null | undefined;
  readonly metaDataId?: number | null | undefined;
  readonly name: string;
  readonly enabled: boolean;
  readonly connectorType: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly responseTransformer?: string | null | undefined;
}

/** A stored channel, or one in a file. */
export interface ScriptedChannel {
  readonly sourceConnectorType: string;
  readonly sourceConnectorProperties: Readonly<Record<string, unknown>>;
  readonly scripts: ReadonlyArray<{ readonly scriptType: string; readonly script: string }>;
  readonly destinations: readonly ScriptedDestination[];
  readonly filters: ReadonlyArray<StageRef & { readonly rules: readonly NamedScript[] }>;
  readonly transformers: ReadonlyArray<StageRef & { readonly steps: readonly NamedScript[] }>;
}

interface PlacedScript {
  readonly name: string;
  /** What kind of script it is and whose, by the number of the destination, which a copy and another import keep. */
  readonly place: string;
  readonly script: string;
  /** Whether it runs when the channel does. */
  readonly runs: boolean;
}

function scriptOf(properties: Readonly<Record<string, unknown>>): string {
  return typeof properties['script'] === 'string' ? properties['script'] : '';
}

function placeOf(kind: 'channel' | 'filter' | 'transformer' | 'script' | 'response', whose: string | number | null | undefined): string {
  return `${kind} ${String(whose ?? 'source')}`;
}

function stageOf(kind: 'filter' | 'transformer', destinations: readonly ScriptedDestination[], stage: StageRef): string {
  return placeOf(kind, isSourceStage(stage) ? null : destinationOf(destinations, stage)?.metaDataId);
}

function stageScripts(channel: ScriptedChannel): readonly PlacedScript[] {
  const placed = (kind: 'filter' | 'transformer', stage: StageRef, scripts: readonly NamedScript[], nameOf: typeof ruleName): readonly PlacedScript[] => {
    const isOn = isSourceStage(stage) || destinationOf(channel.destinations, stage)?.enabled !== false;
    const place = stageOf(kind, channel.destinations, stage);
    const isRun = (type = 'JAVASCRIPT'): boolean => runsOwnScript(kind === 'filter' ? 'rule' : 'step', type);
    return scripts.map(({ type, enabled, name, script }, at) => ({ place, name: nameOf(stageName(channel.destinations, stage), name, at), script: isRun(type) ? script ?? '' : '', runs: enabled && isOn }));
  };
  return [
    ...channel.filters.flatMap((filter) => placed('filter', filter, filter.rules, ruleName)),
    ...channel.transformers.flatMap((transformer) => placed('transformer', transformer, transformer.steps, stepName)),
  ];
}

function placedScripts(channel: ScriptedChannel): readonly PlacedScript[] {
  return [
    ...channel.scripts.map(({ scriptType, script }) => ({ name: CHANNEL_SCRIPT_NAMES[scriptType] ?? scriptType, place: placeOf('channel', scriptType), script, runs: true })),
    ...(channel.sourceConnectorType === 'JAVASCRIPT' ? [{ name: JAVASCRIPT_SOURCE_NAME, place: placeOf('script', null), script: scriptOf(channel.sourceConnectorProperties), runs: true }] : []),
    ...stageScripts(channel),
    ...channel.destinations.flatMap(({ metaDataId, name, enabled, connectorType, properties, responseTransformer }) => [
      ...(connectorType === 'JAVASCRIPT' ? [{ name: javascriptDestinationName(name), place: placeOf('script', metaDataId), script: scriptOf(properties), runs: enabled }] : []),
      { name: responseTransformerName(name), place: placeOf('response', metaDataId), script: responseTransformer ?? '', runs: enabled },
    ]),
  ];
}

const MOST_NAMED = 5;

/** Why the channel may not be deployed or enabled, or null. A script that is off, or whose destination is, does not run and stops nothing. */
export function draftRefusal(channel: ScriptedChannel): string | null {
  const refused = placedScripts(channel).flatMap(({ name, script, runs }) => {
    const why = runs ? mirthDraftRefusal(script) : null;
    return why === null ? [] : [`${name} ${why}`];
  });
  if (refused.length === 0) return null;
  const more = refused.length > MOST_NAMED ? `; and ${String(refused.length - MOST_NAMED)} more` : '';
  return `${refused.slice(0, MOST_NAMED).join('; ')}${more}. Read each in the channel editor, and accept it there`;
}

/** The names of the scripts that are a draft nobody has accepted, those that are off too, each with how much is left to write. */
export function openDrafts(channel: ScriptedChannel): readonly string[] {
  return placedScripts(channel).filter(({ script }) => isOpenMirthDraft(script)).map(({ name, script }) => {
    const left = notConvertedCount(script);
    return left === 0 ? name : `${name} (${plural(left, 'piece')} to write)`;
  });
}

interface ReadScript extends PlacedScript {
  readonly isOpen: boolean;
  /** Its script in Mirth, or null. */
  readonly original: string | null;
}

function readScripts(channel: ScriptedChannel): readonly ReadScript[] {
  return placedScripts(channel).filter(({ script }) => script.trim() !== '')
    .map((placed) => ({ ...placed, isOpen: isOpenMirthDraft(placed.script), original: readMirthDraft(placed.script)?.original ?? null }));
}

/** `from` without one for each of `taken` that is the same by `key`. */
function without(from: readonly ReadScript[], taken: readonly ReadScript[], key: 'name' | 'script'): readonly ReadScript[] {
  const left = [...taken];
  return from.filter((one) => {
    const at = left.findIndex((other) => other.place === one.place && other[key] === one[key]);
    if (at !== -1) left.splice(at, 1);
    return at === -1;
  });
}

/** The scripts that took the place of drafts and no longer have Mirth's with them. */
function successors(drafts: readonly ReadScript[], written: readonly ReadScript[]): readonly ReadScript[] {
  const left = written.filter(({ isOpen, original }) => !isOpen && original === null);
  return drafts.flatMap((draft) => {
    const here = left.filter(({ place }) => place === draft.place);
    const converted = readMirthDraft(draft.script)?.script.trim();
    const found = here.find(({ script }) => script.trim() === converted) ?? here.find(({ name }) => name === draft.name) ?? here[0];
    if (found === undefined) return [];
    left.splice(left.indexOf(found), 1);
    return [found];
  });
}

/**
 * The drafts that a change of the channel makes scripts in use, by the names they have then, also one that
 * was written anew in its place. One that is gone was not accepted.
 */
export function acceptedDrafts(before: ScriptedChannel, after: ScriptedChannel): readonly string[] {
  const [was, now] = [readScripts(before), readScripts(after)];
  const [gone, written] = [without(was, now, 'script'), without(now, was, 'script')];
  const originals = new Set(was.filter(({ isOpen }) => isOpen).map(({ original }) => original));
  const accepted: ReadScript[] = [];
  const replaced: ReadScript[] = [];
  for (const original of originals) {
    const of = (scripts: readonly ReadScript[], isOpen: boolean): readonly ReadScript[] => scripts.filter((one) => one.isOpen === isOpen && one.original === original);
    const inUse = original === null ? [] : without(of(written, false), of(gone, false), 'name');
    accepted.push(...inUse);
    const drafts = without(of(was, true), [...of(now, true), ...inUse], 'name');
    replaced.push(...drafts.slice(0, Math.max(0, of(was, true).length - of(now, true).length - inUse.length)));
  }
  return [...accepted, ...successors(replaced, written)].map(({ name }) => name);
}

/** The channel with `change` made to every script it has. */
function withScripts(channel: ChannelExportEntry, change: (place: string, script: string) => string): ChannelExportEntry {
  const changed = <T extends NamedScript>(place: string, scripts: readonly T[]): T[] => scripts.map((s) => (s.script === null ? s : { ...s, script: change(place, s.script) }));
  const inProperties = (type: string, properties: Record<string, unknown>, place: string): Record<string, unknown> =>
    (type === 'JAVASCRIPT' && typeof properties['script'] === 'string' ? { ...properties, script: change(place, properties['script']) } : properties);
  return {
    ...channel,
    scripts: channel.scripts.map((s) => ({ ...s, script: change(placeOf('channel', s.scriptType), s.script) })),
    sourceConnectorProperties: inProperties(channel.sourceConnectorType, channel.sourceConnectorProperties, placeOf('script', null)),
    filters: channel.filters.map((f) => ({ ...f, rules: changed(stageOf('filter', channel.destinations, f), f.rules) })),
    transformers: channel.transformers.map((t) => ({ ...t, steps: changed(stageOf('transformer', channel.destinations, t), t.steps) })),
    destinations: channel.destinations.map((d) => ({
      ...d,
      properties: inProperties(d.connectorType, d.properties, placeOf('script', d.metaDataId)),
      ...(typeof d.responseTransformer === 'string' ? { responseTransformer: change(placeOf('response', d.metaDataId), d.responseTransformer) } : {}),
    })),
  };
}

function originKey(place: string, script: string): string | null {
  const original = readMirthDraft(script)?.original;
  return original === undefined ? null : `${place}\n${original}`;
}

/** What the drafts of this channel have become, by where each is and its script in Mirth; null where two of them went different ways. */
function workedOn(here: ScriptedChannel): ReadonlyMap<string, string | null> {
  const found = new Map<string, string | null>();
  for (const { place, script } of placedScripts(here)) {
    const key = originKey(place, script);
    if (key !== null) found.set(key, found.has(key) && found.get(key) !== script ? null : script);
  }
  return found;
}

/** A channel from another import of a file, with the scripts that a person has worked on here since, where Mirth's own script is still the same. */
export function withScriptsFromHere(channel: ChannelExportEntry, here: ScriptedChannel): { readonly channel: ChannelExportEntry; readonly kept: number } {
  const known = workedOn(here);
  let kept = 0;
  const result = withScripts(channel, (place, script) => {
    const key = originKey(place, script);
    const mine = key === null ? null : known.get(key) ?? null;
    if (mine === null || mine === script) return script;
    kept++;
    return mine;
  });
  return { channel: result, kept };
}
