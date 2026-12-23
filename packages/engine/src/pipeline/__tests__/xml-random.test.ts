import { describe, expect, it } from 'vitest';
import { checkRandom, FIRST_SEED } from '../../../../test-random.js';
import { parseForSandbox, serializeTransformed } from '../data-type-handler.js';
import { malformedXml, randomXml } from './support/random-xml.js';

type Obj = Record<string, unknown>;

/** A message as a script gets it. */
function read(xml: string): Obj {
  return JSON.parse(JSON.stringify(parseForSandbox(xml, 'XML'))) as Obj;
}

const PARTS = Array.from({ length: 10 }, (_, part) => part);
const EACH = 50;

function eachSeed(part: number, check: (seed: number) => void): void {
  for (let seed = FIRST_SEED + part * EACH; seed < FIRST_SEED + (part + 1) * EACH; seed++) check(seed);
}

describe('random XML messages (#344)', () => {
  it.each(PARTS)('go out as they came but for the value a script sets, part %i', (part) => {
    eachSeed(part, (seed) => {
      const { text: xml, changed } = randomXml(seed);
      checkRandom(seed, xml, () => {
        const message = read(xml);
        expect(serializeTransformed(message, xml, 'XML')).toBe(xml);

        const root = message['o'] as Obj;
        expect(root['id']).toBe('1');
        root['id'] = '2';
        expect(serializeTransformed(message, xml, 'XML')).toBe(changed);
      });
    });
  });

  /** Undefined for a message that is refused. */
  function withAnElementAdded(xml: string): string | undefined {
    try {
      const message = read(xml);
      message['added'] = '2';
      return serializeTransformed(message, xml, 'XML');
    } catch {
      return undefined;
    }
  }

  it.each(PARTS)('are refused or keep every text once when they are malformed, part %i', (part) => {
    let written = 0;
    eachSeed(part, (seed) => {
      const { text, marks } = malformedXml(seed);
      const out = withAnElementAdded(text);
      if (out === undefined) return;
      written += 1;
      checkRandom(seed, text, () => { expect(marks.map((mark) => [mark, out.split(mark).length - 1])).toEqual(marks.map((mark) => [mark, 1])); });
    });

    expect(written).toBeGreaterThan(0);
  });
});
