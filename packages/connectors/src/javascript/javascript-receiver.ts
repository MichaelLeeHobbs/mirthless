import { plural, settleUnlessAborted, stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import type { SourceConnectorRuntime, SourceHealthHandler, SourceLeftOutHandler, SourceLossHandler, MessageDispatcher, RawMessage } from '../base.js';
import { dispatchFailure } from '../base.js';
import { isMessageObject, scriptReturnText } from '@galvanigraph/engine';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';

export interface JavaScriptReceiverConfig {
  readonly script: string;
  readonly pollingIntervalMs: number;
}

/**
 * Callback provided by the engine to execute a user script in the sandbox.
 * Returns the script's return value. `halted` keeps a script that still waits for its turn from
 * starting; what one that has started returns is kept for the next start (D-371).
 */
export type ScriptRunner = (script: string, halted: AbortSignal) => Promise<Result<unknown>>;

interface ScriptRun {
  /** False when there is no script runner, or the script failed, which is reported then. */
  readonly worked: boolean;
  readonly messages: readonly string[];
  /** Items left out that a script does not return to say that it has nothing to send. */
  readonly noMessage: number;
}

const NOTHING_RUN: ScriptRun = { worked: false, messages: [], noMessage: 0 };

export class JavaScriptReceiver implements SourceConnectorRuntime {
  private readonly config: JavaScriptReceiverConfig;
  private readonly logger: ConnectorLogger;
  private dispatcher: MessageDispatcher | null = null;
  private health: SourceHealthHandler = () => undefined;
  private leftOut: SourceLeftOutHandler = () => undefined;
  private loss: SourceLossHandler = () => undefined;
  private scriptRunner: ScriptRunner | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  /** The poll cycle in flight, of this start or of one that was halted; there is never a second. */
  private cycle: Promise<void> | null = null;
  /** Of the current start: its cycle sends no more once a halt aborts it. */
  private halted = new AbortController();
  /** What the script returned and is not sent yet, last first. Nothing else holds it, so a halt keeps it for the next start. */
  private waiting: string[] = [];

  constructor(config: JavaScriptReceiverConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.logger = logger ?? createConnectorLogger('JAVASCRIPT');
  }

  setScriptRunner(runner: ScriptRunner): void {
    this.scriptRunner = runner;
  }

  setDispatcher(dispatcher: MessageDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setHealthHandler(handler: SourceHealthHandler): void {
    this.health = handler;
  }

  setLeftOutHandler(handler: SourceLeftOutHandler): void {
    this.leftOut = handler;
  }

  setLossHandler(handler: SourceLossHandler): void {
    this.loss = handler;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.script) {
        throw new Error('Script is required');
      }
      if (this.config.pollingIntervalMs < 100) {
        throw new Error('Polling interval must be at least 100ms');
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.dispatcher) {
        throw new Error('Dispatcher not set — call setDispatcher before start');
      }

      this.halted = new AbortController();
      const { signal } = this.halted;
      this.pollTimer = setInterval(() => {
        this.poll(signal);
      }, this.config.pollingIntervalMs);
      if (this.waiting.length > 0) this.poll(signal);
    });
  }

  /** Waits for the script under way and for all it returned, however long that takes, until a halt. */
  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.clearPollTimer();
      const { signal } = this.halted;
      // More than once when the first is of a start that was halted, whose rest the next one sends.
      while (this.cycle !== null && await settleUnlessAborted(this.cycle, signal));
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.clearPollTimer();
      this.halted.abort();
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.dispatcher = null;
      this.scriptRunner = null;
      this.reportWaiting();
    });
  }

  private poll(halted: AbortSignal): void {
    if (this.cycle !== null) return;
    this.cycle = this.pollCycle(halted).finally(() => {
      this.cycle = null;
      if (this.waiting.length > 0 && this.dispatcher && !this.halted.signal.aborted) this.poll(this.halted.signal);
      else this.reportWaiting();
    });
  }

  private async pollCycle(halted: AbortSignal): Promise<void> {
    try {
      const run = this.waiting.length === 0 ? await this.executeScript(halted) : NOTHING_RUN;
      if (run.messages.length > 0) this.waiting = [...run.messages].reverse();
      if (run.worked) this.reportWorked(halted, run.noMessage);
      const unrecorded = await this.sendWaiting(halted);
      if (unrecorded > 0) this.loss(unrecordedLoss(unrecorded));
    } catch (err) {
      // Log it: otherwise a broken script leaves the channel STARTED yet silently producing nothing.
      this.logger.error(errorInfo(err), 'JavaScript source poll cycle failed');
      this.reportHealth(halted, stderr(err));
    }
  }

  private isRunning(halted: AbortSignal): boolean {
    return this.pollTimer !== null && !halted.aborted;
  }

  private reportHealth(halted: AbortSignal, failure: Error | null): void {
    if (this.isRunning(halted)) this.health(failure);
  }

  private reportWorked(halted: AbortSignal, noMessage: number): void {
    if (!this.isRunning(halted)) return;
    this.health(null);
    this.leftOut(noMessage > 0 ? noMessageLeftOut(noMessage) : null);
  }

  /** How many of them could not be recorded. */
  private async sendWaiting(halted: AbortSignal): Promise<number> {
    const { dispatcher } = this;
    let unrecorded = 0;
    if (!dispatcher) return unrecorded;
    while (!halted.aborted) {
      const content = this.waiting.pop();
      if (content === undefined) break;
      const raw: RawMessage = {
        content,
        sourceMap: { connectorType: 'JAVASCRIPT', executedAt: Date.now() },
      };
      const dispatched = await tryCatch(() => dispatcher(raw));
      const failure = dispatched.ok ? dispatchFailure(dispatched.value) : dispatched.error;
      if (failure !== null) this.logger.error(errorInfo(failure), 'JavaScript source message dispatch failed; it is not sent again');
      // One that ended in an error is stored, and its alert is the pipeline's.
      if (!dispatched.ok || !dispatched.value.ok) unrecorded += 1;
    }
    return unrecorded;
  }

  private reportWaiting(): void {
    if (this.waiting.length === 0) return;
    if (this.dispatcher) {
      this.logger.warn({ kept: this.waiting.length }, 'A halt kept messages that the JavaScript source script returned; the next start sends them');
      return;
    }
    this.logger.error(
      { lost: this.waiting.length },
      'Messages that the JavaScript source script returned are lost: the channel was halted before they were sent, and then undeployed',
    );
    this.loss(new Error(`${plural(this.waiting.length, 'message')} that the script returned had not been sent when the channel was undeployed`));
    this.waiting = [];
  }

  private async executeScript(halted: AbortSignal): Promise<ScriptRun> {
    // Without a sandbox runner, we cannot execute user scripts safely.
    if (!this.scriptRunner) return NOTHING_RUN;

    const result = await this.scriptRunner(this.config.script, halted);
    if (!result.ok) {
      // The caller logs only thrown errors; unlogged, this leaves a silently dead channel.
      this.logger.error(errorInfo(result.error), 'JavaScript source script returned an error');
      this.reportHealth(halted, result.error);
      return NOTHING_RUN;
    }
    const messages = normalizeScriptResult(result.value);
    const items = itemCount(result.value);
    if (items > messages.length) {
      this.logger.warn(
        { items, skipped: items - messages.length },
        'JavaScript source script returned items that hold no message; skipped (empty text, null, true or false in an array, or an object without data, which is also what a promise becomes that was not awaited)',
      );
    }
    return { worked: true, messages, noMessage: items - messages.length - emptyTexts(result.value) };
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

export function normalizeScriptResult(value: unknown): readonly string[] {
  // `cond && text` leaves a boolean in an array where there is no message.
  const items = Array.isArray(value) ? value.filter((item) => typeof item !== 'boolean') : [value];
  return items.map(messageText).filter((text) => text !== '');
}

/** A single null, undefined or empty text is how a script says that it has nothing to send. */
function itemCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  return value === null || value === undefined || value === '' ? 0 : 1;
}

/** Empty text in a list says, as it does alone, that there is nothing to send. */
function emptyTexts(value: unknown): number {
  return Array.isArray(value) ? value.filter((item) => item === '').length : 0;
}

/** Counts only, here and below: the text goes into alerts, and what a script returned may be PHI. */
function noMessageLeftOut(count: number): Error {
  return new Error(`${plural(count, 'item')} that the script returned held no message and ${count === 1 ? 'was' : 'were'} skipped. The server log has more`);
}

function unrecordedLoss(count: number): Error {
  return new Error(`${plural(count, 'message')} that the script returned could not be recorded and ${count === 1 ? 'is' : 'are'} not sent again. The server log has more`);
}

/** '' when the item holds no message. */
function messageText(item: unknown): string {
  const isEmpty = typeof item === 'object' && item !== null && !isMessageObject(item) && Object.keys(item).length === 0;
  return isEmpty ? '' : (scriptReturnText(item) ?? '');
}
