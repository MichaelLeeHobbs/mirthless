// The scripts of a channel that are drafts of a Mirth import (D-532): which may not run yet, which a
// save accepts, and which of a file's a person has worked on here already.

import { isOpenMirthDraft, mirthDraftRefusal, readMirthDraft } from '@galvanigraph/core-models';
import {
  CHANNEL_SCRIPT_NAMES, JAVASCRIPT_SOURCE_NAME, destinationOf, isSourceStage, javascriptDestinationName, responseTransformerName, ruleName, stageName, stepName, type StageRef,
} from './script-names.js';

interface NamedScript {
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
  readonly script: string;
  /** Whether it runs when the channel does. */
  readonly runs: boolean;
}

function scriptOf(properties: Readonly<Record<string, unknown>>): string {
  return typeof properties['script'] === 'string' ? properties['script'] : '';
}

function stageScripts(channel: ScriptedChannel): readonly PlacedScript[] {
  const placed = (stage: StageRef, scripts: readonly NamedScript[], nameOf: typeof ruleName): readonly PlacedScript[] => {
    const isOn = isSourceStage(stage) || destinationOf(channel.destinations, stage)?.enabled !== false;
    return scripts.map(({ enabled, name, script }, at) => ({ name: nameOf(stageName(channel.destinations, stage), name, at), script: script ?? '', runs: enabled && isOn }));
  };
  return [
    ...channel.filters.flatMap((filter) => placed(filter, filter.rules, ruleName)),
    ...channel.transformers.flatMap((transformer) => placed(transformer, transformer.steps, stepName)),
  ];
}

function placedScripts(channel: ScriptedChannel): readonly PlacedScript[] {
  return [
    ...channel.scripts.map(({ scriptType, script }) => ({ name: CHANNEL_SCRIPT_NAMES[scriptType] ?? scriptType, script, runs: true })),
    ...(channel.sourceConnectorType === 'JAVASCRIPT' ? [{ name: JAVASCRIPT_SOURCE_NAME, script: scriptOf(channel.sourceConnectorProperties), runs: true }] : []),
    ...stageScripts(channel),
    ...channel.destinations.flatMap(({ name, enabled, connectorType, properties, responseTransformer }) => [
      ...(connectorType === 'JAVASCRIPT' ? [{ name: javascriptDestinationName(name), script: scriptOf(properties), runs: enabled }] : []),
      { name: responseTransformerName(name), script: responseTransformer ?? '', runs: enabled },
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

/** The names of the scripts that are a draft nobody has accepted, those that are off too. */
export function openDrafts(channel: ScriptedChannel): readonly string[] {
  return placedScripts(channel).filter(({ script }) => isOpenMirthDraft(script)).map(({ name }) => name);
}

/** The drafts that a change of the channel makes scripts in use, also one that was written anew in its place. One that is gone was not accepted. */
export function acceptedDrafts(before: ScriptedChannel, after: ScriptedChannel): readonly string[] {
  const now = placedScripts(after);
  return placedScripts(before).flatMap((draft) => {
    if (!isOpenMirthDraft(draft.script)) return [];
    const original = readMirthDraft(draft.script)?.original;
    const isOpen = now.some(({ script }) => isOpenMirthDraft(script) && readMirthDraft(script)?.original === original);
    const successor = now.find(({ script }) => original !== undefined && readMirthDraft(script)?.original === original) ?? now.find(({ name, script }) => name === draft.name && script.trim() !== '');
    return isOpen || successor === undefined || isOpenMirthDraft(successor.script) ? [] : [successor.name];
  });
}
