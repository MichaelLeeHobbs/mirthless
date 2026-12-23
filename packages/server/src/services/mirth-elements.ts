// The filter rules and transformer steps of a Mirth export, as they are listed there.

import { scriptLines } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import { getNestedRecord, getString, toRecordList } from './mirth-xml.js';

export interface ScriptElement {
  /** Mirth 3.4+ element class without its package (`JavaScriptStep`); null for the 3.x `<step>` form. */
  readonly className: string | null;
  readonly node: Record<string, unknown>;
}

/** Its number among its siblings: in an Iterator, the last of `0-1`. */
function position({ node }: ScriptElement): number {
  return Number(getString(node, 'sequenceNumber')?.split('-').at(-1) ?? 0) || 0;
}

/** One child per element, named by its class (`com.mirth.connect.plugins.javascriptstep.JavaScriptStep`). */
function listed(elements: Record<string, unknown>): readonly ScriptElement[] {
  const result: ScriptElement[] = [];
  for (const [key, value] of Object.entries(elements)) {
    if (key.startsWith('@_')) continue;
    const className = key.slice(key.lastIndexOf('.') + 1);
    for (const node of toRecordList(value)) result.push({ className, node });
  }
  return result.sort((a, b) => position(a) - position(b));
}

/**
 * Filter rules and transformer steps. Mirth 3.4+ lists them under `<elements>`. Earlier versions
 * use `<steps><step>` and `<rules><rule>` with a `<type>` child.
 */
export function scriptElements(container: Record<string, unknown>, legacyKey: 'steps' | 'rules', legacyChild: 'step' | 'rule'): readonly ScriptElement[] {
  const elements = container['elements'];
  if (isPlainObject(elements)) return listed(elements);
  const legacy = container[legacyKey] ?? container[legacyChild];
  const list = isPlainObject(legacy) ? toRecordList(legacy[legacyChild]) : toRecordList(legacy);
  return list.map((node) => ({ className: null, node }));
}

/** The steps or rules in an Iterator. */
export function childElements(iterator: Record<string, unknown>): readonly ScriptElement[] {
  return listed(getNestedRecord(getNestedRecord(iterator, 'properties') ?? {}, 'children') ?? {});
}

function mirthType({ className, node }: ScriptElement): string {
  return (className ?? (getString(node, 'type') || 'JAVASCRIPT')).toUpperCase().replace(/\s+/g, '_');
}

/** Mirth 3.x and plugins keep a step of any type as the script that Mirth runs, as an `XSLT Step`. */
function typeOfOther({ node }: ScriptElement, type: string): string {
  return (getString(node, 'script') ?? '').trim() !== '' ? 'JAVASCRIPT' : type;
}

export function stepType(element: ScriptElement): string {
  const type = mirthType(element);
  if (type.includes('JAVASCRIPT') || type === 'STEP_BUILDER') return 'JAVASCRIPT';
  if (type.includes('MAPPER')) return 'MAPPER';
  if (type.includes('MESSAGE_BUILDER') || type === 'MESSAGEBUILDERSTEP') return 'MESSAGE_BUILDER';
  return type === 'ITERATORSTEP' ? 'ITERATOR' : typeOfOther(element, type);
}

/** Mirth 4.x `RuleBuilderRule` and older `Rule Builder` rules are RULE_BUILDER. */
export function ruleType(element: ScriptElement): string {
  const type = mirthType(element);
  if (type.includes('JAVASCRIPT')) return 'JAVASCRIPT';
  if (type === 'RULEBUILDERRULE' || type === 'RULE_BUILDER') return 'RULE_BUILDER';
  return type === 'ITERATORRULE' ? 'ITERATOR' : typeOfOther(element, type);
}

/** Each line after `start`. A name or a script from outside may have any of the characters that end a line of JavaScript. */
export function linesAfter(start: string, text: string): string {
  return scriptLines(text).map((line) => start + line).join('\n');
}

/** For a step or a rule with no equivalent, so that it fails every message instead of being skipped (D-207). `settings` is what someone needs to rewrite it. */
export function failingScript(what: string, settings = ''): string {
  const comment = settings === '' ? '' : `\n// In Mirth:\n${linesAfter('//   ', settings)}`;
  return `throw new Error(${JSON.stringify(`Not imported from Mirth: ${what}. Rewrite it here.`)});${comment}`;
}
