// One message through a whole channel, with nothing sent or stored (#345). A case holds all that the run
// depends on: what a partner, a collection or a setting would have given is in it, not read live.

import { z } from 'zod/v4';

/** What a script can ask of the world outside its channel. */
export const TEST_CALL_KINDS = [
  'httpFetch', 'dbQuery', 'routeMessage', 'getResource', 'collectionStore', 'collectionFind', 'collectionUpdate', 'collectionDelete',
] as const;

/** More than one message asks for. A script in a loop must not fill the memory with what it asked. */
export const MAX_TEST_CALLS = 1_000;

export type TestCallKind = (typeof TEST_CALL_KINDS)[number];

/** Of a call by a deploy script; the others are a `metaDataId`, 0 for the source. */
export const TEST_CALL_AT_DEPLOY = 'DEPLOY';

const metaDataIdSchema = z.number().int().min(0);
export const testedDestinationNumberSchema = metaDataIdSchema.min(1);

const mapSchema = z.record(z.string(), z.unknown());

const collectionRecordSchema = z.strictObject({
  id: z.string(),
  fields: z.record(z.string(), z.string()),
  payload: z.string().nullable(),
  expireAt: z.string().nullable(),
  createdAt: z.string(),
});

const RESULT_SCHEMAS = {
  httpFetch: z.strictObject({
    status: z.number().int(),
    statusText: z.string().default(''),
    headers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).default({}),
    body: z.string().default(''),
    charsetError: z.string().optional(),
  }),
  dbQuery: z.array(mapSchema),
  routeMessage: z.strictObject({
    success: z.boolean(),
    messageId: z.number().int().optional(),
    filtered: z.boolean().optional(),
    error: z.string().optional(),
    response: z.string().optional(),
    charsetError: z.string().optional(),
  }),
  getResource: z.string().nullable(),
  collectionStore: collectionRecordSchema,
  collectionFind: z.array(collectionRecordSchema),
  collectionUpdate: collectionRecordSchema.nullable(),
  collectionDelete: z.boolean(),
} as const satisfies Record<TestCallKind, z.ZodType>;

/** `target`: the method and URL of an `httpFetch` (`GET https://...`), otherwise the name of the data source, channel, resource or collection. */
const callSchema = z.strictObject({
  at: z.union([z.literal(TEST_CALL_AT_DEPLOY), metaDataIdSchema]),
  kind: z.enum(TEST_CALL_KINDS),
  target: z.string().min(1),
  result: z.unknown().optional(),
  /** The call fails in the script with this text. */
  error: z.string().min(1).optional(),
}).transform((call, context) => {
  const { at, kind, target, result, error } = call;
  if ((result === undefined) === (error === undefined)) {
    context.addIssue({ code: 'custom', message: 'Give either a result or an error' });
    return z.NEVER;
  }
  if (error !== undefined) return { at, kind, target, error };
  const parsed = RESULT_SCHEMAS[kind].safeParse(result);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) context.addIssue({ code: 'custom', message: issue.message, path: ['result', ...issue.path] });
    return z.NEVER;
  }
  return { at, kind, target, result: parsed.data as unknown };
});

/** What the partner of a destination answers. */
const answerSchema = z.strictObject({
  metaDataId: testedDestinationNumberSchema,
  status: z.enum(['SENT', 'ERROR']),
  /** The answer itself, also one that refuses. */
  content: z.string().default(''),
  error: z.string().min(1).optional(),
  /** Of an ERROR: no queue sends it again. */
  final: z.boolean().default(false),
  /** Of an HTTP or FHIR destination, for the scripts that read them (D-582). Header names are in lower case. */
  statusCode: z.number().int().min(100).max(599).optional(),
  headers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
}).refine((a) => a.status === 'ERROR' || (a.error === undefined && !a.final), { message: 'Only an ERROR has an error or is final' })
  .refine((a) => a.status === 'SENT' || (a.statusCode === undefined && a.headers === undefined), { message: 'Scripts read a status code and headers of a SENT only' });

export function oncePerDestination(entries: ReadonlyArray<{ readonly metaDataId: number }>): boolean {
  return new Set(entries.map((entry) => entry.metaDataId)).size === entries.length;
}

export const channelTestCaseSchema = z.strictObject({
  /** Case and channel together stay under the API's 1 MB JSON body limit. */
  input: z.string().max(512 * 1024),
  sourceMap: mapSchema.default({}),
  /** At which the clock of the run stands still. */
  time: z.iso.datetime({ offset: true }),
  maps: z.strictObject({
    global: mapSchema.default({}),
    globalChannel: mapSchema.default({}),
    /** By `category.name`. */
    configuration: z.record(z.string(), z.string()).default({}),
  }).default({ global: {}, globalChannel: {}, configuration: {} }),
  answers: z.array(answerSchema).max(200).refine(oncePerDestination, { message: 'A destination has one answer' }).default([]),
  calls: z.array(callSchema).max(MAX_TEST_CALLS).default([]),
});

export type ChannelTestCaseInput = z.input<typeof channelTestCaseSchema>;
export type ChannelTestCase = z.output<typeof channelTestCaseSchema>;

export const TEST_CHANNEL_VERSIONS = ['SAVED', 'DEPLOYED'] as const;

export type TestChannelVersion = (typeof TEST_CHANNEL_VERSIONS)[number];

export interface TestLogLine {
  readonly at: typeof TEST_CALL_AT_DEPLOY | number;
  /** The script's name, as the message browser has it. */
  readonly script: string;
  readonly level: string;
  readonly text: string;
}

export interface TestedDestination {
  readonly metaDataId: number;
  readonly name: string;
  /** SENT: handed to the connector, which did not run. NOT_ROUTED: disabled, or left out by the source's scripts. */
  readonly status: 'SENT' | 'FILTERED' | 'QUEUED' | 'ERROR' | 'NOT_ROUTED';
  /** What it was to send; null when it came to nothing. */
  readonly content: string | null;
  /** The variables its settings name, with their values, null for one the message lacks. Null as a whole when its settings cannot be read. */
  readonly variables: Readonly<Record<string, unknown>> | null;
  /** After its response transformer. */
  readonly response: string | null;
  readonly error: string | null;
}

/** A call that a script made, whether or not the case answers it. */
export interface TestedCall {
  readonly at: typeof TEST_CALL_AT_DEPLOY | number;
  readonly kind: TestCallKind;
  readonly target: string;
  /** What the script passed besides the target. */
  readonly passed: unknown;
}

/** What the run met and the case does not give: the result may then not be what the channel would do. */
export interface MissingFromCase {
  readonly calls: ReadonlyArray<Pick<TestedCall, 'at' | 'kind' | 'target'>>;
  /** The destinations that were sent to and got an empty answer. */
  readonly answers: readonly number[];
  /** Names of configuration map entries. */
  readonly configuration: readonly string[];
}

export interface ChannelTestResult {
  /** NOT_RUN: the test itself could not be run to its end, and `error` says why. */
  readonly outcome: 'PROCESSED' | 'FILTERED' | 'ERROR' | 'NOT_RUN';
  readonly error: string | null;
  /** What the source tells its sender; null when nothing was. */
  readonly reply: {
    readonly status: 'PROCESSED' | 'FILTERED' | 'ERROR';
    readonly response: string | null;
    readonly queued: boolean;
    /** Those that the source's settings name, such as for the HTTP status of its answer, and that the message had. */
    readonly variables?: Readonly<Record<string, unknown>>;
  } | null;
  readonly destinations: readonly TestedDestination[];
  /** The channel's metadata columns that have a value. */
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly calls: readonly TestedCall[];
  readonly logs: readonly TestLogLine[];
  readonly missing: MissingFromCase;
  /** Of the server, which a script that reads local time depends on. */
  readonly timeZone: string;
  readonly durationMs: number;
}
