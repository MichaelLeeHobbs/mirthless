// The test cases of a channel that is imported, for the numbers its destinations get here.

import { importedTestCaseSchema, MAX_CASES_BYTES_PER_CHANNEL, MAX_CASES_PER_CHANNEL, type ImportedTestCase } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import { caseBytes } from './case-size.js';

export interface ImportedCases {
  readonly cases: readonly ImportedTestCase[];
  /** Why a case of the file was left out. */
  readonly notices: readonly string[];
}

function numbersOf({ case: { answers, calls }, expected }: ImportedTestCase): readonly number[] {
  return [
    ...answers.map((a) => a.metaDataId),
    ...calls.flatMap((c) => (typeof c.at === 'number' && c.at > 0 ? [c.at] : [])),
    ...(expected.destinations ?? []).map((d) => d.metaDataId),
  ];
}

function renumbered({ case: given, expected, ...rest }: ImportedTestCase, numbers: ReadonlyMap<number, number>): ImportedTestCase {
  const at = <T>(number: T): T | number => (typeof number === 'number' ? numbers.get(number) ?? number : number);
  const moved = <T extends { readonly metaDataId: number }>(entry: T): T => ({ ...entry, metaDataId: at(entry.metaDataId) });
  return {
    ...rest,
    case: { ...given, answers: given.answers.map(moved), calls: given.calls.map((call) => ({ ...call, at: at(call.at) })) },
    expected: { ...expected, ...(expected.destinations === undefined ? {} : { destinations: expected.destinations.map(moved) }) },
  };
}

/** `numbers`: of each destination in the file, the one it gets. A case never stops its channel. */
export function importedCases(channelName: string, exported: readonly unknown[], numbers: ReadonlyMap<number, number>): ImportedCases {
  const cases = new Map<string, ImportedTestCase>();
  const notices: string[] = [];
  let bytes = 0;
  const changes = [...numbers].some(([from, to]) => from !== to);
  for (const [i, one] of exported.entries()) {
    const name = isPlainObject(one) && typeof one['name'] === 'string' ? `"${one['name']}"` : `number ${String(i + 1)}`;
    const leftOut = (why: string): void => { notices.push(`Channel "${channelName}": its test case ${name} was left out: ${why}`); };
    const read = importedTestCaseSchema.safeParse(one);
    if (!read.success) {
      const issue = read.error.issues[0];
      leftOut(`${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'it cannot be read'}`);
      continue;
    }
    // Its number may now be of another destination.
    const unknown = changes ? numbersOf(read.data).find((number) => !numbers.has(number)) : undefined;
    if (unknown !== undefined) leftOut(`it names destination ${String(unknown)}, which the channel does not have`);
    else if (cases.has(read.data.name)) leftOut('another one has its name');
    else if (cases.size >= MAX_CASES_PER_CHANNEL) leftOut(`a channel can have ${String(MAX_CASES_PER_CHANNEL)}`);
    else if (bytes + caseBytes(read.data) > MAX_CASES_BYTES_PER_CHANNEL) leftOut('the test cases of a channel can take 5 MB together');
    else {
      cases.set(read.data.name, renumbered(read.data, numbers));
      bytes += caseBytes(read.data);
    }
  }
  return { cases: [...cases.values()], notices };
}
