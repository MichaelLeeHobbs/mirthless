import { halfCharacter, loneSurrogate } from '@galvanigraph/core-util';
import type { Row } from './unmarked-rows.js';

/** What the message of a row has of the names the row lacks. Undefined until the message has run. */
export type RowVariables = Readonly<Record<string, unknown>> | undefined;

/** The column written as the name, or else every column that differs from it only by case: Mirth ignores the case (D-516). */
function columnsNamed(row: Row, name: string): readonly string[] {
  if (Object.hasOwn(row, name)) return [name];
  const lower = name.toLowerCase();
  return Object.keys(row).filter((column) => column.toLowerCase() === lower);
}

/** Throws for a name that two columns could be, and is undefined for one that no column has. */
export function columnOf(row: Row, name: string, setting: 'updateQuery' | 'compareColumns'): string | undefined {
  const [column, other] = columnsNamed(row, name);
  if (column !== undefined && other !== undefined) {
    throw new Error(`The row has the columns "${column}" and "${other}", and ${setting} names "${name}"; name one of them as it is written, or give them names that differ`);
  }
  return column;
}

export function namesNotInRow(row: Row, names: readonly string[]): readonly string[] {
  return names.filter((name) => columnsNamed(row, name).length === 0);
}

function variable(name: string, variables: RowVariables): unknown {
  const what = `The row has no column "${name}", which updateQuery names, and`;
  if (variables === undefined) throw new Error(`${what} its message has no variables yet: the channel answers on receipt`);
  if (!Object.hasOwn(variables, name)) throw new Error(`${what} no script map had a variable of that name once its message had run`);
  const value = variables[name];
  const half = [value].flat(Infinity).map((part) => (typeof part === 'string' ? loneSurrogate(part) : null)).find((part) => part !== null);
  if (half !== undefined) throw new Error(`The variable "${name}", which updateQuery names, holds ${halfCharacter(half)}`);
  return value;
}

/** The value of each name, from the row or else from its message. Throws for one that neither has, and for one that two columns could be. */
export function updateValues(names: readonly string[], row: Row, variables: RowVariables): Readonly<Record<string, unknown>> {
  return Object.fromEntries(names.map((name) => {
    const column = columnOf(row, name, 'updateQuery');
    return [name, column === undefined ? variable(name, variables) : row[column]];
  }));
}
