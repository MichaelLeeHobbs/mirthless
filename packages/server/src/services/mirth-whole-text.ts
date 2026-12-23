// What a rule of Mirth compares (D-524). `toString()` of a field with one value is that value in Mirth, and of one with
// several values the XML of them all, so it is equal to none of them. A rule has to answer from the same text.

import { xmlElements } from '@galvanigraph/engine';
import { singleQuoted } from './mirth-expression-tokens.js';
import { hl7Path, isLoopIndex, levelsOf, memberChain, pathLiteral, rowPlace, xmlKey, xmlNames, type LoopIndex, type MessageView, type Part } from './mirth-fields.js';

const ESCAPED = "text.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')";
const COMMENT = '// A field with several values is one text in Mirth, the XML of them all, and equal to none of them. This makes that text.';

/**
 * Mirth has no element for a repetition with nothing in it, nor for a component past the last. It reads the header `^~&`,
 * where the escape character is missing, as `^~\&`. `part` is null where it leaves the parts of a component together.
 */
const HL7_TEXT = `${COMMENT}
function hl7Text(name, values, part) {
  const encoding = msg.get('MSH.2');
  const divider = encoding === '^~&' ? '&' : encoding[3];
  const xml = (tag, text) => (text === '' ? \`<\${tag}/>\` : \`<\${tag}>\${text}</\${tag}>\`);
  const escaped = (text) => ${ESCAPED};
  let found = values.map((text) => (part === null ? [text] : text.split(divider)));
  if (part) found = found.filter((parts) => parts.length > 1 && part <= parts.length).map((parts) => [parts[part - 1]]);
  if (found.length === 1 && found[0].length === 1) return found[0][0].trim();
  const content = (parts) => (parts.length === 1 ? escaped(parts[0]) : parts.map((text, at) => xml(\`\${name}.\${at + 1}\`, escaped(text))).join(''));
  return found.map((parts) => xml(name, content(parts))).join('');
}
function hl7Values(segments, field, component) {
  const [divider, repeater] = msg.get('MSH.2');
  return segments.flatMap((segment) => segment.getRaw(field)?.split(repeater) ?? []).map((text) => text.split(divider))
    .filter((components) => components.length > 1 || components[0] !== '').flatMap((components) => components[component - 1] ?? []);
}`;

const ELEMENTS_TEXT = `${COMMENT}
function elementsText(name, elements) {
  const escaped = (text) => ${ESCAPED};
  const found = elements.map((element) => (typeof element === 'object' ? element : { '#text': element }));
  if (found.some((element) => Object.keys(element).some((key) => key !== '#text' && !key.startsWith('@_')))) throw new Error(\`The element \${name} has elements in it and no text of its own\`);
  const texts = found.map((element) => String(element['#text'] ?? '').trim());
  if (found.length < 2) return texts.join('');
  const attributes = (element) => Object.keys(element).filter((key) => key !== '#text').map((key) => \` \${key.slice(2)}="\${escaped(String(element[key])).replace(/"/g, '&quot;')}"\`).join('');
  return found.map((element, at) => \`<\${name}\${attributes(element)}\${texts[at] === '' ? '/>' : \`>\${escaped(texts[at])}</\${name}>\`}\`).join('');
}`;

const HELPERS: Readonly<Record<string, string>> = { hl7Text: HL7_TEXT, elementsText: ELEMENTS_TEXT };

export const HELPER_NAMES: readonly string[] = [...Object.keys(HELPERS), 'hl7Values'];

/** The script with the functions it calls to read a text. */
export function withTextHelpers(script: string): string {
  return [...Object.keys(HELPERS).filter((name) => script.includes(`${name}(`)).map((name) => HELPERS[name]), script].join('\n');
}

function oneAt(index: number | LoopIndex | null): string {
  if (index === null) return '';
  const at = isLoopIndex(index) ? index.variable : String(index);
  return `.slice(${at}, ${at} + 1)`;
}

function hl7Text(message: string, parts: readonly Part[], hasSubcomponents: boolean): string | null {
  const [segment, field, component, part] = levelsOf(parts) ?? [];
  // The two fields of the header with the delimiters have no components.
  if (segment === undefined || field === undefined || component === undefined) return null;
  const number = component.name.slice(field.name.length + 1);
  const whole = part === undefined ? parts : parts.slice(0, -1);
  const values = field.index === null ? `hl7Values(${message}.segments('${segment.name}')${oneAt(segment.index)}, '${field.name}', ${number})`
    : `[${message}.find(${pathLiteral(hl7Path(whole, 3) ?? '')}) ?? '']`;
  if (part === undefined) return `hl7Text('${component.name}', ${values}${hasSubcomponents ? '' : ', null'})`;
  return `hl7Text('${part.name}', ${values}, ${part.name.slice(component.name.length + 1)})`;
}

function xmlText(message: string, parts: readonly Part[]): string | null {
  const names = xmlNames(parts);
  const name = names?.filter((part) => typeof part === 'string').at(-1);
  if (!names || name === undefined) return null;
  const elements = xmlElements(message, names.map(xmlKey));
  return name.startsWith('@_') ? `${elements}.join('')` : `elementsText(${singleQuoted(name)}, ${elements})`;
}

function rowsText(message: string, parts: readonly Part[]): string | null {
  const place = rowPlace(parts);
  if (place?.index !== null) return null;
  return `elementsText(${singleQuoted(place.column)}, ${message}.flatMap((row) => ${memberChain('row', [place.column])} ?? []))`;
}

/** JavaScript of the whole text of a field, for {@link withTextHelpers}, or null where the field has one value at most. */
export function wholeText(message: string, view: MessageView, parts: readonly Part[]): string | null {
  switch (view.kind) {
    case 'hl7': return hl7Text(message, parts, view.hasSubcomponents);
    case 'xml': return xmlText(message, parts);
    case 'rows': return rowsText(message, parts);
    default: return null;
  }
}
