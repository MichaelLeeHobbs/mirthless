import { seededRandom } from '@galvanigraph/core-util';
import { dice, type Dice } from '../../../../../test-random.js';

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const SPACE = ['', '', ' ', '\n', '\n\n  ', '\t'];
const COMMENTS = ['<!-- c -->', "<!-- it's -->", '<!-- <?p "x?> <o> ]> -->', '<!-->-->', '<!---->'];
const DECLARATIONS = [
  '<!ELEMENT o ANY>', `<!ENTITY co "Z ]> ' z">`, '<!ATTLIST o a CDATA "]>">', `<!ATTLIST o b CDATA '>">' c (x|y) ">>">`, `<!-- ]> <!ATTLIST ' -->`, '<!-->-->', '<!NOTATION n SYSTEM "x">', '%pe;', '\n',
];
const DOCTYPES = ['', '', '<!DOCTYPE o>', `<!DOCTYPE o PUBLIC 'x"y' "z">`, '<!DOCTYPE o SYSTEM "a>b">'];
/** What the data of a processing instruction can hold: anything but its end. */
const DATA = ["'", '"', "'", '"', 'word', ' ', '=', '>', '<', '?', '&', '-->', ']]>', ']>', '<!--', 'a="1"', "b='2'", '&#233;', '\n'];
/** A tag that is spelled otherwise when a changed message is written: an attribute in double quotes, an empty element with both tags (DATA-DOC-01). */
const SPELLED: readonly (readonly [string, string])[] = [['<b/>', '<b></b>'], ['<b  c = "1"/>', '<b c="1"></b>'], [`<b c='"'>t</b>`, '<b c="&quot;">t</b>']];
const CONTENT = [
  ...SPELLED.map(([sent]) => sent), '<b></b>', `<b c=">'">&lt;&#xE9;</b>`, '<n:b xmlns:n="urn:x">é</n:b>', '<b> </b>', `<e a="><?p it's?>"></e>`, "<![CDATA[<?p it's?> <o> ]] >]]>", '<![CDATA[]]>', "it's", '5"', '患者 😀', '&amp;&#39;',
];

function instruction({ pick, some }: Dice): string {
  const data = some(6, () => pick(DATA)).join('').replaceAll('?>', '? >').replace(/\?$/, '? ');
  return `<?${pick(['p', 'q', 'php'])} ${data}?>`;
}

export interface RandomXml {
  /** With one `<id>1</id>` in its root `o`. Well-formed, but for a `<` in an attribute, which the engine lets pass. */
  readonly text: string;
  /** The same when a script has set `id` to 2. */
  readonly changed: string;
}

export function randomXml(seed: number): RandomXml {
  const random = dice(seededRandom(seed));
  const { below, pick, some } = random;
  const besides = (): string => pick(SPACE) + (below(2) === 0 ? pick(COMMENTS) : instruction(random));
  const around = (): string => some(2, besides).join('') + pick(SPACE);
  const inside = (): string => some(3, () => (below(2) === 0 ? besides() : pick(CONTENT))).join('') + pick(SPACE);
  const declarations = (): string => some(5, () => (below(4) === 0 ? instruction(random) : pick(DECLARATIONS))).join('');
  const doctype = below(3) === 0 ? `<!DOCTYPE o [${declarations()}]${pick(['', ' '])}>` : pick(DOCTYPES);
  const start = pick(['', BYTE_ORDER_MARK]) + pick(['', `<?xml version='1.0'?>`, '<?xml version="1.0" encoding="UTF-8"?>']);
  const document = `${start}${around()}${doctype}${around()}<o a="1">${inside()}<id>1</id>${inside()}</o>${around()}`;
  const text = document.replace(/\n/g, pick(['\n', '\r\n']));
  const changed = SPELLED.reduce((xml, [sent, written]) => xml.replaceAll(sent, written), text.replace('<id>1</id>', '<id>2</id>'));
  return { text, changed };
}

const PIECES = [
  '<a>', '</a>', '<b/>', '<?p x="1"?>', "<?p it's?>", '<!DOCTYPE o>', '<!DOCTYPE o [<!ATTLIST o a CDATA ">">]>', '<!DOCTYPE o [', ']>', '\n', '</x>', '"', "'", '<w>', '</w>', '</b">',
];

export interface MalformedXml {
  readonly text: string;
  /** Each stands once in the text. */
  readonly marks: readonly string[];
}

/** Pieces of XML in any order around a root element: most are malformed in a way the library lets pass. */
export function malformedXml(seed: number): MalformedXml {
  const { below, pick, some } = dice(seededRandom(seed));
  const marks: string[] = [];
  const marked = (): string => {
    const mark = `mark${String(marks.length)}.`;
    marks.push(mark);
    return pick([mark, mark, `<!-- ${mark} -->`, `<![CDATA[${mark}]]>`]);
  };
  const pieces = (): string => some(5, () => (below(3) === 0 ? marked() : pick(PIECES))).join('');
  return { text: `${pieces()}<o><id>1</id></o>${pieces()}`, marks };
}
