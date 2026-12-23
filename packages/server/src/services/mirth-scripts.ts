// The scripts of a Mirth channel in GalvaniGraph's API, each a draft unless it means the same here (#819, D-532).

import { mirthDraftText, readMirthDraft } from '@galvanigraph/core-models';
import type { MessageViews } from './mirth-expression.js';
import { convertScripts, namesLeftBehind, type ScriptRole } from './mirth-script/convert-script.js';

interface Scripted {
  readonly enabled: boolean;
  readonly type: string;
  readonly script: string | null;
}

/** Names that Mirth's other scripts of the connector give a value, and why a script here does not see them. */
export type NamesElsewhere = ReadonlyMap<string, string>;

const NONE: NamesElsewhere = new Map();
const NOT_THERE = { kind: 'unreadable', why: 'reads a message that is not in this script in Mirth' } as const;

function isScript({ type, script }: Scripted): boolean {
  return type === 'JAVASCRIPT' && (script ?? '').trim() !== '';
}

/** The names that the enabled rules set without declaring them. */
function namesOf(rules: readonly Scripted[], why: (name: string) => string): NamesElsewhere {
  const names = rules.filter((rule) => rule.enabled && isScript(rule)).flatMap((rule) => namesLeftBehind(rule.script ?? ''));
  return new Map(names.map((name) => [name, why(name)]));
}

/** What a transformer of Mirth's knows from the filter that ran before it. */
export function namesFromFilter(rules: readonly Scripted[]): NamesElsewhere {
  return namesOf(rules, (name) => `the filter sets ${name}, and a transformer here does not see the variables of the filter: put the value into $co there and read it here`);
}

/** Each rule is a function of its own, in Mirth too. `counters`: the names that the Iterators of the filter count with. */
export function convertedRules<T extends Scripted>(rules: readonly T[], views: MessageViews, counters: ReadonlySet<string>): ReadonlyMap<T, string> {
  return new Map(rules.filter(isScript).map((rule) => {
    const elsewhere = namesOf(rules.filter((other) => other !== rule), (name) => `another rule of the filter sets ${name}, and a rule here sees only its own variables: work it out in this rule`);
    return [rule, convertScripts([rule.script ?? ''], { role: 'filter', views: { ...views, tmp: NOT_THERE }, elsewhere, counters })[0]!.script];
  }));
}

export interface StepContext {
  readonly role: 'transformer' | 'response';
  readonly views: MessageViews;
  /** The names that the Iterators of the transformer count with. */
  readonly counters: ReadonlySet<string>;
  readonly elsewhere?: NamesElsewhere;
}

/** Scripts of steps that share their variables. A step that is off is read among them all, and changes nothing of the others. */
export function convertedSteps<T extends Scripted>(steps: readonly T[], { elsewhere = NONE, ...context }: StepContext): ReadonlyMap<T, string> {
  const all = steps.filter(isScript);
  const enabled = all.filter((step) => step.enabled);
  const converted = (these: readonly T[]): ReadonlyArray<readonly [T, string]> => {
    const scripts = convertScripts(these.map(({ script }) => script ?? ''), { ...context, elsewhere });
    return these.map((step, at) => [step, scripts[at]!.script] as const);
  };
  return new Map([...(enabled.length === all.length ? [] : converted(all)), ...converted(enabled)]);
}

/** A script that has no message of a type: the channel's own and those of the JavaScript connectors. */
export function convertedScript(script: string, role: Exclude<ScriptRole, 'filter' | 'transformer' | 'response'>): string {
  return convertScripts([script], { role, views: { msg: NOT_THERE, tmp: NOT_THERE }, elsewhere: NONE })[0]!.script;
}

/** `made` out of several scripts, as one draft when any of them is. */
export function draftWhenAny(scripts: readonly string[], made: string, original: () => string): string {
  const drafts = scripts.map(readMirthDraft).filter((draft) => draft !== null);
  return drafts.length === 0 ? made : mirthDraftText({ script: made, notes: [...new Set(drafts.flatMap(({ notes }) => notes))], original: original() });
}

/** The steps of a response transformer as the one script that a destination has. */
export function joinedDraft(parts: ReadonlyArray<{ readonly name: string | null; readonly script: string | null }>, made: string): string {
  return draftWhenAny(parts.map(({ script }) => script ?? ''), made, () => parts.map(({ name, script }) => {
    const draft = readMirthDraft(script ?? '');
    return `// Step "${name ?? ''}"${draft === null ? ', made by the import' : ''}\n${draft?.original ?? script ?? ''}`;
  }).join('\n'));
}
