import { fillPlaceholders, halfCharacter, loneSurrogate, placeholderNames, recordLookup, tryCatch, type Result } from '@galvanigraph/core-util';
import type { DestinationMaps, MessageMapChanges } from '@galvanigraph/engine';
import type { HeaderValues } from './http-headers.js';

export interface ConnectorLifecycle {
  onDeploy(): Promise<Result<void>>;
  onStart(): Promise<Result<void>>;
  /** Graceful stop. */
  onStop(): Promise<Result<void>>;
  /** Forced stop. */
  onHalt(): Promise<Result<void>>;
  onUndeploy(): Promise<Result<void>>;
}

export interface RawMessage {
  readonly content: string;
  readonly sourceMap: Readonly<Record<string, unknown>>;
  /**
   * Called once the message is in the store and before any script or destination runs: a source
   * that only answers "received" need not wait for them. `recoverable` is false when the channel
   * does not store raw content, so a restart finds the message and cannot run it again. Not every
   * dispatcher calls it. Must not throw.
   */
  readonly onStored?: ((stored: { readonly recoverable: boolean }) => void) | undefined;
  /** Names of script map values the source needs once the message has run; `DispatchResult.variables` has them. */
  readonly variablesWanted?: readonly string[] | undefined;
}

/**
 * FILTERED was received and deliberately not routed, so a source still acknowledges it
 * (ACK AA, HTTP 200). ERROR answers NAK AE.
 */
export const DISPATCH_STATUS = {
  PROCESSED: 'PROCESSED',
  FILTERED: 'FILTERED',
  ERROR: 'ERROR',
} as const;
export type DispatchStatus = typeof DISPATCH_STATUS[keyof typeof DISPATCH_STATUS];

export interface DispatchResult {
  readonly messageId: number;
  readonly response?: string;
  /** Of `response`, as {@link ConnectorResponse.charsetError}. */
  readonly charsetError?: string;
  /** Absent means PROCESSED. */
  readonly status?: DispatchStatus | undefined;
  /**
   * True when a queued destination has not delivered the message yet, or the
   * channel answers on receipt and has yet to process it. A source
   * that would remove what it read (a file it deletes or moves) must keep it
   * until its {@link InputLookup} says that it is done with.
   */
  readonly queued?: boolean | undefined;
  /**
   * True when a destination or the postprocessor failed although `status` is
   * PROCESSED: the channel does not tell the sender what its destinations did
   * (AUTO_AFTER_TRANSFORMER). A source must still keep what it
   * read, so the message can be reprocessed.
   */
  readonly destinationFailed?: boolean | undefined;
  /**
   * Those of `RawMessage.variablesWanted` that a script map holds once the message has run (response, channel,
   * connector, global channel, global, configuration map; the first with a name wins, as in Mirth). Absent when none were asked for, and when the message has yet to run: the channel answers on receipt.
   */
  readonly variables?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Why a source must not treat a dispatched message as handled, or null when the
 * pipeline accepted it (processed or filtered).
 *
 * Two different failures share this answer, and `result.ok` tells them apart:
 * - `!result.ok`: the pipeline could not take the message at all. Nothing was
 *   recorded, so the source must keep it and offer it again.
 * - `result.ok` with status ERROR: the message was recorded with an error. The
 *   source must still not report success (no 200, no ACK AA, no delete), but
 *   offering it again would process it twice.
 */
export function dispatchFailure(result: Result<DispatchResult>): Error | null {
  if (!result.ok) return result.error;
  if (result.value.status === DISPATCH_STATUS.ERROR) {
    return new Error(`Message ${String(result.value.messageId)} was recorded with an ERROR status`);
  }
  return null;
}

export type MessageDispatcher = (raw: RawMessage) => Promise<Result<DispatchResult>>;

/**
 * For a source that stopped itself on an error it cannot get past (a message the pipeline
 * never stores). The engine stops the channel and raises an event and an alert.
 */
export type SourceFatalHandler = (error: Error) => void;

/**
 * Told of each poll, and of a connection to a partner when it is made, when it is lost (null, then why)
 * and when it cannot be made, while the source runs: why it failed, or null when it worked. The engine
 * decides which failures are due an alert.
 */
export type SourceHealthHandler = (failure: Error | null) => void;

/**
 * Told of each poll that worked: what the source had to leave out because it is no message, or null. Apart from
 * the health, so that neither hides the other (D-707).
 */
export type SourceLeftOutHandler = (leftOut: Error | null) => void;

/** Called each time messages are gone for good, also while the source stops or no longer runs (D-707). */
export type SourceLossHandler = (loss: Error) => void;

export const INPUT_STATE = {
  /** Every message with the id has ended, and each destination that failed has delivered since. */
  DONE: 'DONE',
  NEEDED: 'NEEDED',
} as const;
export type InputState = typeof INPUT_STATE[keyof typeof INPUT_STATE];

/**
 * Whether a message can still need the input it names, by correlation id. A message made from another
 * (a reprocess, or what a Channel Writer or a script hands on) has the same id, so its state counts too.
 * An id with no message in the source's own channel is absent: it is not stored yet, or it was deleted.
 */
export type InputLookup = (correlationIds: readonly string[]) => Promise<Result<ReadonlyMap<string, InputState>>>;

export interface SourceConnectorRuntime extends ConnectorLifecycle {
  setDispatcher(dispatcher: MessageDispatcher): void;
  /** Only sources that poll, or that connect to their partner, have it. */
  setHealthHandler?(handler: SourceHealthHandler): void;
  /** Only sources whose input can hold what is no message have it. */
  setLeftOutHandler?(handler: SourceLeftOutHandler): void;
  /** Only sources that may hold the one copy of a message have it. */
  setLossHandler?(handler: SourceLossHandler): void;
  /** Only sources that can stop themselves have it. */
  setFatalHandler?(handler: SourceFatalHandler): void;
  /** Only sources whose messages name an input that they remove have it. */
  setInputLookup?(lookup: InputLookup): void;
}

export interface ConnectorMessage {
  readonly channelId: string;
  readonly messageId: number;
  readonly metaDataId: number;
  readonly content: string;
  readonly dataType: string;
  readonly correlationId?: string | undefined;
  /** Script map values as this destination saw them (connector, channel, response maps; the first with a name wins). */
  readonly variables?: Readonly<Record<string, unknown>> | undefined;
  /** The same values, each in its own map: for a destination that runs a script, unless they were not kept for a later send. */
  readonly maps?: DestinationMaps | undefined;
}

/** By {@link fillPlaceholders}. A name the message lacks is left as written, so a mistake shows in what is sent. */
export function fillVariables(text: string, message: Pick<ConnectorMessage, 'variables'>): string {
  return message.variables ? wholeCharacters(fillPlaceholders(text, recordLookup(message.variables))) : text;
}

/** Why another try can never send the message. {@link attemptSend} makes it final, and so does the JavaScript destination, whose script runner gives it. */
export class UnsendableError extends Error {
  /** `tryCatch` keeps an error's own properties and not its class. */
  readonly isUnsendable = true;
}

export function isUnsendable(err: unknown): err is Error & { readonly isUnsendable: true } {
  return err instanceof Error && 'isUnsendable' in err && err.isUnsendable === true;
}

/** The partner answered that it did not take the message. {@link attemptSend} gives it as that answer (D-557). */
export class RefusedError extends Error {
  /** As `isUnsendable`. */
  readonly isRefused = true;
  /** The partner's own text, which may quote the message or an address, so it goes into the response and not into the error. */
  readonly answer: string;

  constructor(message: string, { answer = '', ...options }: ErrorOptions & { readonly answer?: string } = {}) {
    super(message, options);
    this.answer = answer;
  }
}

export function isRefused(err: unknown): err is RefusedError {
  return err instanceof Error && 'isRefused' in err && err.isRefused === true;
}

/** `tryCatch` for a send: an {@link UnsendableError} is an ERROR that no queue retries, a {@link RefusedError} the partner's answer. */
export function attemptSend(send: () => Promise<ConnectorResponse>): Promise<Result<ConnectorResponse>> {
  return tryCatch(() => send().catch((err: unknown) => {
    if (isRefused(err)) return partnerAnswer({ status: 'ERROR', content: err.answer, errorMessage: err.message });
    if (!isUnsendable(err)) throw err;
    return { status: 'ERROR' as const, content: '', errorMessage: err.message, final: true as const };
  }));
}

/** What a partner answered to a message: a refusal without content is marked as one (D-557). */
export function partnerAnswer(response: ConnectorResponse): ConnectorResponse {
  return response.status === 'ERROR' && response.content === '' ? { ...response, answered: true } : response;
}

/** Throws an {@link UnsendableError} for a value a script cut through a character: it would be sent with U+FFFD in it, and read SENT. */
export function wholeCharacters(filled: string): string {
  const half = loneSurrogate(filled);
  if (half === null) return filled;
  throw new UnsendableError(`A value filled in from the message holds ${halfCharacter(half)}; nothing was sent`);
}

/** The names {@link fillVariables} looks up in these texts. */
export function variableNames(texts: readonly string[]): readonly string[] {
  return [...new Set(texts.flatMap(placeholderNames))].filter((name) => name !== '');
}

export interface ConnectorResponse {
  readonly status: 'SENT' | 'ERROR';
  readonly content: string;
  readonly errorMessage?: string;
  /** Why `content` may not be what the partner answered: bytes that could not be read are U+FFFD in it, or it is the base64 of an answer in an unknown coding. Holds none of the content (D-514). */
  readonly charsetError?: string;
  /** Of a SENT over HTTP: the status and the headers of the answer (D-582). */
  readonly statusCode?: number;
  readonly headers?: HeaderValues;
  /**
   * On an ERROR: sending it again would do harm or cannot help. The partner has the message although
   * something failed after that, so it would get a second copy (D-393, D-474), or the message can never be sent as it is (D-401),
   * or the partner refused it and would most often refuse it again (D-706).
   * The send ends ERROR and is not queued for a retry.
   */
  readonly final?: true;
  /** On an ERROR without content: the partner did answer the message. Left out when nothing was sent, or it is not known (D-557). */
  readonly answered?: true;
  /** Of a SENT: what a script that is the destination changed in the message's maps (D-544). */
  readonly mapChanges?: MessageMapChanges;
}

export interface DestinationConnectorRuntime extends ConnectorLifecycle {
  send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>>;
  /**
   * The names in `message.variables` that sending this message looks up. Crash recovery
   * does not send a message whose variables were not kept to a destination that names any.
   */
  variablesUsed(message: ConnectorMessage): readonly string[];
  /**
   * For a connector whose content only names what it sends: what of it is gone, as text for whoever wants
   * the message sent again, or null. It is null too when that cannot be told: the send then says why (D-553).
   */
  missingInput?(content: string): Promise<string | null>;
}
