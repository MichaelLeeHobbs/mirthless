import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fillPlaceholders, placeholderNames, recordLookup, stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import type { DestinationConnectorRuntime, ConnectorMessage, ConnectorResponse } from '../base.js';
import { decodeBase64, encodeText, normalizeEncoding, isKnownEncoding, unknownEncodingMessage } from '../encoding.js';
import { retryWhileInUse } from '../file-in-use.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { tempFileName } from '../temp-file.js';
import { isMissing, resolveWithinRoots, type FileRoots } from './file-roots.js';
import { folderWithinRoots, openWithinRoots, writeWithinRoots } from './file-write.js';
import { retryUnlessWritten } from './file-version.js';

export interface FileDispatcherConfig {
  readonly directory: string;
  readonly outputPattern: string;
  readonly charset: BufferEncoding;
  readonly binary: boolean;
  readonly tempFileEnabled: boolean;
  readonly appendMode: boolean;
  /** Where the directory and each written file may be (FILE_CONNECTOR_ROOTS, D-315). */
  readonly roots: FileRoots;
}

/** One pass: an inserted value is never scanned for further placeholders. */
export function resolveOutputFilename(
  pattern: string,
  context: Readonly<Record<string, unknown>>,
): string {
  return fillPlaceholders(pattern, recordLookup(context));
}

export const FILENAME_PLACEHOLDERS: readonly string[] = ['messageId', 'timestamp'];

/** Refused at deploy: left in place, a placeholder would be written into the filename as literal text. */
export function unknownPlaceholders(pattern: string): readonly string[] {
  return placeholderNames(pattern).filter((name) => !FILENAME_PLACEHOLDERS.includes(name));
}

export function unknownPlaceholderMessage(names: readonly string[]): string {
  const bad = names.map((n) => '${' + n + '}').join(', ');
  const good = FILENAME_PLACEHOLDERS.map((n) => '${' + n + '}').join(' and ');
  return `The filename pattern uses ${bad}, which is not available. Use ${good}.`;
}

/** Of an append that failed once it had begun: another try would put the whole message behind the part that is there (D-707). */
export function cutOffAppend(reason: string): ConnectorResponse {
  return { status: 'ERROR', content: '', errorMessage: `${reason}, so it is not appended again`, final: true };
}

export class FileDispatcher implements DestinationConnectorRuntime {
  private readonly config: FileDispatcherConfig;
  private readonly logger: ConnectorLogger;
  private started = false;

  constructor(config: FileDispatcherConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.logger = logger ?? createConnectorLogger('FILE');
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.directory) {
        throw new Error('Directory is required');
      }
      if (!this.config.outputPattern) {
        throw new Error('Output pattern is required');
      }
      const unknown = unknownPlaceholders(this.config.outputPattern);
      if (unknown.length > 0) {
        throw new Error(unknownPlaceholderMessage(unknown));
      }
      if (!this.config.binary && !isKnownEncoding(this.config.charset)) {
        throw new Error(unknownEncodingMessage(this.config.charset));
      }
      await resolveWithinRoots(this.config.directory, this.config.roots);
      // Allowed (a "latest result" file is a real use), but said out loud: with
      // the same name for every message, each one replaces the one before it.
      if (!this.config.appendMode && !this.config.outputPattern.includes('${messageId}')) {
        this.logger.warn(
          { directory: this.config.directory, outputPattern: this.config.outputPattern },
          'File name pattern has no ${messageId} and append is off: a message that resolves to an existing file name overwrites it',
        );
      }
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
    return tryCatch(async () => {
      if (!this.started) {
        throw new Error('Dispatcher not started');
      }
      if (signal.aborted) {
        throw new Error('Send aborted');
      }

      const bytes = this.encode(message.content);

      // Checked on every write, not only at deploy: the directory or the file may
      // have been replaced by a symlink, and the name pattern may hold `..`.
      const directory = await folderWithinRoots(this.config.directory, this.config.roots);

      const context: Record<string, string> = {
        messageId: String(message.messageId),
        timestamp: String(Date.now()),
      };

      const filename = resolveOutputFilename(this.config.outputPattern, context);
      const outputPath = await resolveWithinRoots(path.join(directory, filename), this.config.roots);

      if (this.config.tempFileEnabled && !this.config.appendMode) {
        await this.writeViaTempFile(outputPath, bytes, signal);
      } else {
        const cutOff = await this.writeInPlace(outputPath, bytes);
        if (cutOff !== null) return cutOff;
      }

      return { status: 'SENT' as const, content: outputPath };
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
    });
  }

  /** Null once all of it is in the file. A replacement that is cut off rejects, as another try empties the file first. */
  private async writeInPlace(outputPath: string, bytes: Buffer): Promise<ConnectorResponse | null> {
    const { appendMode, roots } = this.config;
    const file = await openWithinRoots(outputPath, appendMode ? 'append' : 'replace', roots);
    try {
      await file.writeFile(bytes).finally(() => file.close());
      return null;
    } catch (err) {
      // Node's error for a write that stops part-way (a full disk) does not name the file.
      const reason = `${stderr(err).message}; ${outputPath} may hold part or all of this message`;
      if (appendMode) return cutOffAppend(reason);
      throw new Error(reason, { cause: err });
    }
  }

  private async writeViaTempFile(outputPath: string, bytes: Buffer, signal: AbortSignal): Promise<void> {
    const tmpPath = path.join(path.dirname(outputPath), tempFileName());
    try {
      await writeWithinRoots(tmpPath, bytes, 'new', this.config.roots);
      // A later message may have written the same file while this one waited.
      await retryUnlessWritten(outputPath, () => fs.rename(tmpPath, outputPath), signal);
    } catch (err) {
      await this.removeTempFile(tmpPath, signal);
      throw err;
    }
  }

  private async removeTempFile(tmpPath: string, signal: AbortSignal): Promise<void> {
    try {
      await retryWhileInUse(() => fs.unlink(tmpPath), signal);
    } catch (err) {
      if (!isMissing(err)) this.logger.warn({ ...errorInfo(err), file: tmpPath }, 'Temporary file could not be removed');
    }
  }

  private encode(content: string): Buffer {
    return this.config.binary ? decodeBase64(content) : encodeText(content, normalizeEncoding(this.config.charset));
  }
}
