import { fillPlaceholders, recordLookup } from '@galvanigraph/core-util';
import { variableNames, wholeCharacters, type ConnectorMessage } from './base.js';

/** Looked up before the message's variables. */
const BUILT_IN: ReadonlyMap<string, (content: string, message: ConnectorMessage) => string> = new Map([
  ['msg', (content) => content],
  ['messageId', (_content, message) => String(message.messageId)],
  ['channelId', (_content, message) => message.channelId],
  ['metaDataId', (_content, message) => String(message.metaDataId)],
]);

export function substituteTemplate(template: string, content: string, message: ConnectorMessage): string {
  const variables = recordLookup(message.variables ?? {});
  return wholeCharacters(fillPlaceholders(template, (name) => BUILT_IN.get(name)?.(content, message) ?? variables(name)));
}

/** The names {@link substituteTemplate} looks up in the message's variables. */
export function templateVariables(templates: readonly string[]): readonly string[] {
  return variableNames(templates).filter((name) => !BUILT_IN.has(name));
}
