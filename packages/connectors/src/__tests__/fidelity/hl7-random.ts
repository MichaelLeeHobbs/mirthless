import { seededRandom } from '@galvanigraph/core-util';
import { dice, type Dice } from '../../../../test-random.js';

export interface RandomMessage {
  readonly text: string;
  /** As the engine reads them. */
  readonly segments: readonly string[];
}

const DELIMITERS = ['|', '^', '~', '\\', '&', '#', '$', '*', '%', '!', '@', '+', '.', '?', '(', '[', '/', ':', ';', '='];
const NAMES = ['PID', 'PV1', 'OBX', 'OBX', 'NTE', 'ZZZ', 'Z01', 'QQQ', 'MSH'];
/** No path names them. After a line feed they are text of the field before. */
const ODD_NAMES = ['pid', 'Z1', 'MSHX', 'MSH#^', ' PID', 'text', ''];
/** None of them a delimiter or a control character, so that the model needs no rules for them. */
const WORDS = ['A', 'TESTER', '000123', '1', 'x y', ' ', '  a ', 'é', 'ß', '患者', '😀', '""', '"', "'", '<b>', '-', '_', '\t', '{}', 'MSH', 'PID'];
/** A line feed in a text must not stand before what looks like a segment. */
const LINE_FEEDS = ['\nnext line', '\n  indented', '\n-'];

function value({ below, pick }: Dice, escape: string): string {
  switch (below(8)) {
    case 0:
    case 1:
    case 2: return '';
    case 3: return pick(['F', 'S', 'T', 'R', 'E', 'X0D', 'XC3A9', '-br', '.br', 'H', 'Zx', '']).replace(/^|$/g, () => escape);
    case 4: return pick(WORDS) + pick(WORDS);
    case 5: return below(4) === 0 ? pick(WORDS) + pick(LINE_FEEDS) : escape;
    default: return pick(WORDS);
  }
}

function joined({ below }: Dice, separator: string, most: number, make: () => string): string {
  return Array.from({ length: 1 + (below(3) === 0 ? below(most) : 0) }, make).join(separator);
}

/** Of all headers without an escape character, only this one is read as if it had one (D-617). */
function withEscape(segment: string): string {
  return segment.replace(/^MSH\|\^~&(?=\||$)/, () => 'MSH|^~\\&');
}

/** The message of a seed, with the segments it is made of. */
export function randomMessage(seed: number): RandomMessage {
  const random = dice(seededRandom(seed));
  const { below, pick, some } = random;
  const pool = [...DELIMITERS];
  const next = (usual: string): string => pool.splice(below(2) === 0 && pool.includes(usual) ? pool.indexOf(usual) : below(pool.length), 1)[0]!;
  const [field, component, repetition, escape, sub, truncation] = [next('|'), next('^'), next('~'), next('\\'), next('&'), next('#')];
  const count = pick([3, 4, 4, 4, 5]);
  const encoding = [component, repetition, escape, sub, truncation].slice(0, count).join('');
  const oneValue = (): string => value(random, escape);
  const component_ = (): string => (count === 3 ? oneValue() : joined(random, sub, 4, oneValue));
  const field_ = (): string => joined(random, repetition, 4, () => joined(random, component, 6, component_));
  const fields = (most: number): string => some(most, field_).map((text) => field + text).join('');
  const ending = pick(['\r', '\r', '\n', '\r\n']);
  const name = (): string => (ending !== '\n' && below(12) === 0 ? pick(ODD_NAMES) : pick(NAMES));
  const segments = [`MSH${field}${encoding}${fields(18)}`, ...some(8, () => `${name()}${fields(12)}`)].filter((segment) => segment.trim() !== '');
  return { text: pick(['', '', '\ufeff', '\n']) + segments.join(ending) + pick(['', ending, ending + ending]), segments: segments.map(withEscape) };
}
