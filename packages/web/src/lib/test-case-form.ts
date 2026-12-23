// A test case of a channel while it is edited (#345, D-605). What has to come out is a flat list here, one line per check.

import {
  channelTestCaseSchema, createTestCaseSchema, expectedTestResultSchema, TESTED_DESTINATION_STATUSES, TESTED_OUTCOMES,
  type ChannelTestCase, type ChannelTestResult, type CreateTestCaseInput, type ExpectedTestResult, type MissingFromCase, type TestCaseDetail, type TestCallKind, type TestDifference,
} from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';

export type PartnerAnswer = ChannelTestCase['answers'][number];

/** `metaDataId` and `what` are those of a `TestDifference`. */
export interface TestCheck {
  readonly metaDataId: number | null;
  readonly what: string;
  readonly value: unknown;
}

export interface TestCaseForm {
  readonly name: string;
  readonly description: string;
  readonly input: string;
  /** ISO, or what was typed when that is no time. */
  readonly time: string;
  readonly answers: readonly PartnerAnswer[];
  /** The rest of the case as JSON: `sourceMap`, `maps` and `calls`. */
  readonly surroundings: string;
  readonly checks: readonly TestCheck[];
}

export type Read<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: string };

type Surroundings = Pick<ChannelTestCase, 'sourceMap' | 'maps' | 'calls'>;

const NO_SURROUNDINGS: Surroundings = { sourceMap: {}, maps: { global: {}, globalChannel: {}, configuration: {} }, calls: [] };
const SURROUNDINGS_KEYS: ReadonlySet<string> = new Set(Object.keys(NO_SURROUNDINGS));

const asText = (value: unknown): string => JSON.stringify(value, null, 2);

export function blankTestCase(now: Date): TestCaseForm {
  const time = new Date(Math.floor(now.getTime() / 1_000) * 1_000).toISOString();
  return { name: '', description: '', input: '', time, answers: [], surroundings: asText(NO_SURROUNDINGS), checks: [] };
}

const VARIABLES = 'variables.';
const METADATA = 'metadata.';
/** Of a comparison only: a case cannot expect one. */
const REPLY_VARIABLES = 'reply.variables.';
const REPLY = 'reply.';

function checksOf(metaDataId: number | null, values: Readonly<Record<string, unknown>>, prefix = ''): readonly TestCheck[] {
  return Object.entries(values).filter(([, value]) => value !== undefined).map(([name, value]) => ({ metaDataId, what: prefix + name, value }));
}

function checksFrom({ outcome, reply, destinations = [], metadata = {} }: ExpectedTestResult): readonly TestCheck[] {
  return [
    ...checksOf(null, { outcome }), ...checksOf(null, { ...reply }, REPLY),
    ...destinations.flatMap(({ metaDataId, variables = {}, ...rest }) => [...checksOf(metaDataId, rest), ...checksOf(metaDataId, variables, VARIABLES)]),
    ...checksOf(null, metadata, METADATA),
  ];
}

/** All of a result that a case can check. A destination that got no content, and a partner that answered nothing, are in it by their status alone. */
export function checksOfResult({ outcome, reply, destinations, metadata }: ChannelTestResult): readonly TestCheck[] {
  if (outcome === 'NOT_RUN') return [];
  return checksFrom({
    outcome,
    ...(reply === null ? {} : { reply: { status: reply.status, response: reply.response } }),
    destinations: destinations.map(({ metaDataId, status, content, variables, response }) => ({
      metaDataId, status,
      ...(content === null ? {} : { content, variables: { ...variables } }),
      ...(response === null ? {} : { response }),
    })),
    metadata: { ...metadata },
  });
}

/** Of the checks of one place, by the name after the prefix. */
function valuesOf(checks: readonly TestCheck[], prefix: string): Readonly<Record<string, unknown>> {
  return Object.fromEntries(checks.filter((c) => c.what.startsWith(prefix)).map((c) => [c.what.slice(prefix.length), c.value]));
}

function expectedOf(checks: readonly TestCheck[]): unknown {
  const channel = checks.filter((c) => c.metaDataId === null);
  const numbers = [...new Set(checks.flatMap((c) => (c.metaDataId === null ? [] : [c.metaDataId])))];
  const outcome = channel.find((c) => c.what === 'outcome')?.value;
  return {
    ...(outcome === undefined ? {} : { outcome }),
    reply: valuesOf(channel, REPLY),
    destinations: numbers.map((metaDataId) => {
      const own = checks.filter((c) => c.metaDataId === metaDataId);
      const plain = own.filter((c) => !c.what.startsWith(VARIABLES)).map((c) => [c.what, c.value]);
      return { metaDataId, ...Object.fromEntries(plain), variables: valuesOf(own, VARIABLES) };
    }),
    metadata: valuesOf(channel, METADATA),
  };
}

/** Null while the case checks nothing. */
export function readExpected(checks: readonly TestCheck[]): ExpectedTestResult | null {
  return expectedTestResultSchema.safeParse(expectedOf(checks)).data ?? null;
}

export function formOfTestCase({ name, description, case: given, expected }: TestCaseDetail): TestCaseForm {
  const { input, time, answers, sourceMap, maps, calls } = given;
  return { name, description, input, time, answers, surroundings: asText({ sourceMap, maps, calls }), checks: checksFrom(expected) };
}

const FIELD_NAMES: Readonly<Record<string, string>> = { input: 'Message', time: 'Time', name: 'Name', description: 'Description', expected: 'What has to come out' };

type Issues = { readonly issues: ReadonlyArray<{ readonly path: readonly PropertyKey[]; readonly message: string }> };

function firstProblem({ issues }: Issues): string {
  const { path, message } = issues[0]!;
  const place = path.map(String).join('.');
  return `${FIELD_NAMES[place] ?? place}: ${message}`;
}

function readSurroundings(text: string): Read<Readonly<Record<string, unknown>>> {
  let value: unknown;
  try {
    value = text.trim() === '' ? {} : JSON.parse(text);
  } catch (error) {
    return { ok: false, problem: `What else the channel reads is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!isPlainObject(value)) return { ok: false, problem: 'What else the channel reads has to be a JSON object' };
  const unknown = Object.keys(value).find((key) => !SURROUNDINGS_KEYS.has(key));
  return unknown === undefined ? { ok: true, value } : { ok: false, problem: `What else the channel reads: "${unknown}" is not one of ${[...SURROUNDINGS_KEYS].join(', ')}` };
}

/** What a run gets, or the first thing that is wrong with it. */
export function readTestCase({ input, time, answers, surroundings }: TestCaseForm): Read<ChannelTestCase> {
  const rest = readSurroundings(surroundings);
  if (!rest.ok) return rest;
  const read = channelTestCaseSchema.safeParse({ ...rest.value, input, time, answers });
  return read.success ? { ok: true, value: read.data } : { ok: false, problem: firstProblem(read.error) };
}

/** What a save sends, once the person has said that the case is made up. */
export function readForSave(form: TestCaseForm): Read<CreateTestCaseInput> {
  const given = readTestCase(form);
  if (!given.ok) return given;
  if (form.name.trim() === '') return { ok: false, problem: 'Name: give the test case a name' };
  if (form.checks.length === 0) return { ok: false, problem: 'Run the case and choose what has to come out' };
  const { name, description, checks } = form;
  const read = createTestCaseSchema.safeParse({ name, description, case: given.value, expected: expectedOf(checks), madeUp: true });
  return read.success ? { ok: true, value: read.data } : { ok: false, problem: firstProblem(read.error) };
}

/** An answer that means as little as it can, for a person to fill in. */
function emptyResult(kind: TestCallKind, time: string): unknown {
  switch (kind) {
    case 'httpFetch': return { status: 200, headers: {}, body: '' };
    case 'dbQuery':
    case 'collectionFind': return [];
    case 'routeMessage': return { success: true };
    case 'getResource': return '';
    case 'collectionStore': return { id: '1', fields: {}, payload: null, expireAt: null, createdAt: time };
    case 'collectionUpdate': return null;
    case 'collectionDelete': return true;
    default: {
      const unknown: never = kind;
      return unknown;
    }
  }
}

/** The case with an empty answer for each thing that a run found missing. The run that found it read the same case, so it can be read. */
export function withMissing(form: TestCaseForm, missing: MissingFromCase): TestCaseForm {
  const read = readTestCase(form);
  if (!read.ok) return form;
  const { sourceMap, maps, calls, answers } = read.value;
  const given = new Set(answers.map((a) => a.metaDataId));
  return {
    ...form,
    answers: [...answers, ...missing.answers.filter((n) => !given.has(n)).map((metaDataId) => ({ metaDataId, status: 'SENT' as const, content: '', final: false }))],
    surroundings: missing.calls.length + missing.configuration.length === 0 ? form.surroundings : asText({
      sourceMap,
      maps: { ...maps, configuration: { ...Object.fromEntries(missing.configuration.map((name) => [name, ''])), ...maps.configuration } },
      calls: [...calls, ...missing.calls.map(({ at, kind, target }) => ({ at, kind, target, result: emptyResult(kind, form.time) }))],
    }),
  };
}

const isAt = (metaDataId: number | null, what: string) => (check: Pick<TestCheck, 'metaDataId' | 'what'>): boolean => check.metaDataId === metaDataId && check.what === what;

export function withValue(checks: readonly TestCheck[], { metaDataId, what }: Pick<TestCheck, 'metaDataId' | 'what'>, value: unknown): readonly TestCheck[] {
  const is = isAt(metaDataId, what);
  return checks.map((check) => (is(check) ? { ...check, value } : check));
}

export function withoutCheck(checks: readonly TestCheck[], { metaDataId, what }: Pick<TestCheck, 'metaDataId' | 'what'>): readonly TestCheck[] {
  const is = isAt(metaDataId, what);
  return checks.filter((check) => !is(check));
}

const PLAIN_LABELS: Readonly<Record<string, string>> = {
  outcome: 'Outcome', 'reply.status': 'Status the sender gets', 'reply.response': 'Answer the sender gets',
  status: 'Status', content: 'Content', response: 'Answer, after the response transformer', variables: 'Variables',
  destination: 'Not in the channel', error: 'Error', calls: 'Asked of other systems', 'reply.queued': 'Answered before the destinations are done',
};

export function checkLabel(what: string): string {
  if (what.startsWith(VARIABLES)) return `Variable ${what.slice(VARIABLES.length)}`;
  if (what.startsWith(METADATA)) return `Metadata column ${what.slice(METADATA.length)}`;
  if (what.startsWith(REPLY_VARIABLES)) return `Variable ${what.slice(REPLY_VARIABLES.length)}, which the source's settings name`;
  return PLAIN_LABELS[what] ?? what;
}

/** The values a check can have, or null for one that takes any. */
export function choicesFor(what: string): readonly string[] | null {
  if (what === 'status') return TESTED_DESTINATION_STATUSES;
  return what === 'outcome' || what === 'reply.status' ? TESTED_OUTCOMES : null;
}

/** Whether the case can expect what came out. A destination that is gone has no value, and a sender that is told nothing has no status. */
export function canExpect({ what, actual }: Pick<TestDifference, 'what' | 'actual'>): boolean {
  return what !== 'destination' && what !== 'variables' && (actual !== null || choicesFor(what) === null);
}
