import { describe, expect, it } from 'vitest';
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
    ['XML', 'a tag that is not closed', '<ZEBRA', 'a tag is not closed at position 0'],
    ['XML', 'a comment that is not closed', '<a><!-- ZEBRA', 'Comment is not closed.'],
    ['XML', 'an entity with a bad name', '<!DOCTYPE a [<!ENTITY 1ZEBRA "x">]><a/>', 'cannot be read as XML'],
    ['XML', 'a reserved element name', '<a><constructor>ZEBRA</constructor></a>', 'cannot be read as XML'],
    ['HL7V2', 'text that is not HL7', 'ZEBRA^JANE', 'HL7 message must start with MSH'],
    ['HL7V2', 'an MSH-2 that is not one', 'MSH|ZEBRA^JANE|A', 'Invalid MSH-2 encoding characters: expected 3 to 5 distinct characters'],
    ['X12', 'text that is not X12', 'ZEBRA^JANE', 'X12 must start with a complete 106-character ISA segment'],
    ['DELIMITED', 'a quote that never closes', 'a,"ZEBRA', /never closes \(starts at character \d+\)$/],
  ])('%s, %s: names the fault and quotes nothing', (dataType, _fault, content, expected) => {
    const reason = reasonFor(content, dataType);

    if (typeof expected === 'string') expect(reason).toBe(expected);
    else expect(reason).toMatch(expected);
    expect(reason).not.toMatch(/ZEBRA|JANE|constructor/);
  });
});
