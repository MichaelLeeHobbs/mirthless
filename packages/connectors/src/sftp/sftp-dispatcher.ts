// Connects per send so a stale connection is never reused across queue retries.

import { tryCatch, type Result } from '@galvanigraph/core-util';
import { attemptSend, isRefused, partnerAnswer, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';
import { createConnectorLogger, type ConnectorLogger } from '../logger.js';
import { withTimeoutSignal } from '../timeout.js';
import { SftpFileWrite } from './sftp-file-write.js';
import { cutOffAppend, resolveOutputFilename, unknownPlaceholders, unknownPlaceholderMessage } from '../file/file-dispatcher.js';
import { joinRemote } from './sftp-receiver.js';
import {
  createSsh2SftpClient,
  validateAuth,
  type SftpClient,
  type SftpClientFactory,
  type SftpConnectionOptions,
} from './sftp-client.js';

/** The client has no native AbortSignal support. */
const SEND_TIMEOUT_MS = 30_000;

export interface SftpDispatcherConfig extends SftpConnectionOptions {
  readonly remoteDirectory: string;
  readonly fileNameTemplate: string;
  readonly appendMode: boolean;
  /** Write under a temporary name, then rename. An append ignores it. */
  readonly tempFileEnabled: boolean;
}

export class SftpDispatcher implements DestinationConnectorRuntime {
  private readonly config: SftpDispatcherConfig;
  private readonly createClient: SftpClientFactory;
  private readonly logger: ConnectorLogger;
  private started = false;

  constructor(config: SftpDispatcherConfig, createClient?: SftpClientFactory, logger?: ConnectorLogger) {
    this.config = config;
    this.logger = logger ?? createConnectorLogger('SFTP');
    this.createClient = createClient ?? createSsh2SftpClient;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.host) throw new Error('Host is required');
      if (this.config.port < 1 || this.config.port > 65535) {
        throw new Error('Port must be between 1 and 65535');
      }
      if (!this.config.username) throw new Error('Username is required');
      const authError = validateAuth(this.config);
      if (authError) throw new Error(authError);
      if (!this.config.remoteDirectory) throw new Error('Remote directory is required');
      if (!this.config.fileNameTemplate) throw new Error('File name template is required');
      const unknown = unknownPlaceholders(this.config.fileNameTemplate);
      if (unknown.length > 0) throw new Error(unknownPlaceholderMessage(unknown));
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = true;
    });
  }

  variablesUsed(): readonly string[] {
    return [];
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.started) throw new Error('Dispatcher not started');
      if (signal.aborted) throw new Error('Send aborted');

      const filename = resolveOutputFilename(this.config.fileNameTemplate, {
        messageId: String(message.messageId),
        timestamp: String(Date.now()),
      });
      const remotePath = joinRemote(this.config.remoteDirectory, filename);

      const client = this.createClient(this.config);
      try {
        const cutOff = await this.write(client, remotePath, message.content, signal);
        return cutOff ?? { status: 'SENT' as const, content: remotePath };
      } finally {
        if (signal.aborted) client.destroy();
        else await client.end();
      }
    });
  }

  /** Null once the file is in place. */
  private async write(client: SftpClient, remotePath: string, content: string, signal: AbortSignal): Promise<ConnectorResponse | null> {
    const { remoteDirectory, appendMode, tempFileEnabled } = this.config;
    const write = new SftpFileWrite(client, { directory: remoteDirectory, path: remotePath, appendMode, tempFileEnabled });
    const done = write.run(Buffer.from(content, 'utf8'));
    try {
      await withTimeoutSignal(done, SEND_TIMEOUT_MS, 'SFTP send', signal);
    } catch (err) {
      const failure = await write.giveUp(done, err);
      if (failure !== null) {
        if (!write.appendBegan) throw failure;
        const cutOff = cutOffAppend(failure.message);
        return isRefused(failure) ? partnerAnswer(cutOff) : cutOff;
      }
    }
    const left = write.oldFileLeft;
    if (left !== null) this.logger.warn({ file: left }, 'SFTP file replaced, but the old one may be left under its temporary name');
    return null;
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
