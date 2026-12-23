import { describe, expect, it } from 'vitest';
import { XML_REFERENCE_FAULT } from '@galvanigraph/core-util';
import { parseForSandbox } from '../data-type-handler.js';
import { parseFailureReason } from '../parse-failure.js';

function reasonFor(content: string, dataType: string): string {
  try {
    parseForSandbox(content, dataType);
  } catch (error) {
    return parseFailureReason(error, dataType);
  }
  throw new Error('the content was read');
}

describe('DATA-GEN-04: the reason a message cannot be read', () => {
  it.each([
    ['JSON', 'text that is not JSON', 'ZEBRA^JANE', 'unexpected character'],
    ['JSON', 'a word in place of a value', '{"name": ZEBRA}', 'unexpected character'],
    ['JSON', 'a missing comma', '{"name":"ZEBRA" "x":1}', /^Expected ',' or '}' after property value in JSON at position 16/],
    ['JSON', 'text after the end', '{"name":"ZEBRA"} ZEBRA', /^Unexpected non-whitespace character after JSON at position 17/],
    ['JSON', 'a string that never ends', '{"name":"ZEBRA', /^Unterminated string in JSON at position 14/],
    ['JSON', 'a message cut short', '{"name":"ZEBRA",', /JSON (input|at position 16)/],
    ['JSON', 'a name with no quotes', '{ZEBRA: 1}', /^Expected property name or '}' in JSON at position 1/],
    ['JSON', 'a line break in a string', '{"name":"ZEBRA\nJANE"}', /^Bad control character in string literal in JSON at position 14/],
    ['JSON', 'more levels than can be read', '['.repeat(100_000) + ']'.repeat(100_000), 'nested too deeply'],
    ['JSON', 'the word undefined', 'undefined', 'cannot be read as JSON'],
    ['XML', 'a tag that is not closed', '<ZEBRA', 'a tag is not closed at position 0'],
    ['XML', 'a comment that is not closed', '<a><!-- ZEBRA', 'Comment is not closed.'],
    ['XML', 'an entity with a bad name', '<!DOCTYPE a [<!ENTITY 1ZEBRA "x">]><a/>', 'cannot be read as XML'],
    ['XML', 'an entity that is too long', `<!DOCTYPE a [<!ENTITY ZEBRA "${'x'.repeat(10_001)}">]><a/>`, "an entity's size (10001) exceeds maximum allowed size (10000)"],
    ['XML', 'more entities than are allowed', `<!DOCTYPE a [${Array.from({ length: 101 }, (_, i) => `<!ENTITY ZEBRA${String(i)} "x">`).join('')}]><a/>`, 'Entity count (101) exceeds maximum allowed (100)'],
    ['XML', 'an entity of the DOCTYPE', '<!DOCTYPE a [<!ENTITY ZEBRA "JANE">]><a>&ZEBRA;</a>', XML_REFERENCE_FAULT.DOCTYPE_ENTITY],
    ['XML', 'a reference to a character that is not allowed', '<a>ZEBRA&#1;</a>', XML_REFERENCE_FAULT.CHARACTER],
    ['XML', 'an element named constructor', '<a><constructor>ZEBRA</constructor></a>', 'an element is named constructor, prototype or __proto__, which is not supported'],
    ['XML', 'an element named __proto__', '<a><__proto__>ZEBRA</__proto__></a>', 'an element is named constructor, prototype or __proto__, which is not supported'],
    ['XML', 'a root element named prototype', '<prototype>ZEBRA</prototype>', 'an element is named constructor, prototype or __proto__, which is not supported'],
    ['HL7V2', 'text that is not HL7', 'ZEBRA^JANE', 'HL7 message must start with MSH'],
    ['HL7V2', 'an MSH-2 that is not one', 'MSH|ZEBRA^JANE|A', 'Invalid MSH-2 encoding characters: expected 3 to 5 distinct characters'],
    ['X12', 'text that is not X12', 'ZEBRA^JANE', 'X12 must start with a complete 106-character ISA segment'],
    ['DELIMITED', 'a quote that never closes', 'a,"ZEBRA', /never closes \(starts at character \d+\)$/],
  ])('%s, %s: names the fault and quotes nothing', (dataType, _fault, content, expected) => {
    const reason = reasonFor(content, dataType);

    if (typeof expected === 'string') expect(reason).toBe(expected);
    else expect(reason).toMatch(expected);
    expect(reason).not.toMatch(/ZEBRA|JANE/);
  });

  it.each([
    ['JSON', "Unexpected identifier 'ZEBRA' in JSON at position 5", 'cannot be read as JSON'],
    ['JSON', "Unterminated string in 'ZEBRA' JSON at position 5", 'cannot be read as JSON'],
    ['XML', 'Comment is not closed. ZEBRA', 'cannot be read as XML'],
  ])('%s: a parser text it does not know does not pass: %s', (dataType, text, expected) => {
    expect(parseFailureReason(new SyntaxError(text), dataType)).toBe(expected);
  });
});
