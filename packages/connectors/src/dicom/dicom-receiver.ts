// ===========================================
// DICOM Receiver (Source Connector)
// ===========================================
// A dcmjs-dimse DICOM SCP that receives C-STORE associations and dispatches each
// received instance as a message into the pipeline.
// Content = file path; metadata goes into sourceMap.
// storageDir and moveToDirectory are limited to FILE_CONNECTOR_ROOTS, as the
// File connector's directories are (D-315, #313).

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createThrottle, settleWithin, tryCatch, type Result } from '@galvanigraph/core-util';
import type { SourceConnectorRuntime, SourceHealthHandler, MessageDispatcher, RawMessage, DispatchResult, InputLookup } from '../base.js';
import { dispatchFailure, INPUT_STATE } from '../base.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { isMissing, resolveWithinRoots, type FileRoots } from '../file/file-roots.js';
import { folderWithinRoots } from '../file/file-write.js';
import { moveWithoutReplacing } from '../file/file-move.js';
import { retryWhileInUse } from '../file-in-use.js';
import { createDimseReceiver, DIMSE_SOURCE } from './dcmjs-dimse-adapter.js';
import { ASSOCIATION_PREFIX, correlationIdOf, isKept } from './image-name.js';
import { fileHash, resolveImage, withoutPath } from './image-path.js';
import { PendingAssociations, pendingDirectory, type PendingAssociation } from './pending-associations.js';

const DICOM_POST_ACTION = {
  DELETE: 'DELETE',
  MOVE: 'MOVE',
  NONE: 'NONE',
} as const;
type DicomPostAction = typeof DICOM_POST_ACTION[keyof typeof DICOM_POST_ACTION];

const DICOM_DISPATCH_MODE = {
  PER_FILE: 'PER_FILE',
  PER_ASSOCIATION: 'PER_ASSOCIATION',
} as const;
type DicomDispatchMode = typeof DICOM_DISPATCH_MODE[keyof typeof DICOM_DISPATCH_MODE];

export interface DicomReceiverConfig {
  readonly port: number;
  readonly storageDir: string;
  readonly aeTitle: string;
  readonly connectionTimeoutMs: number;
  /** A larger dataset is refused, and nothing of it kept. */
  readonly maxInstanceBytes: number;
  readonly dispatchMode: DicomDispatchMode;
  readonly postAction: DicomPostAction;
  readonly moveToDirectory: string;
  /** The directories storageDir and moveToDirectory must be in (FILE_CONNECTOR_ROOTS). */
  readonly roots: FileRoots;
  readonly channelId: string;
}

export interface DcmtkFileData {
  readonly filePath: string;
  readonly associationId: string;
  readonly associationDir: string;
  readonly callingAE: string;
  readonly calledAE: string;
  readonly source: string;
  readonly instance: {
    readonly dataset: Readonly<Record<string, unknown>>;
  };
}

export interface DcmtkAssociationData {
  readonly associationId: string;
  readonly associationDir: string;
  readonly callingAE: string;
  readonly calledAE: string;
  readonly source: string;
  readonly files: readonly string[];
  readonly durationMs: number;
  /** False when the sender aborted or hung up instead: there may be images it never sent. */
  readonly released: boolean;
}

export interface DcmtkErrorData {
  readonly error: Error;
  readonly associationId?: string;
  /** The file of the image that was refused. */
  readonly filePath?: string | undefined;
}

export interface DcmtkReceiver {
  /** The sender's answer waits for the listener: stored when it resolves, failed when it rejects. The file is the listener's. */
  onFileReceived(listener: (data: DcmtkFileData) => Promise<void>): void;
  onAssociationComplete(listener: (data: DcmtkAssociationData) => void): void;
  onEvent(event: 'error', listener: (data: DcmtkErrorData) => void): void;
  start(): Promise<Result<void>>;
  /** Answers what it took first, for a bounded time. */
  stop(): Promise<void>;
  /** Cuts off what is open. */
  halt(): Promise<void>;
}

export type ReceiverFactory = (options: {
  readonly port: number;
  readonly storageDir: string;
  readonly aeTitle: string;
  readonly connectionTimeoutMs: number;
  readonly maxInstanceBytes: number;
  readonly dispatchMode: DicomDispatchMode;
  /** Nothing deletes or moves the images, not even once the channel has a post-action. */
  readonly keepsImages: boolean;
  readonly channelId: string;
  /** Checked before each file is written, as well as at deploy. */
  readonly roots: FileRoots;
}) => Result<DcmtkReceiver>;

/**
 * The post-actions under way, by file. Process-wide because a redeployed channel's listener starts
 * while the old one may still be deleting.
 */
const acting = new Map<string, { readonly channelId: string; readonly work: Promise<string | null> }>();

/** How often a listener looks for associations whose message still has to be made, and for images that are done with. */
const SWEEP_MS = 30_000;

/** Runs that end within this time are looked up together. */
const SETTLE_ENDED_MS = 1_000;

const IDS_PER_LOOKUP = 500;

/** The rest is found at the next start, so a stop does not wait for a store that hangs. */
const STOP_LOOKUP_MS = 10_000;

/** Longer than an image takes to arrive and be stored: one without a message for this long will not get one. */
const NO_MESSAGE_AFTER_MS = 3_600_000;

// ----- Receiver -----

export { DICOM_POST_ACTION, DICOM_DISPATCH_MODE };
export type { DicomPostAction, DicomDispatchMode };

export class DicomReceiver implements SourceConnectorRuntime {
  private readonly config: DicomReceiverConfig;
  private readonly createReceiver: ReceiverFactory;
  private readonly logger: ConnectorLogger = createConnectorLogger('DICOM');
  private dispatcher: MessageDispatcher | null = null;
  private health: SourceHealthHandler = () => undefined;
  private receiver: DcmtkReceiver | null = null;
  private readonly pending: PendingAssociations;
  private stopping = false;
  /** A lookup that a halt or a stop did not wait for may answer after the channel got another post-action. */
  private over = false;
  private sweeping = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private lookup: InputLookup = () => Promise.resolve(tryCatch((): never => { throw new Error('Nothing tells which images are done with'); }));
  /** The files of runs that ended, until they are looked up. */
  private readonly ended = new Set<string>();
  private readonly endedSoon = createThrottle(() => { void this.settleEnded(); }, SETTLE_ENDED_MS);
  private settling: Promise<void> = Promise.resolve();
  /**
   * Images that came to this listener, or lay there when it started. One that turns up later was put back by
   * someone, who has not reprocessed its message yet.
   */
  private readonly known = new Set<string>();
  private listed = false;
  /** Files whose post-action failed, so that each is logged once and not at every pass. */
  private readonly failing = new Set<string>();
  /** Images whose message is gone, so that each is looked up and counted once. */
  private readonly withoutMessage = new Set<string>();

  constructor(config: DicomReceiverConfig, createReceiver?: ReceiverFactory, private readonly sweepMs = SWEEP_MS) {
    this.config = config;
    this.createReceiver = createReceiver ?? createDimseReceiver;
    this.pending = new PendingAssociations({ ...config, logger: this.logger });
  }

  setDispatcher(dispatcher: MessageDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setHealthHandler(handler: SourceHealthHandler): void {
    this.health = handler;
  }

  setInputLookup(lookup: InputLookup): void {
    this.lookup = lookup;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (this.config.port < 1 || this.config.port > 65535) {
        throw new Error('Port must be between 1 and 65535');
      }
      if (!this.config.storageDir) {
        throw new Error('Storage directory is required');
      }
      if (this.config.aeTitle.length > 16) {
        throw new Error('AE Title must be 16 characters or fewer');
      }
      if (this.config.postAction === DICOM_POST_ACTION.MOVE && !this.config.moveToDirectory) {
        throw new Error('Move-to directory is required when postAction is MOVE');
      }
      await resolveWithinRoots(this.config.storageDir, this.config.roots);
      if (this.config.postAction === DICOM_POST_ACTION.MOVE) {
        await resolveWithinRoots(this.config.moveToDirectory, this.config.roots);
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.dispatcher) {
        throw new Error('Dispatcher not set — call setDispatcher before start');
      }

      const result = this.createReceiver({
        port: this.config.port,
        storageDir: this.config.storageDir,
        aeTitle: this.config.aeTitle,
        connectionTimeoutMs: this.config.connectionTimeoutMs,
        maxInstanceBytes: this.config.maxInstanceBytes,
        dispatchMode: this.config.dispatchMode,
        keepsImages: await this.imagesStay(),
        channelId: this.config.channelId,
        roots: this.config.roots,
      });
      if (!result.ok) {
        throw result.error;
      }

      this.receiver = result.value;

      // Subscribe to the receiver's error event. Without a listener a dcmtk
      // emitter error would surface as an uncaughtException and kill the engine.
      this.receiver.onEvent('error', ({ error, associationId, filePath }) => {
        this.logger.error({ ...this.failed(error), associationId, ...(filePath === undefined ? {} : { file: fileHash(filePath) }) }, 'DICOM receiver error');
      });

      this.stopping = false;
      this.over = false;
      this.listed = false;
      for (const files of [this.known, this.failing, this.withoutMessage]) files.clear();
      this.receiver.onFileReceived((data) => this.takeFile(data));
      if (this.config.dispatchMode === DICOM_DISPATCH_MODE.PER_ASSOCIATION) {
        this.receiver.onAssociationComplete((data) => {
          this.handleAssociationComplete(data).catch((err: unknown) => {
            this.logger.error({ ...this.failed(err), associationId: data.associationId }, 'DICOM association could not be finished');
          });
        });
      }

      const startResult = await this.receiver.start();
      if (!startResult.ok) {
        throw startResult.error;
      }
      // In either mode: lists may be left from before the mode was changed.
      void this.sweep();
      this.sweepTimer = setInterval(() => { void this.sweep(); }, this.sweepMs);
      this.sweepTimer.unref();
    });
  }

  private withoutImage(err: unknown): Error {
    const { moveToDirectory, roots } = this.config;
    // The storage directory is above the pending one.
    return withoutPath(err, [pendingDirectory(this.config), moveToDirectory, ...roots.allowed, ...roots.denied]);
  }

  /** What a log line says of a failure. */
  private failed(err: unknown): Readonly<Record<string, unknown>> {
    return { ...errorInfo(this.withoutImage(err)), directory: this.config.storageDir };
  }

  private endSweeps(): void {
    this.stopping = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.endSweeps();
      if (this.receiver) {
        await this.receiver.stop();
      }
      // The process may end after the stop, and the channel may not start again.
      this.endedSoon.cancel();
      await settleWithin(this.settleEnded(), STOP_LOOKUP_MS);
      this.over = true;
      await Promise.all([...acting.values()].filter(({ channelId }) => channelId === this.config.channelId).map(({ work }) => work));
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.endSweeps();
      this.endedSoon.cancel();
      this.over = true;
      if (this.receiver) {
        await this.receiver.halt();
      }
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.endSweeps();
      this.receiver = null;
      this.dispatcher = null;
    });
  }

  /**
   * Take a file the SCP has written. The sender is told "stored" once this resolves, so in PER_FILE
   * it resolves when the message is in the store, and in PER_ASSOCIATION when the file is on the
   * list its message is made from. When it rejects, the sender is told the store failed and keeps
   * the image.
   */
  private async takeFile(data: DcmtkFileData): Promise<void> {
    if (this.config.dispatchMode === DICOM_DISPATCH_MODE.PER_ASSOCIATION) {
      const list = await this.orDiscard(data.filePath, () => this.pending.prepare(data.associationId));
      await this.pending.append(list, data, data.filePath);
      this.known.add(data.filePath);
      return;
    }
    const raw: RawMessage = {
      content: data.filePath,
      sourceMap: {
        ...data.instance.dataset,
        callingAE: data.callingAE,
        calledAE: data.calledAE,
        associationId: data.associationId,
        source: data.source,
        ...this.correlationOf([data.filePath]),
      },
    };
    const dispatched = await this.orDiscard(data.filePath, async () => {
      const { stored, done } = this.dispatch(raw);
      await stored;
      return { done };
    });
    this.known.add(data.filePath);
    // Not awaited: the destinations can take longer than a sender waits for its answer.
    const context = { associationId: data.associationId, callingAE: data.callingAE, file: fileHash(data.filePath) };
    void dispatched.done.then((result) => { this.finish(result, [data.filePath], context); });
  }

  /** Nothing has the file if the step fails, and its sender has the image: copies of it would fill the disk during an outage. */
  private async orDiscard<T>(filePath: string, step: () => Promise<T>): Promise<T> {
    try {
      if (this.stopping) throw new Error('The DICOM Listener is stopping');
      return await step();
    } catch (err) {
      await retryWhileInUse(() => fs.rm(filePath, { force: true }));
      throw err;
    }
  }

  private async handleAssociationComplete(data: DcmtkAssociationData): Promise<void> {
    if (data.files.length === 0) {
      // A C-ECHO, or images that were all refused.
      await this.pending.remove(data.associationId);
      return;
    }
    const context = { associationId: data.associationId, callingAE: data.callingAE, fileCount: data.files.length };
    if (!data.released) {
      this.logger.warn(context, 'DICOM association ended without a release; its message has the files stored until then');
    }
    if (this.stopping) {
      // The destinations are being stopped too. The next start makes the message.
      this.pending.release(data.associationId);
      return;
    }
    await this.dispatchAssociation(data, { source: data.source, durationMs: data.durationMs });
  }

  /** False when the pipeline could not store the message, so its files wait for the next sweep. */
  private async dispatchAssociation(association: PendingAssociation, extra: Readonly<Record<string, unknown>>): Promise<boolean> {
    const { associationId, callingAE, calledAE, files } = association;
    const { stored, done } = this.dispatch({
      content: JSON.stringify(files),
      sourceMap: { callingAE, calledAE, associationId, associationDir: this.config.storageDir, fileCount: files.length, ...extra, ...this.correlationOf(files) },
    });
    const taken = await tryCatch(async () => {
      if (await stored) return;
      // Until it has run, only the list can make such a message again.
      const result = await done;
      if (!result.ok) throw result.error;
    });
    if (!taken.ok) {
      this.logger.error(
        { ...this.failed(taken.error), associationId, fileCount: files.length },
        'DICOM association could not be stored as a message; it is tried again',
      );
      this.pending.release(associationId);
      return false;
    }
    // Before the post-action, so it takes no file that a list names.
    const removed = await this.pending.remove(associationId);
    const result = await done;
    if (removed) this.finish(result, files, { associationId, fileCount: files.length });
    return true;
  }

  private correlationOf([file]: readonly string[]): { readonly correlationId?: string } {
    const correlationId = file === undefined ? null : correlationIdOf(file, this.config.channelId);
    return correlationId === null ? {} : { correlationId };
  }

  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      if (await this.recoverPending()) await this.settleDirectory();
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Make the messages of associations whose message was not stored: a crash, a stop, or a store that
   * was down. False when the store is still down, or the listener stops.
   */
  private async recoverPending(): Promise<boolean> {
    try {
      const ids = await this.pending.ids();
      this.reportHealth(null);
      for (const id of ids) {
        // The store is down: the rest would fail too.
        if (this.stopping || !(await this.recover(id))) return false;
      }
      return !this.stopping;
    } catch (err) {
      this.logger.error(this.failed(err), 'DICOM associations waiting for their message could not be listed; tried again');
      this.reportHealth(new Error(`Associations waiting for their message could not be listed (${this.withoutImage(err).message})`));
      return false;
    }
  }

  private reportHealth(failure: Error | null): void {
    if (!this.stopping) this.health(failure);
  }

  /** False when the pipeline could not store the message. A list that cannot be read is left and does not hold up the others. */
  private async recover(associationId: string): Promise<boolean> {
    let association: PendingAssociation | null;
    try {
      association = await this.pending.open(associationId);
    } catch (err) {
      this.logger.error({ ...this.failed(err), associationId }, 'A DICOM association waiting for its message could not be read; tried again');
      this.reportHealth(new Error(`An association waiting for its message could not be read (${this.withoutImage(err).message})`));
      return true;
    }
    if (association === null) return true;
    // Checked after the wait: what a stop left to the next start must not be taken here.
    if (this.stopping) this.pending.release(associationId);
    else if (association.files.length === 0) await this.pending.remove(associationId);
    else return this.dispatchAssociation(association, { source: DIMSE_SOURCE });
    return true;
  }

  /**
   * `stored` resolves once the message is in the store, with whether a restart can run it again, and
   * rejects when it was not stored. `done` is the pipeline's result.
   */
  private dispatch(raw: RawMessage): { readonly stored: Promise<boolean>; readonly done: Promise<Result<DispatchResult>> } {
    let onStored: NonNullable<RawMessage['onStored']> = () => undefined;
    const inStore = new Promise<boolean>((resolve) => { onStored = ({ recoverable }): void => { resolve(recoverable); }; });
    const done = tryCatch(async () => {
      if (!this.dispatcher) throw new Error('The channel is not deployed');
      const result = await this.dispatcher({ ...raw, onStored });
      if (!result.ok) throw result.error;
      return result.value;
    });
    const ended = done.then((result) => {
      if (!result.ok) throw result.error;
      return true;
    });
    const stored = Promise.race([inStore, ended]);
    return { stored, done };
  }

  /** The message is in the store, so from here its files wait for it. */
  private finish(result: Result<DispatchResult>, files: readonly string[], of: Readonly<Record<string, unknown>>): void {
    const context = result.ok ? { ...of, messageId: result.value.messageId } : of;
    const failure = dispatchFailure(result);
    if (failure !== null) {
      this.logger.error({ ...this.failed(failure), ...context }, 'DICOM message failed; its files are kept for reprocessing or manual recovery');
      return;
    }
    if (!result.ok || result.value.queued === true) return;
    if (result.value.destinationFailed === true) {
      this.logger.error(
        { ...context, directory: this.config.storageDir },
        'DICOM message had a destination fail; file retained for reprocessing or manual recovery',
      );
      return;
    }
    for (const file of files) this.ended.add(file);
    // A stop looks them up itself, and after a halt the next start does.
    if (!this.stopping) this.endedSoon.call();
  }

  /** One after the other, so that a stop waits for the one under way too. What fails here is found again in the directory. */
  private settleEnded(): Promise<void> {
    this.settling = this.settling.then(async () => {
      const files = [...this.ended];
      this.ended.clear();
      if (files.length === 0 || this.config.postAction === DICOM_POST_ACTION.NONE) return;
      try {
        const { done } = await this.lookUp(this.byMessage(files));
        if (!this.over) await this.applyPostActions(done);
      } catch (err) {
        this.logger.error(this.failed(err), 'Whether DICOM images are done with could not be read; they are kept, and it is tried again');
      }
    });
    return this.settling;
  }

  /**
   * Apply the post-action to each image in the storage directory that no message can still need,
   * whichever channel, queue, reprocess or resend the last delivery came from (#753).
   */
  private async settleDirectory(): Promise<void> {
    try {
      const images = await this.waitingImages();
      const failures: string[] = [];
      const gone: string[] = [];
      for (let from = 0; from < images.length; from += IDS_PER_LOOKUP) {
        const found = await this.lookUp(new Map(images.slice(from, from + IDS_PER_LOOKUP)));
        if (this.stopping) return;
        for (const file of found.needed) this.known.add(file);
        failures.push(...await this.applyPostActions(found.done.filter((file) => this.known.has(file))));
        gone.push(...await this.untouched(found.withoutMessage));
      }
      this.reportWithoutMessage(gone);
      // An alert, not only a log line: images pile up.
      if (failures.length > 0) {
        this.reportHealth(new Error(`DICOM post-action failed for ${String(failures.length)} file(s), left in place: ${failures.slice(0, 5).join('; ')}`));
      }
    } catch (err) {
      this.logger.error(this.failed(err), 'Whether DICOM images are done with could not be read; they are kept, and it is tried again');
      this.reportHealth(new Error(`Whether DICOM images are done with could not be read, so they pile up (${this.withoutImage(err).message})`));
    }
  }

  /** Also with a move into the directory where they are. One that cannot be resolved fails each image, which raises the alert. */
  private async imagesStay(): Promise<boolean> {
    const { postAction, storageDir, moveToDirectory, roots } = this.config;
    if (postAction !== DICOM_POST_ACTION.MOVE) return postAction === DICOM_POST_ACTION.NONE;
    const [from, to] = await Promise.all([storageDir, moveToDirectory].map((dir) => resolveWithinRoots(dir, roots).catch(() => null)));
    return from !== null && from === to;
  }

  /** The images of this channel in the storage directory, by the correlation id of their message. */
  private async waitingImages(): Promise<(readonly [string, readonly string[]])[]> {
    if (await this.imagesStay()) return [];
    const dir = await resolveWithinRoots(this.config.storageDir, this.config.roots);
    // The first image makes the directory.
    const names = await fs.readdir(dir).catch((err: unknown) => {
      if (isMissing(err)) return [];
      throw err;
    });
    const files = names.map((name) => path.join(dir, name));
    this.keepTrackOf(files);
    // A list names images whose message still has to be made, though a server stop can leave one behind that has it.
    const pending = new Set(await this.pending.ids());
    const byMessage = this.byMessage(files.filter((file) => !this.withoutMessage.has(file)));
    return [...byMessage].filter(([correlationId]) => !pending.has(`${ASSOCIATION_PREFIX}${correlationId}`));
  }

  private keepTrackOf(present: readonly string[]): void {
    const there = new Set(present);
    for (const files of [this.failing, this.withoutMessage]) {
      for (const file of files) if (!there.has(file)) files.delete(file);
    }
    if (!this.listed) for (const file of present) this.known.add(file);
    this.listed = true;
  }

  /** Leaves out every file that this channel did not store, or stored to stay. */
  private byMessage(files: readonly string[]): Map<string, readonly string[]> {
    const byMessage = new Map<string, string[]>();
    for (const file of files) {
      const correlationId = correlationIdOf(file, this.config.channelId);
      if (correlationId === null || isKept(file)) continue;
      const others = byMessage.get(correlationId);
      if (others === undefined) byMessage.set(correlationId, [file]);
      else others.push(file);
    }
    return byMessage;
  }

  private async lookUp(images: ReadonlyMap<string, readonly string[]>): Promise<{ readonly done: readonly string[]; readonly needed: readonly string[]; readonly withoutMessage: readonly string[] }> {
    if (images.size === 0) return { done: [], needed: [], withoutMessage: [] };
    const states = await this.lookup([...images.keys()]);
    if (!states.ok) throw states.error;
    const those = (state: string | undefined): string[] => [...images].flatMap(([id, files]) => (states.value.get(id) === state ? files : []));
    return { done: those(INPUT_STATE.DONE), needed: those(INPUT_STATE.NEEDED), withoutMessage: those(undefined) };
  }

  /** Those of the files that are not being received or stored now. */
  private async untouched(files: readonly string[]): Promise<string[]> {
    const before = Date.now() - NO_MESSAGE_AFTER_MS;
    const old = await Promise.all(files.map((file) => fs.stat(file).then((stat) => stat.mtimeMs < before, () => false)));
    return files.filter((_file, i) => old[i]);
  }

  private reportWithoutMessage(files: readonly string[]): void {
    if (files.length === 0) return;
    for (const file of files) this.withoutMessage.add(file);
    this.logger.warn(
      { channelId: this.config.channelId, directory: this.config.storageDir, images: files.length, total: this.withoutMessage.size },
      'DICOM images have no message in the channel any more, or never had one: it was deleted or pruned, or a server stop came before it. They stay until someone removes them',
    );
  }

  /** The failures. */
  private async applyPostActions(files: readonly string[]): Promise<string[]> {
    const results = await Promise.all(files.map((file) => this.actOnce(file)));
    return results.filter((failure) => failure !== null);
  }

  /**
   * The end of a run and a pass over the directory can both find an image done with. The second gets
   * the result of the first, since Windows gives no sound answer about a file that is being deleted (#742).
   */
  private actOnce(filePath: string): Promise<string | null> {
    const underWay = acting.get(filePath);
    if (underWay !== undefined) return underWay.work;
    const work = this.applyPostAction(filePath).finally(() => { acting.delete(filePath); });
    acting.set(filePath, { channelId: this.config.channelId, work });
    return work;
  }

  /**
   * Delete or move one stored file. A file already gone is fine: an earlier
   * post-action did it. Anything else leaves the file where it is, is logged,
   * and is returned.
   */
  private async applyPostAction(filePath: string): Promise<string | null> {
    const { postAction, moveToDirectory } = this.config;
    try {
      await this.deleteOrMove(await this.storedFile(filePath));
      this.failing.delete(filePath);
      this.known.delete(filePath);
      return null;
    } catch (err) {
      if (isMissing(err)) {
        this.known.delete(filePath);
        return null;
      }
      const file = fileHash(filePath);
      if (!this.failing.has(filePath)) {
        this.logger.error(
          { ...this.failed(err), ...this.correlationOf([filePath]), file, postAction, moveToDirectory },
          'DICOM post-action failed; file left in place, and tried again',
        );
      }
      this.failing.add(filePath);
      return `${file} (${this.withoutImage(err).message})`;
    }
  }

  private async deleteOrMove(file: string): Promise<void> {
    if (this.config.postAction === DICOM_POST_ACTION.DELETE) {
      await retryWhileInUse(() => fs.unlink(file));
      return;
    }
    const target = await folderWithinRoots(this.config.moveToDirectory, this.config.roots);
    if (target === path.dirname(file)) return;
    await retryWhileInUse(() => moveWithoutReplacing(file, path.join(target, path.basename(file))));
  }

  /** The real path of a file this listener stored. Throws for one that is not directly in the storage directory, as a link is not. */
  private async storedFile(filePath: string): Promise<string> {
    const dir = await resolveWithinRoots(this.config.storageDir, this.config.roots);
    const file = await resolveImage(filePath, this.config.roots);
    if (path.dirname(file) !== dir) {
      throw new Error(`DICOM file ${fileHash(filePath)} is not a file in the DICOM storage directory`);
    }
    return file;
  }
}

