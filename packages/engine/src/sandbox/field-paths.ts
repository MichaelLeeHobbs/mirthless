// What a path of a transformer step's field must look like, so that one that names no field refuses the deploy and does not read or set nothing.

import { parsePath, parseX12Path } from '@galvanigraph/core-util';

export interface StepPath {
  readonly path: string;
  readonly of: 'source' | 'target';
}

const ZERO = 'has the number 0, and they start at 1';
const WHOLE_SEGMENT = 'names a whole segment, not a field';

function parsed<T>(parse: (path: string) => T, path: string): T | null {
  try {
    return parse(path);
  } catch {
    return null;
  }
}

function hl7Problem({ path, of }: StepPath): string | null {
  const position = parsed(parsePath, path);
  if (position === null) return 'is not an HL7 path such as PID.5.1';
  const { segment, field, ...rest } = position;
  if (field === undefined) return WHOLE_SEGMENT;
  if (field === 0 || Object.values(rest).includes(0)) return ZERO;
  return of === 'target' && segment === 'MSH' && field <= 2 ? 'holds the delimiters of the message, which a step cannot change' : null;
}

function x12Problem({ path, of }: StepPath): string | null {
  if (/[[.]0+(?:[\].]|$)/.test(path)) return ZERO;
  const position = parsed(parseX12Path, path);
  if (position === null) return 'is not an X12 path such as NM1.3 or NM1[2].3';
  return of === 'target' && position.element === undefined ? WHOLE_SEGMENT : null;
}

function jsonProblem({ path, of }: StepPath): string | null {
  const names = path.split('.');
  if (names.includes('')) return 'has an empty name in it';
  return of === 'target' && names.at(-1) === '__proto__' ? 'ends in a name that JavaScript keeps for itself' : null;
}

function delimitedProblem({ path }: StepPath): string | null {
  return /^\d+\.(?!__proto__$)[^.]+$/.test(path) ? null : 'is not a row and a column such as 0.column1';
}

const PROBLEMS: Readonly<Record<string, (path: StepPath) => string | null>> = { HL7V2: hl7Problem, X12: x12Problem, JSON: jsonProblem, DELIMITED: delimitedProblem };

/** Why a path names no field of a message of that type, or null. An XML target is checked where it is taken apart, in `field-writes.ts`. */
export function pathProblem(path: StepPath, dataType: string): string | null {
  const problem = PROBLEMS[dataType]?.(path) ?? null;
  return problem === null ? null : `its ${path.of} field "${path.path}" ${problem}`;
}
