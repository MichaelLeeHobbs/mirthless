// What a variable, or a parameter of a function of the script, holds of a message.

import type { Conversion } from './conversion.js';
import type { Node } from './e4x-parser.js';
import { objectAt, rootOf, type Place } from './place.js';
import { isStaticSteps, type Reference, type Value } from './values.js';
import type { Variable } from './variables.js';

const A_LIST = 'the variable holds every one of these in Mirth: name one with [n], or go through them with msg.segments or msg.repetitions';

function textOf(node: Node, reference: Reference, place: Place, c: Conversion): Value {
  const read = c.read(node, reference);
  return c.variables.changesField(place.shown) ? { ...read, notes: [...read.notes, { id: 'follows', about: c.slice(node) }] } : read;
}

/** A place that is the same wherever the variable is used can be written out there. */
function canWriteOut(node: Node, { base, steps }: Reference, variable: Variable | null, c: Conversion): boolean {
  if (variable?.writes !== 1 || !isStaticSteps(steps)) return false;
  return base === 'msg' || base === 'tmp' || c.variables.lookup(base, node)?.writes === 1;
}

/** `variable`: the one that gets the value, or null where a name for it is no help. */
export function boundValue(node: Node, variable: Variable | null, c: Conversion): Value {
  const value = c.of(node);
  if (value.kind !== 'xml') return c.use(node, 'value');
  const reference = value.reference!;
  if (c.view(reference.base).kind !== 'hl7') return reference.steps.length === 0 ? c.mark(node, A_LIST) : c.read(node, reference);
  const place = c.place(reference);
  if (typeof place === 'string') return c.mark(node, place);
  if (place.isText) return textOf(node, reference, place, c);
  const object = objectAt(place);
  if (object !== null) return { kind: 'segment', text: object, notes: [], root: rootOf(place) };
  return canWriteOut(node, reference, variable, c) ? value : c.mark(node, A_LIST);
}
