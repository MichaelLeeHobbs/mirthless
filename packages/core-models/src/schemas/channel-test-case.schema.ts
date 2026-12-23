// Cases that are saved with a channel, and what a run of them says (#345, D-604).

import { z } from 'zod/v4';
import {
  channelTestCaseSchema, oncePerDestination, testedDestinationNumberSchema, TEST_CHANNEL_VERSIONS,
  type ChannelTestResult,
} from './channel-test.schema.js';
import { idSchema } from './id.schema.js';

/** Each is read whole by an export, and run one after the other. */
export const MAX_CASES_PER_CHANNEL = 200;
/** Of all cases of a channel together. They go into its export and into a backup, which an import takes up to 50 MB of. */
export const MAX_CASES_BYTES_PER_CHANNEL = 5 * 1024 * 1024;

export const TEST_CASE_NAME_MAX = 255;
export const TEST_CASE_DESCRIPTION_MAX = 2_000;

/** How a message can end, and what its sender can be told. */
export const TESTED_OUTCOMES = ['PROCESSED', 'FILTERED', 'ERROR'] as const;
export const TESTED_DESTINATION_STATUSES = ['SENT', 'FILTERED', 'QUEUED', 'ERROR', 'NOT_ROUTED'] as const;

const replySchema = z.strictObject({
  status: z.enum(TESTED_OUTCOMES).optional(),
  response: z.string().nullable().optional(),
});

const expectedDestinationSchema = z.strictObject({
  metaDataId: testedDestinationNumberSchema,
  status: z.enum(TESTED_DESTINATION_STATUSES).optional(),
  content: z.string().nullable().optional(),
  variables: z.record(z.string(), z.unknown()).optional(),
  response: z.string().nullable().optional(),
});

function checksSomething({ outcome, reply, destinations, metadata }: {
  readonly outcome?: unknown; readonly reply?: object | undefined; readonly destinations?: ReadonlyArray<{ readonly metaDataId: number }> | undefined; readonly metadata?: object | undefined;
}): boolean {
  const checksDestination = (destinations ?? []).some(({ metaDataId: _number, ...checks }) => Object.values(checks).some((check) => check !== undefined));
  return outcome !== undefined || checksDestination || Object.keys(reply ?? {}).length > 0 || Object.keys(metadata ?? {}).length > 0;
}

/** Only what is given is compared. */
export const expectedTestResultSchema = z.strictObject({
  outcome: z.enum(TESTED_OUTCOMES).optional(),
  reply: replySchema.optional(),
  destinations: z.array(expectedDestinationSchema).max(200).refine(oncePerDestination, { message: 'A destination is listed once' }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).refine(checksSomething, { message: 'Say at least one thing that has to come out' });

export type ExpectedTestResult = z.output<typeof expectedTestResultSchema>;

/** Postgres stores no U+0000 in a text column. */
const isStorable = (text: string): boolean => !text.includes(String.fromCharCode(0));
const NOT_STORABLE = { message: 'It holds the character U+0000' };

const nameSchema = z.string().trim().min(1).max(TEST_CASE_NAME_MAX).refine(isStorable, NOT_STORABLE);

const caseFields = {
  name: nameSchema,
  description: z.string().max(TEST_CASE_DESCRIPTION_MAX).refine(isStorable, NOT_STORABLE),
  case: channelTestCaseSchema,
  expected: expectedTestResultSchema,
};

export const createTestCaseSchema = z.strictObject({
  ...caseFields,
  /** The person who saves it says that no patient data is in it. */
  madeUp: z.literal(true, { message: 'Confirm that the case holds no real patient data' }),
});

/** The whole case again: what is left out of it is not kept. */
export const replaceTestCaseSchema = createTestCaseSchema.extend({
  /** The one that was read, so that no one else's change is lost. */
  revision: z.number().int().min(1),
});

export type CreateTestCaseInput = z.output<typeof createTestCaseSchema>;
export type ReplaceTestCaseInput = z.output<typeof replaceTestCaseSchema>;

export const importedTestCaseSchema = z.strictObject(caseFields);
export type ImportedTestCase = z.output<typeof importedTestCaseSchema>;

export interface TestCaseSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface TestCaseDetail extends TestCaseSummary, Pick<ImportedTestCase, 'case' | 'expected'> {}

/** One case that need not be saved, with the version it runs on. */
export const tryTestCaseSchema = z.strictObject({
  version: z.enum(TEST_CHANNEL_VERSIONS).default('SAVED'),
  case: channelTestCaseSchema,
  expected: expectedTestResultSchema.optional(),
});

export const runTestCasesSchema = z.strictObject({
  version: z.enum(TEST_CHANNEL_VERSIONS).default('SAVED'),
  /** All of the channel's when left out. */
  ids: z.array(idSchema).min(1).max(MAX_CASES_PER_CHANNEL).optional(),
});

/** `junit`: a report that a CI server reads, with an HTTP status that fails a job. Strict: a mistyped `format` would give a job that never fails. */
export const runTestCasesQuerySchema = z.strictObject({ format: z.enum(['json', 'junit']).default('json') });

export type RunTestCasesQuery = z.output<typeof runTestCasesQuerySchema>;
export type TryTestCaseInput = z.output<typeof tryTestCaseSchema>;
export type RunTestCasesInput = z.output<typeof runTestCasesSchema>;

export interface TestDifference {
  /** Of the destination, or null for the channel as a whole. */
  readonly metaDataId: number | null;
  /** `status`, `content`, `response` or `variables.<name>` of a destination, `variables` when none of them can be read, or `destination` when the channel has none of that number; `outcome`, `reply.status`, `reply.response` or `metadata.<name>` of the channel. A replay has also `error`, and `calls` and `reply.queued` of the channel. */
  readonly what: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

/** INCOMPLETE: nothing differs, but `missing` names something, so it proves nothing. NOT_RUN: not run to its end. */
export type TestVerdict = 'PASSED' | 'FAILED' | 'INCOMPLETE' | 'NOT_RUN';

/** Of one case, with all that came out. `verdict` is null when the case expects nothing. */
export interface TriedTestCase {
  readonly verdict: TestVerdict | null;
  readonly differences: readonly TestDifference[];
  readonly result: ChannelTestResult;
}

/** Without the messages: a run of many cases would be too large with them. */
export interface TestCaseRun {
  readonly id: string;
  /** Of the case that ran. Its result says nothing of another one. */
  readonly revision: number;
  readonly name: string;
  readonly verdict: TestVerdict;
  /** Why the message, or the test, failed, cut short. A script writes it, so it can quote the case. */
  readonly error: string | null;
  readonly differences: ReadonlyArray<Pick<TestDifference, 'metaDataId' | 'what'>>;
  /** How many things `MissingFromCase` names. */
  readonly missing: number;
  readonly durationMs: number;
}

export interface TestCasesRun {
  /** Of the version that ran. */
  readonly channelName: string;
  /** Every case passed, and there was one. */
  readonly passed: boolean;
  readonly cases: readonly TestCaseRun[];
}
