// ===========================================
// DICOM Dispatcher (Destination Connector)
// ===========================================
// A dcmjs-dimse DICOM SCU that sends DICOM files via C-STORE.
// Expects message content to be a file path.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tryCatch, type Result } from '@galvanigraph/core-util';
import { attemptSend, isRefused, isUnsendable, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse } from '../base.js';
import { isMissing, resolveWithinRoots, type FileRoots } from '../file/file-roots.js';
import { createDimseSender, statusText } from './dimse-sender.js';
import { fileHash, resolveImage } from './image-path.js';

export interface DicomDispatcherConfig {
  readonly host: string;
  readonly port: number;
  readonly calledAETitle: string;
  readonly callingAETitle: string;
  readonly maxRetries: number;
  readonly retryDelayMs: number;
  readonly timeoutMs: number;
  /**
   * The directories the file named by the message may be in (FILE_CONNECTOR_ROOTS).
   * Message content is transformer-controlled, so without this a script could
   * send any DICOM file the server can read to the remote AE (#313).
   */
  readonly roots: FileRoots;
}

export interface DcmtkSendResult {
  readonly files: readonly string[];
  readonly fileCount: number;
  readonly durationMs: number;
  /** The warning statuses among the answers: stored, but changed or questioned by the remote AE. */
  readonly warnings: readonly number[];
}

export interface DcmtkSender {
  send(files: readonly string[]): Promise<Result<DcmtkSendResult>>;
  stop(): Promise<void>;
}

export type SenderFactory = (options: {
  readonly host: string;
  readonly port: number;
  readonly calledAETitle: string;
  readonly callingAETitle: string;
  readonly maxRetries: number;
  readonly retryDelayMs: number;
  readonly timeoutMs: number;
}) => Result<DcmtkSender>;

export class DicomDispatcher implements DestinationConnectorRuntime {
  private readonly config: DicomDispatcherConfig;
  private readonly createSender: SenderFactory;
  private sender: DcmtkSender | null = null;
  private started = false;

  constructor(config: DicomDispatcherConfig, createSender?: SenderFactory) {
    this.config = config;
    this.createSender = createSender ?? createDimseSender;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.host) {
        throw new Error('Host is required');
      }
      if (this.config.port < 1 || this.config.port > 65535) {
        throw new Error('Port must be between 1 and 65535');
      }
      if (this.config.calledAETitle.length > 16) {
        throw new Error('Called AE Title must be 16 characters or fewer');
      }
      if (this.config.callingAETitle.length > 16) {
        throw new Error('Calling AE Title must be 16 characters or fewer');
      }
      // Every send would be refused, and a queue retrying forever would hold
      // every message behind the first, so refuse to deploy instead.
      if (this.config.roots.allowed.length === 0) {
        throw new Error('DICOM Senders are turned off: FILE_CONNECTOR_ROOTS is not set. List the directories the files they send may be in.');
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      const result = this.createSender({
        host: this.config.host,
        port: this.config.port,
        calledAETitle: this.config.calledAETitle,
        callingAETitle: this.config.callingAETitle,
        maxRetries: this.config.maxRetries,
        retryDelayMs: this.config.retryDelayMs,
        timeoutMs: this.config.timeoutMs,
      });
      if (!result.ok) {
        throw result.error;
      }
      this.sender = result.value;
      this.started = true;
    });
  }

  variablesUsed(): readonly string[] {
    return [];
  }

  async missingInput(content: string): Promise<string | null> {
    const file = content.trim();
    if (!path.isAbsolute(file)) return null;
    const missing = `DICOM file ${fileHash(file)}`;
    return resolveWithinRoots(file, this.config.roots, missing).then(fs.access)
      .then(() => null, (err: unknown) => (isMissing(err) ? missing : null));
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.started || !this.sender) {
        throw new Error('Dispatcher not started');
      }
      if (signal.aborted) {
        throw new Error('Send aborted');
      }
      if (!message.content.trim()) {
        throw new Error('Message content is empty — expected a DICOM file path');
      }

      const file = message.content.trim();
      if (!path.isAbsolute(file)) {
        return { status: 'ERROR' as const, content: '', errorMessage: 'The message content is not the absolute path of a DICOM file' };
      }
      const allowed = await tryCatch(resolveImage(file, this.config.roots));
      if (!allowed.ok) {
        return { status: 'ERROR' as const, content: '', errorMessage: allowed.error.message };
      }
      const sendResult = await this.sender.send([allowed.value]);
      if (!sendResult.ok) {
        if (isUnsendable(sendResult.error)) throw sendResult.error;
        return {
          status: 'ERROR' as const,
          content: '',
          errorMessage: sendResult.error.message,
          ...(isRefused(sendResult.error) ? { answered: true as const } : {}),
        };
      }

      const { fileCount, durationMs, warnings } = sendResult.value;
      const warned = warnings.map((status) => `, warning=${statusText(status)}`).join('');
      return {
        status: 'SENT' as const,
        content: `files=${String(fileCount)}, durationMs=${String(durationMs)}${warned}`,
      };
    });
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (this.sender) {
        await this.sender.stop();
      }
      this.started = false;
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (this.sender) {
        await this.sender.stop();
      }
      this.started = false;
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.sender = null;
      this.started = false;
    });
  }
}


