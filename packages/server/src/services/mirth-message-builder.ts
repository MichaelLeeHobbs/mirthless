// Mirth's Message Builder steps (#800): fields for a Message Builder step where they say the same, else the script they mean.
// Unlike a Mapper step, one that cannot read its mapping fails the message in Mirth, and so it does here.

import { fieldWrite } from '@galvanigraph/engine';
import { convertTarget, type MessageTarget, type MessageViews } from './mirth-expression.js';
import { convertExpressions, noFields, stepFields, stepScript, stepSettings, type ConvertedValue, type StepFields } from './mirth-mapper.js';
import { iteratedWrite } from './mirth-iterated-write.js';
import { dataTypes, templateText } from './mirth-outbound.js';

export interface BuilderContext {
  readonly transformer: Record<string, unknown>;
  readonly views: MessageViews;
  /** What GalvaniGraph parses `msg` as. */
  readonly dataType: string;
  readonly name: string;
  /** For a response transformer, which has no steps. */
  readonly asScript: boolean;
}

/** Whether a field of `msg` may be missing in a way that fails the whole expression in Mirth, where a step with fields takes the default. */
function canFail({ mapping }: ConvertedValue, views: MessageViews): boolean {
  if (mapping.kind !== 'field') return false;
  switch (views.msg.kind) {
    case 'hl7': return mapping.path.includes('[');
    case 'xml': return /\.\d+(?:\.|$)/.test(mapping.path);
    case 'object': return mapping.path.includes('.');
    default: return true;
  }
}

function storeScript(target: MessageTarget, { transformer, views, dataType, name }: BuilderContext, source: string): { readonly store: string } | string {
  const what = `The step "${name}" (Message Builder)`;
  if (target.loopParts !== null) {
    const store = iteratedWrite(views[target.message], target.loopParts, { message: target.message, what, path: source });
    return store === null ? `its target is ${source}, which is not one field of the message here` : { store };
  }
  if (target.path === null) return { store: `${target.message} = String(value);` };
  const write = fieldWrite({ path: target.path, message: target.message, dataType: target.message === 'msg' ? dataType : dataTypes(transformer)[1], what });
  if (!write.ok) return write.error.message;
  const guard = target.isOnlyRow ? `if (${target.message}.length > 1) throw new Error(${JSON.stringify(`${what} does not say which row it sets, and the message has more than one`)});\n  ` : '';
  return { store: guard + write.value };
}

/** Null when a step with fields does not say the same. */
function asFields(target: MessageTarget, value: ConvertedValue, { transformer, views, asScript }: BuilderContext): StepFields | null {
  const isSent = target.message === (templateText(transformer, 'outboundTemplate') === null ? 'msg' : 'tmp');
  if (target.path === null || target.loopParts !== null || asScript || !isSent || target.isOnlyRow || canFail(value, views)) return null;
  const fields = stepFields(value);
  return fields === null ? null : { ...noFields, type: 'MESSAGE_BUILDER', targetField: target.path, ...fields };
}

function asJavaScript(target: MessageTarget, value: ConvertedValue, context: BuilderContext, source: string): StepFields | string {
  const stored = storeScript(target, context, source);
  return typeof stored === 'string' ? stored : { ...noFields, type: 'JAVASCRIPT', script: stepScript(value, stored.store, 'throw') };
}

/** The step as GalvaniGraph runs it, or why it cannot. */
export function convertMessageBuilder(node: Record<string, unknown>, context: BuilderContext): StepFields | string {
  const { views } = context;
  const settings = stepSettings(node, 'messageSegment');
  if (settings.target.trim() === '') return 'it names no field to set';
  const target = convertTarget(settings.target, views);
  if (typeof target === 'string') return `its target ${target}`;
  const converted = convertExpressions(settings, views, 'throw');
  return typeof converted === 'string' ? converted : asFields(target, converted, context) ?? asJavaScript(target, converted, context, settings.target.trim());
}
