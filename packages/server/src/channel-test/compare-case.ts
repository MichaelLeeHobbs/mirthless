// What came out of a test, beside what its case expects.

import { isDeepStrictEqual } from 'node:util';
import type { ChannelTestResult, ExpectedTestResult, TestDifference, TestVerdict } from '@galvanigraph/core-models';

/** As the answer's JSON shows it, which is what a person took the expected value from. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null)) as unknown;
}

type Given = Readonly<Record<string, unknown>>;

function differing(metaDataId: number | null, expected: Given, actual: Given, prefix = ''): readonly TestDifference[] {
  return Object.entries(expected)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ({ metaDataId, what: prefix + name, expected: asJson(value), actual: asJson(Object.hasOwn(actual, name) ? actual[name] : null) }))
    .filter((difference) => !isDeepStrictEqual(difference.expected, difference.actual));
}

/** Only what `expected` names is compared. */
export function differences(expected: ExpectedTestResult, result: ChannelTestResult): readonly TestDifference[] {
  const { outcome, reply, destinations = [], metadata = {} } = expected;
  return [
    ...differing(null, { outcome }, { outcome: result.outcome }),
    ...differing(null, { ...reply }, { ...result.reply }, 'reply.'),
    ...destinations.flatMap(({ metaDataId, variables = {}, ...checks }) => {
      const tested = result.destinations.find((d) => d.metaDataId === metaDataId);
      return [...differing(metaDataId, checks, { ...tested }), ...differing(metaDataId, variables, { ...tested?.variables }, 'variables.')];
    }),
    ...differing(null, metadata, result.metadata, 'metadata.'),
  ];
}

export function verdictOf(found: readonly TestDifference[], { outcome, missing }: ChannelTestResult): TestVerdict {
  if (outcome === 'NOT_RUN') return 'NOT_RUN';
  if (found.length > 0) return 'FAILED';
  return missing.calls.length + missing.answers.length + missing.configuration.length > 0 ? 'INCOMPLETE' : 'PASSED';
}
