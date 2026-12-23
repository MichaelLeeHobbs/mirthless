import { fillPlaceholders, recordLookup, tryCatch, type Result } from '@galvanigraph/core-util';
import { fillAddress } from '../address.js';
import { attemptSend, DISPATCH_STATUS, variableNames, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse, type DispatchResult } from '../base.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { getChannelDispatcher, hasChannel } from './channel-registry.js';
import { charsetFlag } from '../encoding.js';
import { hopRefusal, onNextHop } from './channel-hops.js';

export interface ChannelDispatcherConfig {
  readonly targetChannelId: string;
  readonly waitForResponse: boolean;
}

/** The target as crash recovery compares it, where an unknown name is left as written; a send refuses one. */
export function resolveTarget(target: string, variables: Readonly<Record<string, unknown>> | undefined): string {
  return fillPlaceholders(target, recordLookup(variables ?? {}));
}

/**
 * The target's response mode decides what this channel is told (D-480): `destinationFailed` is not read. A reported error is final, since the target keeps the message,
 * where it can be reprocessed, and a resend would be a second one there (D-393).
 */
function handedOff(target: string, result: DispatchResult, waitForResponse: boolean): ConnectorResponse {
  const id = String(result.messageId);
  if (result.status === DISPATCH_STATUS.ERROR) {
    return { status: 'ERROR', content: '', errorMessage: `Target channel ${target} recorded message ${id} with an ERROR status`, final: true, answered: true };
  }
  if (!waitForResponse || !result.response) return { status: 'SENT', content: `messageId=${id}` };
  return { status: 'SENT', content: result.response, ...charsetFlag(result) };
}

export class ChannelDispatcher implements DestinationConnectorRuntime {
  private readonly config: ChannelDispatcherConfig;
  private readonly logger: ConnectorLogger;
  private started = false;

  constructor(config: ChannelDispatcherConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.logger = logger ?? createConnectorLogger('CHANNEL');
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.targetChannelId) {
        throw new Error('Target channel ID is required');
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = true;
    });
  }

  variablesUsed(): readonly string[] {
    return variableNames([this.config.targetChannelId]);
  }

  /** The target may be `${name}`, filled per message, so a router picks the channel at run time (Mirth's `${destinationChannelId}`). */
  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.started) throw new Error('Dispatcher not started');
      if (signal.aborted) throw new Error('Send aborted');

      const refusal = hopRefusal(this.config.targetChannelId);
      if (refusal !== null) return { status: 'ERROR' as const, content: '', errorMessage: refusal, final: true as const };

      const target = fillAddress(this.config.targetChannelId, message);
      const dispatcher = getChannelDispatcher(target);
      if (!dispatcher) {
        return {
          status: 'ERROR' as const,
          content: '',
          errorMessage: `Target channel ${target} is not deployed or not registered`,
        };
      }

      const result = await onNextHop((channelHops) => dispatcher({
        content: message.content,
        sourceMap: {
          connectorType: 'CHANNEL',
          sourceChannelId: message.channelId,
          sourceMessageId: message.messageId,
          sourceMetaDataId: message.metaDataId,
          channelHops,
          ...(message.correlationId ? { correlationId: message.correlationId } : {}),
        },
      }));

      if (!result.ok) {
        const { channelId, messageId, metaDataId } = message;
        this.logger.error({ ...errorInfo(result.error), channelId, messageId, metaDataId, targetChannelId: target }, 'The target channel did not take the message');
        return {
          status: 'ERROR' as const,
          content: '',
          errorMessage: result.error.message,
        };
      }

      return handedOff(target, result.value, this.config.waitForResponse);
    });
  }

  isTargetAvailable(): boolean {
    return hasChannel(this.config.targetChannelId);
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
    });
  }
}
