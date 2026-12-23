import { tryCatch, type Result } from '@galvanigraph/core-util';
import { scriptReturnText, type MessageMapChanges } from '@galvanigraph/engine';
import { isUnsendable, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';

export interface JavaScriptDispatcherConfig {
  readonly script: string;
}

export interface DestScriptAnswer {
  readonly returned: unknown;
  readonly mapChanges: MessageMapChanges;
}

/**
 * Supplied by the engine: runs the script in its sandbox. An `UnsendableError` says that no other run can do better.
 * `halted` keeps a script that still waits for its turn from starting; one that has started runs to its end (D-342).
 */
export type DestScriptRunner = (
  script: string,
  content: string,
  connectorMessage: ConnectorMessage,
  halted: AbortSignal,
) => Promise<Result<DestScriptAnswer>>;

export class JavaScriptDispatcher implements DestinationConnectorRuntime {
  private readonly config: JavaScriptDispatcherConfig;
  private started = false;
  private scriptRunner: DestScriptRunner | null = null;
  private reads: readonly string[] = [];

  constructor(config: JavaScriptDispatcherConfig) {
    this.config = config;
  }

  /** `reads` is what the script can read its message's variables by. Not given, it may read any. */
  setScriptRunner(runner: DestScriptRunner, reads: readonly string[] = ['channelMap']): void {
    this.scriptRunner = runner;
    this.reads = reads;
  }

  variablesUsed(): readonly string[] {
    return this.reads;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.script) {
        throw new Error('Script is required');
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = true;
    });
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return tryCatch(async () => {
      if (!this.started) {
        throw new Error('Dispatcher not started');
      }
      if (signal.aborted) {
        throw new Error('Send aborted');
      }

      if (!this.scriptRunner) {
        throw new Error('Script runner not set — call setScriptRunner before send');
      }

      const result = await this.scriptRunner(this.config.script, message.content, message, signal);
      if (!result.ok) {
        return {
          status: 'ERROR' as const,
          content: '',
          errorMessage: result.error.message,
          ...(isUnsendable(result.error) ? { final: true as const } : {}),
        };
      }

      const { returned, mapChanges } = result.value;
      return { status: 'SENT' as const, content: scriptReturnText(returned) ?? '', mapChanges };
    });
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
      this.scriptRunner = null;
    });
  }
}
