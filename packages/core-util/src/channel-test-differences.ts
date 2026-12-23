// What came out of a test, beside what its case expects (D-604). The server judges a run with it, and the editor each edit of a case.

import type { ChannelTestResult, ExpectedTestResult, MissingFromCase, TestDifference, TestedDestination, TestVerdict } from '@galvanigraph/core-models';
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

/** With null for what only `other` has. */
function withAllOf(given: Given, other: Given): Given {
  return Object.fromEntries([...new Set([...Object.keys(given), ...Object.keys(other)])].map((name) => [name, Object.hasOwn(given, name) ? given[name] ?? null : null]));
}

/** What a destination that a version does not have comes to, which is the same as one that is switched off. */
const NOT_THERE: Omit<TestedDestination, 'metaDataId' | 'name'> = { status: 'NOT_ROUTED', content: null, variables: {}, response: null, error: null };

function destinationDifferences(metaDataId: number, before: ChannelTestResult, after: ChannelTestResult): readonly TestDifference[] {
  const [a, b] = [before, after].map(({ destinations }) => destinations.find((d) => d.metaDataId === metaDataId));
  // Its filter left the message out, so it is as if it were not there.
  if ((a === undefined && b?.status === 'FILTERED') || (b === undefined && a?.status === 'FILTERED')) return [];
  const [{ variables: had, ...was }, { variables: has, ...is }] = [a ?? NOT_THERE, b ?? NOT_THERE];
  const pick = ({ status, content, response, error }: typeof was): Given => ({ status, content, response, error });
  const variables = had === null || has === null
    ? differing(metaDataId, { variables: had }, { variables: has })
    : differing(metaDataId, withAllOf(had, has), has, 'variables.');
  return [...differing(metaDataId, pick(was), pick(is)), ...variables];
}

function replyDifferences(before: ChannelTestResult['reply'], after: ChannelTestResult['reply']): readonly TestDifference[] {
  const pick = (reply: ChannelTestResult['reply']): Given => ({ status: reply?.status ?? null, response: reply?.response ?? null, queued: reply?.queued ?? null });
  const [had, has] = [before?.variables ?? {}, after?.variables ?? {}];
  return [...differing(null, pick(before), pick(after), 'reply.'), ...differing(null, withAllOf(had, has), has, 'reply.variables.')];
}

/** All that one version of a channel gives otherwise than another for the same message, but for what its scripts log. `expected` is what `before` has. */
export function resultDifferences(before: ChannelTestResult, after: ChannelTestResult): readonly TestDifference[] {
  const numbers = [...new Set([...before.destinations, ...after.destinations].map((d) => d.metaDataId))].sort((a, b) => a - b);
  const whole = ({ outcome, error, calls }: ChannelTestResult): Given => ({ outcome, error, calls });
  return [
    ...differing(null, whole(before), whole(after)),
    ...replyDifferences(before.reply, after.reply),
    ...numbers.flatMap((n) => destinationDifferences(n, before, after)),
    ...differing(null, withAllOf(before.metadata, after.metadata), after.metadata, 'metadata.'),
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
