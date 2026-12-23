// What came out of a test, beside what its case expects (D-604). The server judges a run with it, and the editor each edit of a case.

import type { ChannelTestResult, ExpectedTestResult, MissingFromCase, TestDifference, TestVerdict } from '@galvanigraph/core-models';
import { isPlainObject } from './validation.js';

const byName = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]): number => (a < b ? -1 : 1);

/** The same text for the same JSON value, whatever the order of its keys. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) => (isPlainObject(part) ? Object.fromEntries(Object.entries(part).sort(byName)) : part));
}

/** As the answer's JSON shows it, which is what a person took the expected value from. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null)) as unknown;
}

type Given = Readonly<Record<string, unknown>>;

function differing(metaDataId: number | null, expected: Given, actual: Given, prefix = ''): readonly TestDifference[] {
  return Object.entries(expected)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ({ metaDataId, what: prefix + name, expected: asJson(value), actual: asJson(Object.hasOwn(actual, name) ? actual[name] : null) }))
    .filter((difference) => canonical(difference.expected) !== canonical(difference.actual));
}

/** Only what `expected` names is compared. */
export function testDifferences(expected: ExpectedTestResult, result: ChannelTestResult): readonly TestDifference[] {
  const { outcome, reply, destinations = [], metadata = {} } = expected;
  return [
    ...differing(null, { outcome }, { outcome: result.outcome }),
    ...differing(null, { ...reply }, { ...result.reply }, 'reply.'),
    ...destinations.flatMap(({ metaDataId, variables = {}, ...checks }) => {
      const tested = result.destinations.find((d) => d.metaDataId === metaDataId);
      // Not compared field by field: what is expected to be null would match, and the case would pass while it checks nothing.
      if (tested === undefined) return [{ metaDataId, what: 'destination', expected: metaDataId, actual: null }];
      const unread = tested.variables === null && Object.keys(variables).length > 0;
      return [...differing(metaDataId, checks, { ...tested }), ...(unread ? [{ metaDataId, what: 'variables', expected: asJson(variables), actual: null }] : differing(metaDataId, variables, { ...tested.variables }, 'variables.'))];
    }),
    ...differing(null, metadata, result.metadata, 'metadata.'),
  ];
}

/** How many things a case lacks. */
export function missingCount({ calls, answers, configuration }: MissingFromCase): number {
  return calls.length + answers.length + configuration.length;
}

export function testVerdict(found: readonly TestDifference[], { outcome, missing }: Pick<ChannelTestResult, 'outcome' | 'missing'>): TestVerdict {
  if (outcome === 'NOT_RUN') return 'NOT_RUN';
  if (found.length > 0) return 'FAILED';
  return missingCount(missing) > 0 ? 'INCOMPLETE' : 'PASSED';
}
