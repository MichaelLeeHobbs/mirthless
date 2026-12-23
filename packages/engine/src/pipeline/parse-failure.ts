import { XML_REFERENCE_FAULT } from '@galvanigraph/core-util';

/** V8's texts that quote nothing. Its others, such as `Unexpected token`, hold a part of what it read. */
const JSON_FAULTS = [
  "Expected property name or '}' in",
  'Expected double-quoted property name in',
  "Expected ':' after property name in",
  "Expected ',' or '}' after property value in",
  "Expected ',' or ']' after array element in",
  'Unterminated string in',
  'Unterminated fractional number in',
  'Exponent part is missing a number in',
  'No number after minus sign in',
  'Unexpected number in',
  'Unexpected string in',
  'Bad control character in string literal in',
  'Bad escaped character in',
  'Bad Unicode escape in',
  'Unexpected non-whitespace character after',
] as const;
const JSON_POSITION = /^ JSON at position \d+(?: \(line \d+ column \d+\))?$/;

const XML_FAULTS: readonly string[] = [
  ...Object.values(XML_REFERENCE_FAULT),
  'Closing Tag is not closed.',
  'Comment is not closed.',
  'CDATA is not closed.',
  'Pi Tag is not closed.',
  'Invalid DOCTYPE',
  'Unclosed DOCTYPE',
  'Invalid Tag instead of DOCTYPE',
  'Multiple DOCTYPE declarations found.',
  'Unterminated entity value',
  'External entities are not supported',
  'Parameter entities are not supported',
  'Maximum nested tags exceeded',
];
/** The library refuses these names whatever its options say. In an object they would reach its prototype. */
const XML_RESERVED_NAME = /^\[SECURITY\] Invalid name: "(?:constructor|prototype|__proto__)" /;
const XML_ENTITY_COUNT = /^Entity count \(\d+\) exceeds maximum allowed \(\d+\)$/;
const XML_OPEN_TAG = /^readTagExp returned undefined at position (\d+)\./;
const XML_ENTITY_SIZE = /^Entity ".*" (size \(\d+\) exceeds maximum allowed size \(\d+\))$/s;

function jsonReason(text: string): string {
  if (text === 'Unexpected end of JSON input') return text;
  if (text === 'Maximum call stack size exceeded') return 'nested too deeply';
  if (text.startsWith('Unexpected token')) return 'unexpected character';
  const fault = JSON_FAULTS.find((known) => text.startsWith(known));
  return fault !== undefined && JSON_POSITION.test(text.slice(fault.length)) ? text : 'cannot be read as JSON';
}

function xmlReason(text: string): string {
  if (XML_FAULTS.includes(text) || XML_ENTITY_COUNT.test(text)) return text;
  if (XML_RESERVED_NAME.test(text)) return 'an element is named constructor, prototype or __proto__, which is not supported';
  const position = XML_OPEN_TAG.exec(text)?.[1];
  if (position !== undefined) return `a tag is not closed at position ${position}`;
  const size = XML_ENTITY_SIZE.exec(text)?.[1];
  return size === undefined ? 'cannot be read as XML' : `an entity's ${size}`;
}

/**
 * The reason is stored, logged and sent in alerts, so it holds no text of the
 * message (DATA-GEN-04). The JSON and XML parsers quote what they read, so only
 * the texts of theirs known to quote nothing pass. The other types are read by
 * core-util, whose errors never quote the message.
 */
export function parseFailureReason(error: unknown, dataType: string): string {
  const text = error instanceof Error ? error.message : String(error);
  switch (dataType) {
    case 'JSON': return jsonReason(text);
    case 'XML': return xmlReason(text);
    default: return text;
  }
}
