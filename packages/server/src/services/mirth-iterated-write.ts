// Where a Message Builder step inside an Iterator of Mirth puts its value (`MessageBuilderStep.getIterationScript`).
// There Mirth makes the segment, element or object with the Iterator's number when it is the next one.

import { failWhen, pathProblem, xmlAssignment, type WriteTarget } from '@galvanigraph/engine';
import { hl7Path, isLoopIndex, levelsOf, memberChain, pathLiteral, rowPlace, xmlNames, type LoopIndex, type MessageView, type Part } from './mirth-fields.js';

type Place = Pick<WriteTarget, 'message' | 'what' | 'path'>;

function hl7SegmentGuard(name: string, index: number | LoopIndex | null, place: Place): string {
  const count = `${place.message}.getSegmentCount('${name}')`;
  if (index === null) return failWhen(`${count} > 1`, place, `the message has more than one ${name}, and it does not say which`);
  if (isLoopIndex(index)) return failWhen(`${index.variable} > ${count}`, place, `the message has too few ${name} before it`);
  return failWhen(`${count} <= ${String(index)}`, place, `the message has no ${name}[${String(index)}]`);
}

/** `field` is the path up to its number. */
function hl7RepetitionGuards(field: string, index: number | LoopIndex | null, isLast: boolean, place: Place): readonly string[] {
  const count = `${place.message}.getRepetitionCount(${pathLiteral(field)})`;
  if (isLoopIndex(index)) return [failWhen(`${index.variable} > ${count}`, place, 'the field has too few repetitions before it')];
  if (index === null) return isLast ? [] : [failWhen(`${count} > 1`, place, 'the field repeats, and it does not say which repetition')];
  // The end of a path may name the next repetition, which adds it.
  const needed = isLast ? index : index + 1;
  return needed === 0 ? [] : [failWhen(`${count} < ${String(needed)}`, place, `the field has no repetition ${String(needed)}`)];
}

function hl7Write(parts: readonly Part[], place: Place): string | null {
  const path = hl7Path(parts, 2);
  const [segment, field, ...deeper] = levelsOf(parts) ?? [];
  if (path === null || segment === undefined || field === undefined) return null;
  if (pathProblem({ path: path.replace(/\$\{[^}]*\}/g, '1'), of: 'target' }, 'HL7V2') !== null) return null;
  const upToField = hl7Path(parts.filter((part, at) => typeof part === 'string' ? part === segment.name || part === field.name : at === 1), 2);
  if (upToField === null) return null;
  return [
    hl7SegmentGuard(segment.name, segment.index, place),
    ...hl7RepetitionGuards(upToField, field.index, deeper.length === 0, place),
    `${place.message}.set(${pathLiteral(path)}, String(value));`,
  ].join('\n  ');
}

function xmlWrite(parts: readonly Part[], place: Place): string | null {
  const levels = levelsOf(xmlNames(parts) ?? []) ?? [];
  if (levels.length < 2) return null;
  // A second root would be no XML.
  return xmlAssignment(levels.map(({ name, index }, depth) => ({ name, ...(isLoopIndex(index) ? { index: index.variable, adds: depth > 0 } : { index: index === null ? null : String(index) }) })), place);
}

function keyText(part: Part): string {
  return isLoopIndex(part) ? part.variable : JSON.stringify(part);
}

/** An object or a list is made for each name above the field. */
function objectWrite(parts: readonly Part[], place: Place): string | null {
  const last = parts.at(-1);
  if (last === undefined || parts.includes('__proto__')) return null;
  const below = parts.map((part, at) => `[${keyText(part)}, ${at === parts.length - 1 ? 'value' : typeof parts[at + 1] === 'string' ? '{}' : '[]'}]`);
  return [
    `let at = ${place.message};`,
    `for (const [depth, [key, next]] of [${below.join(', ')}].entries()) {`,
    `  ${failWhen("typeof at !== 'object' || at === null", place, 'what is above it is no object')}`,
    // JSON has no names on a list, so the value would be gone from what is sent.
    `  ${failWhen("Array.isArray(at) && typeof key === 'string'", place, 'what holds it is a list, and it has no number there')}`,
    `  if (depth === ${String(parts.length - 1)} || !Object.hasOwn(at, key) || at[key] === undefined) at[key] = next;`,
    '  at = at[key];',
    '}',
  ].join('\n  ');
}

function rowWrite(parts: readonly Part[], place: Place): string | null {
  const row = rowPlace(parts);
  if (row === null || !isLoopIndex(row.index)) return null;
  if (row.column === '__proto__') return null;
  const { message } = place;
  const { variable } = row.index;
  return [
    failWhen(`${variable} > ${message}.length`, place, 'the message has too few rows before it'),
    `if (${variable} === ${message}.length) ${message}.push({});`,
    `${memberChain(message, [row.index, row.column])} = String(value);`,
  ].join('\n  ');
}

/** JavaScript that uses `value`, or null when that is no field here. */
export function iteratedWrite(view: MessageView, parts: readonly Part[], place: Place): string | null {
  switch (view.kind) {
    case 'hl7': return hl7Write(parts, place);
    case 'xml': return xmlWrite(parts, place);
    case 'object': return objectWrite(parts, place);
    case 'rows': return rowWrite(parts, place);
    default: return null;
  }
}
