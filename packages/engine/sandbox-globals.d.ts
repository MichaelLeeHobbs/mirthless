// Ambient types for authoring scripts in your own editor. The JSDoc here shows
// in script authors' hover and completion.
//
// At the package root, not under src/, on purpose: in the engine's own tsconfig
// it would leak `msg`, `logger` and the rest into engine source as globals.
// core-models' scripting/sandbox-declarations.ts declares the same surface; keep
// the two in sync (sandbox-types-consistency.test.ts checks the names, and the members of the HL7 objects).

/** HL7 message proxy returned by parseHL7(). Path-based access to HL7 fields. */
interface Hl7MessageProxy {
  /** Get the first value at an HL7 path (e.g., "MSH.9.1", "PID.3"). */
  get(path: string): string | undefined;
  /** Get the first value that is not blank among the segments and repetitions the path does not number, a component with its subcomponents. */
  find(path: string): string | undefined;
  /** Get everything at an HL7 path as encoded: the whole field, repetition or component. */
  getRaw(path: string): string | undefined;
  /** Get the decoded text at an HL7 path (escape sequences resolved, a line break as "\n"). */
  getText(path: string): string | undefined;
  /** Whether everything at a path is the explicit null "" (delete what you have), where an empty value means no change. */
  isNull(path: string): boolean;
  /** Write the explicit null "" at a path: the receiver deletes what it has. */
  setNull(path: string): void;
  /** Replace whatever the path names (field, repetition, component or subcomponent) with the value. */
  set(path: string, value: string): void;
  /** Replace whatever the path names with free text; every delimiter is encoded. */
  setText(path: string, value: string): void;
  /** Delete a field by HL7 path. */
  delete(path: string): void;
  /** Serialize back to HL7 pipe-delimited format. */
  toString(): string;
  /** Message type (e.g., "ADT^A01"). */
  readonly messageType: string;
  /** Message control ID (MSH.10). */
  readonly messageControlId: string;
  /** Count of repeating segments by name (e.g., "OBX"). */
  getSegmentCount(name: string): number;
  /** Count of a field's repetitions (e.g., "PID.3"), over every segment the path does not number. An empty field has one. */
  getRepetitionCount(path: string): number;
  /** Get raw segment string by name and optional repeat index. */
  getSegmentString(name: string, index?: number): string | undefined;
  /** Every segment, or every one with the name, as objects that read and write the message. */
  segments(name?: string): Hl7Segment[];
  /** Each segment named `start` with those after it, up to the next one or the first named in `until`: groups("OBR", { until: "ORC" }). */
  groups(start: string, options?: { until?: string | readonly string[] }): Hl7Group[];
  /** The repetitions of a field: repetitions("PID.3") or repetitions("OBX[2].5"). */
  repetitions(field: string): Hl7Repetition[];
  /**
   * Insert a segment by its name or its whole text, or a copy of a segment, before or after
   * another, or at the end. Gives the new segment.
   */
  insertSegment(segment: string | Hl7Segment, place?: { before: Hl7Segment } | { after: Hl7Segment }): Hl7Segment;
}

/** One segment of an HL7 message. Its paths are those of the message without a segment number: segment.get("OBX.5.1"). */
interface Hl7Segment {
  /** The name of the segment, such as "OBX". */
  readonly name: string;
  /** Get the first value at a path, as encoded. */
  get(path: string): string | undefined;
  /** Get the first value that is not blank among the repetitions the path does not number, a component with its subcomponents. */
  find(path: string): string | undefined;
  /** Get everything at a path as encoded: the whole field, repetition or component. */
  getRaw(path: string): string | undefined;
  /** Get the decoded text at a path (escape sequences resolved, a line break as "\n"). */
  getText(path: string): string | undefined;
  /** Whether everything at a path is the explicit null "" (delete what you have), where an empty value means no change. */
  isNull(path: string): boolean;
  /** Write the explicit null "" at a path: the receiver deletes what it has. */
  setNull(path: string): void;
  /** Replace whatever the path names; ^, ~ and & in the value are kept. */
  set(path: string, value: string | number): void;
  /** Replace whatever the path names with free text; every delimiter is encoded. */
  setText(path: string, value: string | number): void;
  /** Delete a field, repetition, component or subcomponent. */
  delete(path: string): void;
  /** The repetitions of a field, such as repetitions("PID.3"). */
  repetitions(field: string): Hl7Repetition[];
  /** Take the segment out of the message. */
  remove(): void;
  /** The segment as HL7 text. */
  toString(): string;
}

/** One repetition of a field. Its paths are those of the field: repetition.get("PID.3.5"). */
interface Hl7Repetition {
  get(path: string): string | undefined;
  find(path: string): string | undefined;
  getRaw(path: string): string | undefined;
  getText(path: string): string | undefined;
  isNull(path: string): boolean;
  setNull(path: string): void;
  set(path: string, value: string | number): void;
  setText(path: string, value: string | number): void;
  /** The whole repetition as encoded. */
  toString(): string;
}

/** A segment and those that belong to it. */
interface Hl7Group {
  /** The segment the group starts with. */
  readonly first: Hl7Segment;
  /** The segments of the group, the first one too, or those with the name. */
  segments(name?: string): Hl7Segment[];
  /** Split the group again, such as the results of an order each with its notes: order.groups("OBX"). */
  groups(start: string, options?: { until?: string | readonly string[] }): Hl7Group[];
  /** The group as HL7 text. */
  toString(): string;
}

/** Logger for sandbox scripts. Any value is logged as text (String(value)). */
interface SandboxLogger {
  info(message: unknown): void;
  warn(message: unknown): void;
  error(message: unknown): void;
  debug(message: unknown): void;
}

/** Current message being processed. Type depends on inbound data type. */
declare var msg: unknown;
/** The message made from the transformer's outbound template, or `msg` when it has none. */
declare var tmp: unknown;
/** Destinations this message goes to. Source filter and transformer only. */
declare var destinationSet: {
  removeAll(): void;
  remove(destinations: string | number | ReadonlyArray<string | number>): void;
  removeAllExcept(destinations: string | number | ReadonlyArray<string | number>): void;
  add(destinations: string | number | ReadonlyArray<string | number>): void;
  contains(destinations: string | number | ReadonlyArray<string | number>): boolean;
  getConnectorNames(): string[];
};
/** Original inbound raw data string. Empty in deploy and undeploy scripts. */
declare var rawData: string;
/** The channel's id. Deploy, undeploy and JavaScript connector scripts only. */
declare var channelId: string;
/** The channel's name. Deploy, undeploy and JavaScript connector scripts only. */
declare var channelName: string;
/** The message a JavaScript destination is sending. JavaScript destination scripts only. */
declare var connectorMessage: {
  readonly channelId: string;
  readonly messageId: number;
  readonly metaDataId: number;
  readonly content: string;
  readonly dataType: string;
  readonly correlationId?: string;
  readonly variables?: Readonly<Record<string, unknown>>;
};
/** Source system metadata (read-only, frozen). Propagates through the pipeline. */
declare var sourceMap: Readonly<Record<string, unknown>>;
/** Channel-scoped persistent state. Cleared on channel redeploy. */
declare var channelMap: Record<string, unknown>;
/** Connector-scoped state. Lifetime of the connector instance. */
declare var connectorMap: Record<string, unknown>;
/** Response data from destination sends. */
declare var responseMap: Record<string, unknown>;
/** Per-channel map that persists across messages within a deployment. */
declare var globalChannelMap: Record<string, unknown>;
/** Global map (persistent, shared across all channels). */
declare var globalMap: Record<string, unknown>;
/** Configuration map (read-only, frozen). Access via "category.key" format. */
declare var configMap: Readonly<Record<string, unknown>>;
/** Logger for sandbox scripts. */
declare var logger: SandboxLogger;

/** Look a key up in responseMap, connectorMap, channelMap, globalChannelMap, globalMap, configMap, sourceMap (first defined wins). */
declare function $(key: string): unknown;
/** Get or set a channelMap entry. */
declare function $c(key: string): unknown;
declare function $c(key: string, value: unknown): void;
/** Get or set a connectorMap entry. */
declare function $co(key: string): unknown;
declare function $co(key: string, value: unknown): void;
/** Get or set a responseMap entry. */
declare function $r(key: string): unknown;
declare function $r(key: string, value: unknown): void;
/** Get or set a globalMap entry. */
declare function $g(key: string): unknown;
declare function $g(key: string, value: unknown): void;
/** Get or set a globalChannelMap entry. */
declare function $gc(key: string): unknown;
declare function $gc(key: string, value: unknown): void;
/** Get a sourceMap entry (read-only). */
declare function $s(key: string): unknown;
/** Get a configMap entry (read-only). */
declare function $cfg(key: string): unknown;

/** Parse an HL7v2 message string into a proxy object. */
declare function parseHL7(raw: string): Hl7MessageProxy;

/** Create an HL7 ACK message from the original raw message. */
declare function createACK(originalRaw: string, ackCode: string, textMessage?: string): string;

/** A record stored in / returned from a collection. */
interface CollectionRecord {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly payload: string | null;
  readonly expireAt: string | null;
  readonly createdAt: string;
}

/** Handle returned by getCollection(name) for reading/writing records. */
interface CollectionHandle {
  store(
    fields: Record<string, string | number | boolean>,
    payload: string,
    options?: { expireAt?: string; ttlSeconds?: number },
  ): Promise<CollectionRecord>;
  find(
    match: Record<string, string | number | boolean>,
    options?: {
      filter?: Record<string, string | number | boolean | ReadonlyArray<string | number | boolean>>;
      latest?: boolean;
      limit?: number;
      order?: 'asc' | 'desc';
    },
  ): Promise<CollectionRecord[]>;
  /** Null when it no longer exists, or has expired, unless "expireAt" is null or later than now. */
  update(
    id: string,
    changes: { fields?: Record<string, string | number | boolean>; payload?: string; expireAt?: string | null },
  ): Promise<CollectionRecord | null>;
  /** False when it was already gone. */
  delete(id: string): Promise<boolean>;
}

/** Access a durable, keyed record store shared across channels. */
declare function getCollection(name: string): CollectionHandle;

/** Load a configured resource's content by name (or null if none). */
declare function getResource(name: string): Promise<string | null>;

/** The result of an httpFetch call. */
interface HttpFetchResult {
  readonly status: number;
  readonly statusText: string;
  /** By the name in lower case. One that came more than once is a list, in the order it came. */
  readonly headers: Readonly<Record<string, string | readonly string[]>>;
  readonly body: string;
  /** Why `body` may not be what the server sent: bytes that could not be read are U+FFFD in it, or it is still compressed. */
  readonly charsetError?: string;
}

/** Perform an outbound HTTP request (private/loopback ranges blocked for SSRF). */
declare function httpFetch(
  url: string,
  options?: { method?: string; headers?: Record<string, string>; body?: string; timeout?: number },
): Promise<HttpFetchResult>;

/**
 * Route a raw message into another deployed, started channel by name. Look at
 * `success`: it is false when that channel answers with an error, and nothing
 * is thrown then. A channel that answers before its destinations reports no
 * error of theirs. Throws when the channel is not started or did not store the
 * message, and when the message has gone from channel to channel 25 times,
 * which ends a routing loop.
 */
declare function routeMessage(channelName: string, rawData: string): Promise<{
  /** False when the target channel has the message and answers with an error. Calling again makes a second message there. */
  success: boolean;
  /** The id the target channel gave the message. */
  messageId?: number;
  /** True when the target channel's source filter rejected the message. */
  filtered?: boolean;
  /** Why `success` is false. */
  error?: string;
  response?: string;
  /** Set when bytes of `response` could not be read, as in the `responseMap` entry of a destination. */
  charsetError?: string;
}>;

/** Run a parameterized query against a named Data Source. Use params ($1, $2, …; for MySQL ? each; for SQL Server @p1, @p2, …). */
declare function dbQuery(
  dataSourceName: string,
  sql: string,
  params?: readonly unknown[],
): Promise<readonly Record<string, unknown>[]>;

// ----- Helpers -----

/** A time zone is a name such as "America/New_York" or an offset such as "-05:00"; the server's when left out. */
interface ZoneOption {
  zone?: string;
}

type Hl7Precision = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'tenth' | 'hundredth' | 'millisecond';

/** What an HL7 timestamp says. */
interface Hl7Time {
  /** The moment; what the timestamp leaves out is the first of its kind (1980 is 1 January 1980, 00:00). */
  date: Date;
  /** How much of a date and time the timestamp has. */
  precision: Hl7Precision;
  /** The UTC offset it has, such as "-0500". */
  offset?: string;
  /** The zone it was read in. */
  zone: string;
}

/**
 * Dates by pattern (yyyy, yy, MMMM, MMM, MM, dd, HH, hh, mm, ss, SSS, a, EEE, Z, XXX; text between
 * single quotes), and HL7 timestamps.
 */
interface DateHelpers {
  /** The time now as text, by default yyyyMMddHHmmss. */
  now(pattern?: string, options?: ZoneOption): string;
  /** Read a date. Throws when the text is not what the pattern says; ignoreRest leaves out what comes after it. */
  parse(text: string | undefined, pattern: string, options?: ZoneOption & { ignoreRest?: boolean }): Date;
  /** Write a date. */
  format(date: Date, pattern: string, options?: ZoneOption): string;
  /** Read a date by one pattern and write it by another. The text is in `zone`, the result in `toZone`, or in `zone` without one. */
  convert(text: string | undefined, fromPattern: string, toPattern: string, options?: ZoneOption & { toZone?: string; ignoreRest?: boolean }): string;
  /** Read an HL7 timestamp and keep its precision and offset. */
  parseHL7(text: string | undefined, options?: ZoneOption): Hl7Time;
  /** Write an HL7 timestamp: one from parseHL7 with the precision and offset it had, a Date to the second with its offset. */
  formatHL7(time: Hl7Time | Date, options?: ZoneOption & { precision?: Hl7Precision; offset?: boolean }): string;
  /** Add to a date, or subtract with negative numbers. Days and longer keep the time of day when the clocks change. */
  add(
    date: Date,
    amounts: { years?: number; months?: number; weeks?: number; days?: number; hours?: number; minutes?: number; seconds?: number },
    options?: ZoneOption,
  ): Date;
  /** The age of someone born on the date of an HL7 timestamp (PID.7), today or at a date. */
  age(birthDate: string | undefined, options?: ZoneOption & { at?: Date }): { years: number; months: number; days: number };
}
/** Read, write and calculate with dates, in any time zone. */
declare var Dates: DateHelpers;

/** Text, bytes, or a message or segment, which stands for its text. */
type HelperData = string | number | Uint8Array | Hl7MessageProxy | Hl7Segment;

/** An encoding of bytes as text. Text is encoded as UTF-8. */
interface BytesAsText {
  /** Encode text or bytes. */
  encode(data: HelperData): string;
  /** Decode to text. Throws when the bytes are not text in the charset, UTF-8 by default. */
  decode(text: string | undefined, options?: { charset?: 'utf-8' | 'windows-1252' }): string;
  /** Decode to bytes. */
  decodeBytes(text: string | undefined): Uint8Array;
}
/** Encode and decode base64, such as a PDF in OBX.5. */
declare var Base64: BytesAsText;
/** Encode and decode hexadecimal. */
declare var Hex: BytesAsText;

/** Hashes of text (as UTF-8) or bytes, written as hexadecimal unless "base64" is given. */
interface HashHelpers {
  sha256(data: HelperData, encoding?: 'hex' | 'base64'): string;
  /** A hash that only someone with the key can make. */
  hmacSha256(key: string | Uint8Array, data: HelperData, encoding?: 'hex' | 'base64'): string;
}
/** Compute SHA-256 and HMAC-SHA-256. */
declare var Hash: HashHelpers;

/** Make a new random UUID. */
declare function newUUID(): string;

/**
 * Stands where the Mirth import could not convert a piece of a script, and stops the script. The
 * channel cannot be deployed while there is one: put what it should do in its place.
 */
declare function notConverted(mirth: string, why: string): any;
