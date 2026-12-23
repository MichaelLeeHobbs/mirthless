// The quarantine ledger lives as a sidecar in the remote directory so a restart
// (new instance) does not re-dispatch an already-dispatched file.

import { charsetFlag, decodePayload, normalizeEncoding, isKnownEncoding, unknownEncodingMessage, warnOfCharset } from '../encoding.js';
import { settleUnlessAborted, stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import type { SourceConnectorRuntime, SourceHealthHandler, MessageDispatcher, RawMessage } from '../base.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { selectsFileName } from '../file/file-receiver.js';
import { withTimeout } from '../timeout.js';
import { connectFresh } from '../client-lifecycle.js';
import { PollBackoff } from '../retry-wait.js';
import {
  QUARANTINE_LEDGER_NAME,
  QUARANTINE_LEDGER_NAMES,
  QuarantineLedger,
  dispatchQuarantined,
  isQuarantineLedgerName,
  isTooNew,
  type FileVersion,
  type LedgerStorage,
} from '../quarantine-ledger.js';
import {
  createSsh2SftpClient,
  validateAuth,
  type SftpClient,
  type SftpClientFactory,
  type SftpConnectionOptions,
  type SftpFileInfo,
} from './sftp-client.js';

/** A hung server must not wedge the poll loop. */
const SFTP_OP_TIMEOUT_MS = 30_000;

const SFTP_POST_ACTION = {
  DELETE: 'DELETE',
  MOVE: 'MOVE',
  NONE: 'NONE',
} as const;
type SftpPostAction = typeof SFTP_POST_ACTION[keyof typeof SFTP_POST_ACTION];

export { SFTP_POST_ACTION };
export type { SftpPostAction };

export interface SftpReceiverConfig extends SftpConnectionOptions {
  readonly remoteDirectory: string;
  readonly filePattern: string;
  readonly pollingIntervalMs: number;
  readonly afterProcessing: SftpPostAction;
  readonly moveToDirectory: string;
  readonly minFileAgeMs: number;
  /** Leave names starting with `.` alone, as a Mirth File Reader does by default. */
  readonly ignoreDot: boolean;
  /** UTF-8 when unset. */
  readonly charset?: string | undefined;
}

export function joinRemote(dir: string, name: string): string {
  const trimmed = dir.endsWith('/') ? dir.slice(0, -1) : dir;
  return `${trimmed}/${name}`;
}

/** One start of the source and its connection. A cycle that outlives a halt keeps its own, not a later start's. */
interface Session {
  client: SftpClient | null;
  /** Of the connect at its start, which no earlier cycle holds up: a partner that is away is told of at once. */
  opening: boolean;
  /** Of a connect that has not ended. */
  connecting: SftpClient | null;
  /** False once stop or halt is asked for, so a poll cycle in progress takes no more files. */
  live: boolean;
  /** Ends once the file in hand is deleted, moved, quarantined or left. */
  file: Promise<void>;
  /** The file in hand was read: from here on it is processed and settled, whatever stops the source. */
  taken: boolean;
  ledgerRead: boolean;
}

/** A file that was read keeps the connection, and the cycle closes it. */
function destroyIdle(session: Session): void {
  if (session.taken) return;
  session.connecting?.destroy();
  session.client?.destroy();
  session.client = null;
}

export class SftpReceiver implements SourceConnectorRuntime {
  private readonly config: SftpReceiverConfig;
  private readonly createClient: SftpClientFactory;
  private readonly logger: ConnectorLogger;
  private dispatcher: MessageDispatcher | null = null;
  private health: SourceHealthHandler = () => undefined;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly backoff: PollBackoff;
  private session: Session | null = null;
  /** Of the latest start: a halt aborts it, which ends what a stop waits for. */
  private halted = new AbortController();
  /** The session of the poll cycle in flight; there is never a second cycle. */
  private polling: Session | null = null;
  /** Dispatched files whose pipeline errored or whose post-action failed, so they are not re-dispatched. */
  private readonly quarantine: QuarantineLedger;

  constructor(config: SftpReceiverConfig, createClient?: SftpClientFactory, logger?: ConnectorLogger) {
    this.config = config;
    this.createClient = createClient ?? createSsh2SftpClient;
    this.logger = logger ?? createConnectorLogger('SFTP');
    this.backoff = new PollBackoff(config.pollingIntervalMs);
    this.quarantine = new QuarantineLedger(
      this.remoteLedgerStorage(), joinRemote(config.remoteDirectory, QUARANTINE_LEDGER_NAME), this.logger,
    );
  }

  setDispatcher(dispatcher: MessageDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setHealthHandler(handler: SourceHealthHandler): void {
    this.health = handler;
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
      if (!this.config.filePattern) throw new Error('File pattern is required');
      if (this.config.pollingIntervalMs < 100) {
        throw new Error('Polling interval must be at least 100ms');
      }
      if (this.config.afterProcessing === SFTP_POST_ACTION.MOVE && !this.config.moveToDirectory) {
        throw new Error('Move-to directory is required when afterProcessing is MOVE');
      }
      // Reading a file in the wrong encoding corrupts every non-ASCII character,
      // so an encoding this runtime cannot decode must stop the deploy.
      if (this.config.charset !== undefined && !isKnownEncoding(this.config.charset)) {
        throw new Error(unknownEncodingMessage(this.config.charset));
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.dispatcher) {
        throw new Error('Dispatcher not set — call setDispatcher before start');
      }
      const session: Session = { client: null, opening: true, connecting: null, live: true, file: Promise.resolve(), taken: false, ledgerRead: false };
      this.session = session;
      this.halted = new AbortController();
      this.backoff.worked();
      void this.attempt(session, async () => { await this.connect(session); }).finally(() => { session.opening = false; });
      this.pollTimer = setInterval(() => {
        if (this.polling === null && !session.opening && this.backoff.due()) void this.pollCycle(session, () => this.takeFiles(session));
      }, this.config.pollingIntervalMs);
    });
  }

  /** Waits for a file that was read, so it is deleted, moved or quarantined before its connection goes. */
  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      const { signal } = this.halted;
      const session = this.endSession();
      // Not only this session's: after a pause the session is gone, and its file may be in flight.
      if (this.polling?.taken === true) await settleUnlessAborted(this.polling.file, signal);
      if (session === null) return;
      session.connecting?.destroy();
      if (signal.aborted) destroyIdle(session);
      else await this.disconnect(session);
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      const session = this.endSession();
      this.halted.abort();
      if (session !== null) destroyIdle(session);
    });
  }

  private endSession(): Session | null {
    const { session } = this;
    this.clearPollTimer();
    if (session !== null) session.live = false;
    this.session = null;
    return session;
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.dispatcher = null;
    });
  }

  private async pollCycle(session: Session, work: () => Promise<void>): Promise<void> {
    if (this.polling !== null || !this.dispatcher) return;
    this.polling = session;
    try {
      await this.attempt(session, work);
    } finally {
      this.polling = null;
    }
  }

  private async attempt(session: Session, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      // A dropped SFTP connection or vanished directory otherwise leaves the
      // channel STARTED yet silently idle. Surface it and drop the client so
      // the next cycle reconnects.
      if (session.live) {
        this.logger.error(
          { ...errorInfo(err), remoteDirectory: this.config.remoteDirectory },
          'SFTP poll cycle failed; will reconnect',
        );
        this.backoff.failed();
        this.health(stderr(err));
      }
      await this.disconnect(session);
    } finally {
      if (!session.live) await this.disconnect(session);
    }
  }

  private async takeFiles(session: Session): Promise<void> {
    const { client, entries } = await this.list(session);
    if (session.live) {
      this.backoff.worked();
      this.health(null);
    }
    let failed = false;
    for (const entry of entries) {
      if (!session.live) break;
      // One file that cannot be downloaded (permissions, a file removed
      // mid-poll) must not stop the files after it, this cycle or any later one.
      session.file = this.processFile(session, client, entry).catch((err: unknown) => {
        failed = true;
        // A stop or halt closes the connection under a file that is only being read.
        if (!session.live && !session.taken) return;
        this.logger.error({ ...errorInfo(err), file: entry.name }, 'SFTP file could not be processed; continuing with the next file');
      });
      await session.file;
      session.taken = false;
    }
    // The failure may have been the connection: start the next cycle on a fresh one.
    if (failed) await this.disconnect(session);
  }

  private async connect(session: Session): Promise<SftpClient> {
    const client = this.createClient(this.config);
    session.connecting = client;
    try {
      session.client = await connectFresh(client, SFTP_OP_TIMEOUT_MS, 'SFTP connect', () => client.end());
    } finally {
      session.connecting = null;
    }
    return session.client;
  }

  /** A server may close a connection that is kept from poll to poll, so one that fails is replaced at once. */
  private async list(session: Session): Promise<{ readonly client: SftpClient; readonly entries: readonly SftpFileInfo[] }> {
    const kept = session.client;
    if (kept !== null) {
      const listed = await tryCatch(() => this.listOn(session, kept));
      if (listed.ok) return { client: kept, entries: listed.value };
      if (!session.live) throw listed.error;
      this.logger.warn({ ...errorInfo(listed.error), remoteDirectory: this.config.remoteDirectory }, 'SFTP folder could not be read on the connection kept from the last poll; trying a new one');
      await this.disconnect(session);
      if (!session.live) throw listed.error;
    }
    const client = await this.connect(session);
    if (!session.live) throw new Error('The source was stopped while it connected');
    return { client, entries: await this.listOn(session, client) };
  }

  /** The ledger is read until it is found or the folder shows a file: storage that the server has not mounted yet looks empty, and would hide both. */
  private async listOn(session: Session, client: SftpClient): Promise<readonly SftpFileInfo[]> {
    const listing = await withTimeout(client.list(this.config.remoteDirectory), SFTP_OP_TIMEOUT_MS, 'SFTP list');
    const entries = this.matching(listing);
    if (!session.ledgerRead) {
      const inFolder = (name: string): string => joinRemote(this.config.remoteDirectory, name);
      // ssh2-sftp-client says "no such file" for a server's plain "failure" too, so the listing is asked as well.
      const listed = new Set(listing.map((entry) => inFolder(entry.name)));
      // The pre-rename ledgers too, so files quarantined before the rename are still skipped.
      const found = await this.quarantine.load(QUARANTINE_LEDGER_NAMES.map(inFolder), listed);
      session.ledgerRead = found || entries.length > 0;
    }
    return entries;
  }

  private matching(entries: readonly SftpFileInfo[]): readonly SftpFileInfo[] {
    const results: SftpFileInfo[] = [];
    for (const entry of entries) {
      if (!entry.isFile) continue;
      if (isQuarantineLedgerName(entry.name)) continue;
      if (!selectsFileName(entry.name, this.config.filePattern, this.config.ignoreDot)) continue;
      if (isTooNew(entry, this.config.minFileAgeMs)) continue; // still being written
      results.push(entry);
    }
    results.sort((a, b) => a.name.localeCompare(b.name));
    return results;
  }

  private async processFile(session: Session, client: SftpClient, entry: SftpFileInfo): Promise<void> {
    const { dispatcher } = this;
    if (!dispatcher) return;
    const remotePath = joinRemote(this.config.remoteDirectory, entry.name);
    await dispatchQuarantined({
      ledger: this.quarantine,
      logger: this.logger,
      name: entry.name,
      listed: entry,
      file: entry.name,
      minAgeMs: this.config.minFileAgeMs,
      version: () => withTimeout(client.stat(remotePath), SFTP_OP_TIMEOUT_MS, 'SFTP stat'),
      read: async (version) => {
        const message = await this.downloadMessage(client, entry.name, version);
        session.taken = session.live;
        return message;
      },
      dispatcher,
      stopped: () => !session.taken,
      live: () => session.live,
      postProcess: this.config.afterProcessing === SFTP_POST_ACTION.NONE ? null : () => this.postProcess(client, entry.name),
    });
  }

  private async downloadMessage(client: SftpClient, name: string, version: FileVersion): Promise<RawMessage> {
    const remotePath = joinRemote(this.config.remoteDirectory, name);
    const buffer = await withTimeout(client.get(remotePath), SFTP_OP_TIMEOUT_MS, 'SFTP get');
    const decoded = decodePayload(buffer, normalizeEncoding(this.config.charset));
    warnOfCharset(this.logger, decoded, { file: remotePath });
    return {
      content: decoded.text,
      sourceMap: {
        ...charsetFlag(decoded),
        originalFilename: name,
        remoteDirectory: this.config.remoteDirectory,
        fileSize: version.size,
        lastModified: version.modifyTime,
      },
    };
  }

  private async postProcess(client: SftpClient, name: string): Promise<void> {
    const remotePath = joinRemote(this.config.remoteDirectory, name);
    switch (this.config.afterProcessing) {
      case SFTP_POST_ACTION.DELETE:
        await withTimeout(client.delete(remotePath), SFTP_OP_TIMEOUT_MS, 'SFTP delete');
        break;
      case SFTP_POST_ACTION.MOVE:
        await this.move(client, remotePath, joinRemote(this.config.moveToDirectory, name));
        break;
      case SFTP_POST_ACTION.NONE:
        break;
    }
  }

  /** Some servers replace on a rename, so the name is checked first. */
  private async move(client: SftpClient, from: string, to: string): Promise<void> {
    await withTimeout(client.mkdir(this.config.moveToDirectory), SFTP_OP_TIMEOUT_MS, 'SFTP mkdir');
    const kind = await withTimeout(client.pathKind(to), SFTP_OP_TIMEOUT_MS, 'SFTP pathKind');
    if (kind !== 'missing') throw new Error(`"${to}" already exists, so "${from}" was not moved there`);
    await withTimeout(client.rename(from, to), SFTP_OP_TIMEOUT_MS, 'SFTP rename');
  }

  private remoteLedgerStorage(): LedgerStorage {
    // Only a cycle uses it, on its own session: a later start's may not be connected yet.
    const connected = (): SftpClient => {
      const client = this.polling?.client;
      if (!client) throw new Error('not connected');
      return client;
    };
    return {
      read: async (ledgerPath: string): Promise<string | null> => {
        const client = connected();
        if (await withTimeout(client.stat(ledgerPath), SFTP_OP_TIMEOUT_MS, 'SFTP stat ledger') === null) return null;
        const buf = await withTimeout(client.get(ledgerPath), SFTP_OP_TIMEOUT_MS, 'SFTP get ledger');
        return buf.toString('utf8');
      },
      write: (ledgerPath, text) => withTimeout(connected().put(Buffer.from(text, 'utf8'), ledgerPath), SFTP_OP_TIMEOUT_MS, 'SFTP put ledger'),
      writeNew: async (filePath: string, text: string): Promise<boolean> => {
        let opened = false;
        try {
          await withTimeout(connected().put(Buffer.from(text, 'utf8'), filePath, () => { opened = true; }), SFTP_OP_TIMEOUT_MS, 'SFTP put ledger');
          return true;
        } catch (err) {
          if (!opened) return false;
          throw err;
        }
      },
      replace: (from, to) => withTimeout(connected().replace(from, to), SFTP_OP_TIMEOUT_MS, 'SFTP rename ledger'),
      remove: (filePath) => withTimeout(connected().delete(filePath), SFTP_OP_TIMEOUT_MS, 'SFTP delete ledger'),
    };
  }

  private async disconnect(session: Session): Promise<void> {
    const { client } = session;
    if (!client) return;
    session.client = null;
    await client.end();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
