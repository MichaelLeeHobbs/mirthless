const JSON_FAULT = /^(?!Unexpected token)[^"]* JSON at position \d+(?: \(line \d+ column \d+\))?$/;
const JSON_ENDS_EARLY = 'Unexpected end of JSON input';

const XML_FAULT = new RegExp(`^(?:${[
  '(?:Closing Tag|Comment|CDATA|Pi Tag) is not closed\\.',
  'Unclosed DOCTYPE',
  'Multiple DOCTYPE declarations found\\.',
  'External entities are not supported',
  'Parameter entities are not supported',
  'Maximum nested tags exceeded',
  'Entity count \\(\\d+\\) exceeds maximum allowed \\(\\d+\\)',
].join('|')})$`);
const XML_OPEN_TAG = /^readTagExp returned undefined at position (\d+)\./;

function jsonReason(text: string): string {
  return JSON_FAULT.test(text) || text === JSON_ENDS_EARLY ? text : 'unexpected character';
}

function xmlReason(text: string): string {
  if (XML_FAULT.test(text)) return text;
  const position = XML_OPEN_TAG.exec(text)?.[1];
  return position === undefined ? 'cannot be read as XML' : `a tag is not closed at position ${position}`;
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
