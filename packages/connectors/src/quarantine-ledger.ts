import { tryCatch } from '@galvanigraph/core-util';
import type { MessageDispatcher, RawMessage } from './base.js';
import { dispatchFailure } from './base.js';
import { retryWhileInUse } from './file-in-use.js';
import { errorInfo, type ConnectorLogger } from './logger.js';
import { tempFileName } from './temp-file.js';

export const QUARANTINE_LEDGER_NAME = '.galvanigraph-quarantine.json';

/**
 * Earlier names' ledgers (D-309, D-205): read and merged before the first files are taken, never written, so a
 * file quarantined before a rename stays quarantined.
 */
export const LEGACY_QUARANTINE_LEDGER_NAMES: readonly string[] = [
  '.galvaniflow-quarantine.json',
  '.mirthless-quarantine.json',
];

export const QUARANTINE_LEDGER_NAMES: readonly string[] = [QUARANTINE_LEDGER_NAME, ...LEGACY_QUARANTINE_LEDGER_NAMES];

export function isQuarantineLedgerName(name: string): boolean {
  return QUARANTINE_LEDGER_NAMES.includes(name);
}

export interface LedgerStorage {
  /** `null` only when the storage says that there is no such file; any other failure rejects. */
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  /** The same for a file that is not there yet; false when it was refused before anything was in it. */
  writeNew(path: string, text: string): Promise<boolean>;
  /** Puts `from` in the place of `to` in one step; false where the storage has no such step. */
  replace(from: string, to: string): Promise<boolean>;
  remove(path: string): Promise<void>;
}

const HELD = 'No file is taken, because one that was sent already could be sent again';

/** Without a cause: the parser's error quotes the text, which holds file names. */
function parseKeys(text: string, ledgerPath: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(text.trim());
    if (Array.isArray(parsed) && parsed.every((key) => typeof key === 'string')) return parsed;
  } catch {
    // Told below, as for any other text that is not a list of keys.
  }
  throw new Error(
    `${HELD}: the quarantine ledger "${ledgerPath}" is damaged. Restore it, or move the files that were sent already out of the folder and then delete the ledger`,
  );
}

export class QuarantineLedger {
  private readonly quarantined = new Set<string>();
  /** Quarantined keys already reported in this run, so each is logged once, not every poll. */
  private readonly reported = new Set<string>();
  /** False once the storage had no such step, or a temporary file could not be removed: a folder that allows no delete would fill up with them. */
  private viaTempFile = true;

  /** `ledgerPath` is the one ledger {@link add} writes. */
  constructor(
    private readonly storage: LedgerStorage,
    private readonly ledgerPath: string,
    private readonly logger: ConnectorLogger,
  ) {}

  /**
   * Whether there was a ledger. Rejects when that is not known, or what is in one: the source must then take no file (D-500).
   * `listed` is the paths that the folder names, for storage whose "no such file" is not to be trusted.
   */
  async load(paths: readonly string[], listed: ReadonlySet<string> = new Set()): Promise<boolean> {
    let found = false;
    for (const ledgerPath of paths) {
      const text = await tryCatch(async () => {
        const read = await this.storage.read(ledgerPath);
        if (read === null && listed.has(ledgerPath)) throw new Error('the folder lists it, but it cannot be opened');
        return read;
      });
      if (!text.ok) {
        throw new Error(`${HELD}: the quarantine ledger "${ledgerPath}" cannot be read: ${text.error.message}`, { cause: text.error });
      }
      if (text.value === null) continue;
      for (const key of parseKeys(text.value, ledgerPath)) this.quarantined.add(key);
      found = true;
    }
    return found;
  }

  has(key: string): boolean {
    return this.quarantined.has(key);
  }

  reportOnce(key: string): boolean {
    if (this.reported.has(key)) return false;
    this.reported.add(key);
    return true;
  }

  /**
   * A write failure is only logged: the in-memory set still holds this run, but a
   * restart could re-dispatch, so an operator must know.
   */
  async add(key: string): Promise<void> {
    this.quarantined.add(key);
    try {
      await this.save(JSON.stringify([...this.quarantined]));
    } catch (err) {
      this.logger.error(
        { ...errorInfo(err), file: this.ledgerPath },
        'Failed to persist quarantine ledger; quarantine will not survive a restart',
      );
    }
  }

  /** A ledger that is cut short holds the source at its next start, so it is written in place only where it cannot be replaced. */
  private async save(text: string): Promise<void> {
    if (this.viaTempFile && await this.replaceWith(text)) return;
    await this.storage.write(this.ledgerPath, text);
  }

  /** False where the folder does not allow it. Rejects when the write stopped part-way, as on a full disk: in place that would cut the ledger short. */
  private async replaceWith(text: string): Promise<boolean> {
    const tempPath = this.ledgerPath.slice(0, -QUARANTINE_LEDGER_NAME.length) + tempFileName();
    const written = await tryCatch(() => this.storage.writeNew(tempPath, text));
    if (!written.ok) {
      await this.removeTemp(tempPath);
      throw written.error;
    }
    if (!written.value) return false;
    const replaced = await tryCatch(() => this.storage.replace(tempPath, this.ledgerPath));
    if (replaced.ok && replaced.value) return true;
    const removed = await this.removeTemp(tempPath);
    this.viaTempFile = removed && !replaced.ok;
    return false;
  }

  private async removeTemp(tempPath: string): Promise<boolean> {
    const removed = await tryCatch(() => this.storage.remove(tempPath));
    if (!removed.ok) this.logger.warn({ ...errorInfo(removed.error), file: tempPath }, 'Temporary file of the quarantine ledger could not be removed');
    return removed.ok;
  }
}

/** What tells one version of a file from the next. */
export interface FileVersion {
  readonly modifyTime: number;
  readonly size: number;
}

export interface QuarantinedFile {
  readonly ledger: QuarantineLedger;
  readonly logger: ConnectorLogger;
  readonly name: string;
  /** The file as the folder listing had it. */
  readonly listed: FileVersion;
  /** The file as it appears in the `file` field of every log record. */
  readonly file: string;
  /** How old a file must be to be read; `null` when its age is not checked. */
  readonly minAgeMs: number | null;
  /** The file as it is now; `null` when it is gone. */
  readonly version: () => Promise<FileVersion | null>;
  /** `null` skips the file this poll. */
  readonly read: (version: FileVersion) => Promise<RawMessage | null>;
  readonly dispatcher: MessageDispatcher;
  /** True once the source takes no more files: one that was only read stays for the next start. */
  readonly stopped?: () => boolean;
  /** False once a stop or halt is asked for: a message it cut off is no failure. */
  readonly live: () => boolean;
  /** Ends the wait for a file in use: a redeploy after a halt must find it in the ledger, or it is sent twice. */
  readonly halted?: AbortSignal;
  /** `null` leaves the file where it is, to be read again. */
  readonly postProcess: (() => Promise<void>) | null;
}

/** A listing may have been taken long before the file's turn, so its age is checked again when it is read. */
export function isTooNew(version: FileVersion, minAgeMs: number | null): boolean {
  return minAgeMs !== null && Date.now() - version.modifyTime < minAgeMs;
}

/** `Object.is`, because an SFTP server may send no time, which reads as NaN. */
export function sameVersion(a: FileVersion, b: FileVersion): boolean {
  return Object.is(a.modifyTime, b.modifyTime) && a.size === b.size;
}

function quarantineKey(name: string, version: FileVersion): string {
  return `${name}:${String(version.modifyTime)}`;
}

function skipsQuarantined(job: QuarantinedFile, version: FileVersion): boolean {
  const key = quarantineKey(job.name, version);
  if (!job.ledger.has(key)) return false;
  // Reported once per start, not every poll, so the log stays readable.
  if (job.ledger.reportOnce(key)) {
    job.logger.error(
      { file: job.file },
      'File quarantined after an earlier dispatch; skipping to avoid duplicate delivery (reported once per start)',
    );
  }
  return true;
}

interface ReadFile {
  readonly raw: RawMessage;
  readonly version: FileVersion;
  /** What was read is all there is. */
  readonly gone: boolean;
}

/** `null` when the file is not to be dispatched this poll. */
async function readWhole(job: QuarantinedFile): Promise<ReadFile | null> {
  if (skipsQuarantined(job, job.listed)) return null;
  const version = await job.version();
  if (version === null) throw new Error('The file is gone');
  if (!sameVersion(version, job.listed)) {
    if (isTooNew(version, job.minAgeMs)) {
      job.logger.info({ file: job.file }, 'File changed since it was listed and is too new to read; left for a later poll');
      return null;
    }
    if (skipsQuarantined(job, version)) return null;
  }
  const raw = await job.read(version);
  if (raw === null) return null;
  const after = await job.version();
  if (after === null) {
    // A pick-up folder's server takes a file away once it was downloaded.
    job.logger.warn({ file: job.file }, 'File was gone once it was read; processing what was read');
  } else if (!sameVersion(after, version)) {
    job.logger.warn({ file: job.file }, 'File changed while it was read; left for a later poll');
    return null;
  }
  return { raw, version, gone: after === null };
}

async function settle(job: QuarantinedFile, postProcess: () => Promise<void>, version: FileVersion): Promise<void> {
  const { ledger, logger, name, file } = job;
  try {
    await retryWhileInUse(async () => {
      const now = await job.version();
      if (now === null) throw new Error('The file is gone');
      if (!sameVersion(now, version)) {
        logger.warn({ file }, 'File changed while its message was processed; left in place, so a later poll reads it as it is now');
        return;
      }
      await postProcess();
    }, job.halted);
  } catch (err) {
    await ledger.add(quarantineKey(name, version));
    logger.error({ ...errorInfo(err), file }, 'Post-action failed after successful dispatch; quarantining file');
  }
}

/**
 * The file that is deleted or moved is the one that was read: as long as its size and time
 * say so, a file that changed is read again instead. Errors from `version` before the
 * dispatch, `read` and `dispatcher` propagate.
 */
export async function dispatchQuarantined(job: QuarantinedFile): Promise<void> {
  const { ledger, logger, name, file, postProcess } = job;
  const taken = await readWhole(job);
  if (taken === null || (!taken.gone && job.stopped?.() === true)) return;

  const result = await job.dispatcher(taken.raw);
  if (!result.ok) {
    const entry = { ...errorInfo(result.error), file };
    if (taken.gone) logger.error(entry, 'File was gone once it was read, and the pipeline did not take it: its content is lost');
    else if (job.live()) logger.error(entry, 'Pipeline did not take this file; it is left in place and read again at the next poll');
    else logger.warn(entry, 'Pipeline did not take this file while the source was stopping; it is left in place and read again after the next start');
    return;
  }

  const failure = dispatchFailure(result);
  if (failure !== null) {
    // Recorded with an error. Do not delete or move the file (that would report
    // success), and do not read it again (that would process it twice).
    await ledger.add(quarantineKey(name, taken.version));
    logger.error(
      { ...errorInfo(failure), file },
      'Pipeline recorded an error for this file; file kept in place and quarantined so it is not read again',
    );
    return;
  }
  if (postProcess !== null) await settle(job, postProcess, taken.version);
}
