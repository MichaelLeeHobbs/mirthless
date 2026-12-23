import { isUtf8 } from 'node:buffer';
import { settleUnlessAborted, stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import type { SourceConnectorRuntime, SourceHealthHandler, MessageDispatcher, RawMessage, DispatchResult } from '../base.js';
import { dispatchFailure } from '../base.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { withTimeout } from '../timeout.js';
import { connectFresh, closeQuietly } from '../client-lifecycle.js';
import { PollBackoff } from '../retry-wait.js';
import { countAttachments } from './attachments.js';
import {
  createImapClient,
  DISPATCHED_KEYWORD,
  ERROR_KEYWORD,
  ImapRefusal,
  type EmailHead,
  type EmailMessage,
  type ImapClient,
  type ImapConnectionOptions,
  type UnreadEmail,
  type UnreadEmails,
} from './imap-client.js';

const IMAP_OP_TIMEOUT_MS = 30_000;

/** How many UIDs one log line names. */
const REPORTED_UIDS = 20;

const EMAIL_PROTOCOL = {
  IMAP: 'IMAP',
  POP3: 'POP3',
} as const;
type EmailProtocol = typeof EMAIL_PROTOCOL[keyof typeof EMAIL_PROTOCOL];

const EMAIL_POST_ACTION = {
  DELETE: 'DELETE',
  MARK_READ: 'MARK_READ',
  MOVE: 'MOVE',
} as const;
type EmailPostAction = typeof EMAIL_POST_ACTION[keyof typeof EMAIL_POST_ACTION];

export interface EmailReceiverConfig extends ImapConnectionOptions {
  readonly protocol: EmailProtocol;
  readonly folder: string;
  readonly pollingIntervalMs: number;
  readonly postAction: EmailPostAction;
  readonly moveToFolder: string;
  readonly subjectFilter: string;
}

export { EMAIL_PROTOCOL, EMAIL_POST_ACTION };
export type { EmailProtocol, EmailPostAction };

export type ImapClientFactory = (options: ImapConnectionOptions) => ImapClient;

/** One start of the source and its connection. A cycle that outlives a halt keeps its own, not a later start's. */
interface Session {
  client: ImapClient | null;
  /** Of a connect that has not ended. */
  connecting: ImapClient | null;
  /** Of the connect at its start, which no earlier cycle holds up: a partner that is away is told of at once. */
  opening: boolean;
  /** False once stop or halt is asked for: the cycle in flight takes no more emails. */
  live: boolean;
  /** An email is being dispatched, marked or post-processed. */
  inHand: boolean;
  /** Ends once the connection dropped last is closed. */
  closed: Promise<void>;
}

/** What one poll leaves in the folder and has to say so, by key, and why the source is failing although it went on. */
interface LeftEmails {
  readonly unreadable: string[];
  readonly notDeleted: string[];
  readonly held: string[];
  failure: Error | null;
}

type EmailCharset = 'utf-8' | 'latin1';

export class EmailReceiver implements SourceConnectorRuntime {
  private readonly config: EmailReceiverConfig;
  private readonly createClient: ImapClientFactory;
  private readonly logger: ConnectorLogger;
  private dispatcher: MessageDispatcher | null = null;
  private health: SourceHealthHandler = () => undefined;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly backoff: PollBackoff;
  private session: Session | null = null;
  /** Of the latest start: a halt aborts it, which ends what a stop waits for. */
  private halted = new AbortController();
  /** A poll cycle is in flight, of this session or of one that was halted; there is never a second. */
  private polling = false;
  private emailInHand: Promise<void> | null = null;
  /**
   * Emails this instance dispatched, whether their post-action went through, and what their text was
   * read as: later polls run only the post-action. Backs up {@link DISPATCHED_KEYWORD} for mailboxes
   * that reject custom keywords, and is what `DELETE` goes by: the keyword does not say which channel recorded the email.
   */
  private readonly recorded = new Map<string, { done: boolean; readonly charset: EmailCharset }>();
  /** Emails that `MOVE` has copied, and whether the server said that it removed them. */
  private readonly copied = new Map<string, { removed: boolean }>();
  /** Emails the pipeline recorded with an error. Backs up {@link ERROR_KEYWORD} in the same way. */
  private readonly heldAfterError = new Set<string>();
  /** Emails already reported as left in the folder: not deleted, or not dispatched. */
  private readonly reported = new Set<string>();
  private readonly reportedUnreadable = new Set<string>();
  /** Emails that could not be read, or that ended a poll, longest ago first: a poll tries them after all others. */
  private readonly failed = new Set<string>();
  /** By the subject filter. An email does not change, so its subject is not asked for again. */
  private readonly filteredOut = new Set<string>();
  private warnedNoKeywords = false;

  constructor(config: EmailReceiverConfig, createClient?: ImapClientFactory, logger?: ConnectorLogger) {
    this.config = config;
    this.createClient = createClient ?? createImapClient;
    this.logger = logger ?? createConnectorLogger('EMAIL');
    this.backoff = new PollBackoff(config.pollingIntervalMs);
  }

  setDispatcher(dispatcher: MessageDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setHealthHandler(handler: SourceHealthHandler): void {
    this.health = handler;
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      // Only IMAP is implemented; reject POP3 rather than silently use IMAP.
      if (this.config.protocol !== EMAIL_PROTOCOL.IMAP) {
        throw new Error(`Unsupported email protocol: ${this.config.protocol}. Only IMAP is supported.`);
      }
      if (!this.config.host) throw new Error('Host is required');
      if (this.config.port < 1 || this.config.port > 65535) {
        throw new Error('Port must be between 1 and 65535');
      }
      if (!this.config.username) throw new Error('Username is required');
      if (!this.config.password) throw new Error('Password is required');
      if (!this.config.folder) throw new Error('Folder is required');
      if (this.config.pollingIntervalMs < 1000) {
        throw new Error('Polling interval must be at least 1000ms');
      }
      if (this.config.postAction === EMAIL_POST_ACTION.MOVE && !this.config.moveToFolder) {
        throw new Error('Move-to folder is required when postAction is MOVE');
      }
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.dispatcher) {
        throw new Error('Dispatcher not set — call setDispatcher before start');
      }

      const session: Session = { client: null, opening: true, connecting: null, live: true, inHand: false, closed: Promise.resolve() };
      this.session = session;
      this.halted = new AbortController();
      this.backoff.worked();
      void this.attempt(session, async () => { await this.connect(session); }).finally(() => { session.opening = false; });

      this.pollTimer = setInterval(() => {
        if (!this.polling && !session.opening && this.backoff.due()) void this.pollCycle(session, () => this.takeEmails(session));
      }, this.config.pollingIntervalMs);
    });
  }

  /** Waits for the email in hand, so it is marked and post-processed before its connection goes. */
  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      const { signal } = this.halted;
      const session = this.endSession();
      // Not only this session's: after a pause the session is gone, and its email may be in hand.
      if (this.emailInHand !== null) await settleUnlessAborted(this.emailInHand, signal);
      if (session === null) return;
      if (signal.aborted) destroyIdle(session);
      else await settleUnlessAborted(this.disconnect(session), signal);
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
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (session !== null) {
      session.live = false;
      session.connecting?.destroy();
    }
    this.session = null;
    return session;
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.dispatcher = null;
    });
  }

  private async pollCycle(session: Session, work: () => Promise<void>): Promise<void> {
    if (this.polling || !this.dispatcher) return;
    this.polling = true;
    try {
      await this.attempt(session, work);
    } finally {
      this.polling = false;
    }
  }

  private async attempt(session: Session, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      // Otherwise a dropped connection leaves the channel STARTED but silently idle.
      if (session.live) {
        this.logger.error(errorInfo(err), 'Email poll cycle failed; will reconnect');
        this.backoff.failed();
        this.health(stderr(err));
      }
      await this.disconnect(session);
    } finally {
      if (!session.live) await this.disconnect(session);
    }
  }

  private async takeEmails(session: Session): Promise<void> {
    const { client, unread } = await this.list(session);
    if (!session.live) return;
    this.backoff.worked();
    this.forgetGone(unread);
    if (this.failed.size === 0) this.health(null);
    const left: LeftEmails = { unreadable: [], notDeleted: [], held: [], failure: null };
    try {
      for (const [key, listed] of this.inOrder(unread)) {
        if (this.filteredOut.has(key) || this.isLeftAsBefore(key, listed)) continue;
        const email = await this.readAsNeeded(session, client, key, listed, left);
        if (!session.live) return;
        if (email !== null) await this.take(session, client, key, email, left);
        if (!session.live) return;
      }
    } finally {
      this.report(left);
    }
    this.health(left.failure === null ? null : stderr(left.failure));
  }

  private async take(session: Session, client: ImapClient, key: string, email: UnreadEmail | EmailMessage, left: LeftEmails): Promise<void> {
    this.failed.delete(key);
    session.inHand = true;
    const processing = this.processEmail(client, key, email, left);
    this.emailInHand = processing.then(() => undefined, () => undefined);
    try {
      await processing;
    } catch (err) {
      this.failed.add(key);
      throw err;
    } finally {
      this.emailInHand = null;
      session.inHand = false;
    }
  }

  /** New ones first. The failed ones take turns, because one that ends every poll would keep those after it waiting for good. */
  private inOrder({ uidValidity, emails }: UnreadEmails): readonly (readonly [key: string, email: UnreadEmail])[] {
    const byKey = new Map(emails.map((email) => [keyOf(uidValidity, email.uid), email]));
    const known = ([key, email]: readonly [string, UnreadEmail]): boolean =>
      email.held || email.dispatched || this.recorded.has(key) || this.heldAfterError.has(key);
    const readable = [...byKey].filter(([key]) => !this.failed.has(key));
    const failed = [...this.failed].flatMap((key) => {
      const email = byKey.get(key);
      return email === undefined ? [] : [[key, email] as const];
    });
    return [...readable.filter((item) => !known(item)), ...readable.filter(known), ...failed];
  }

  /**
   * With its content only when it is to be dispatched, since an email can stay in the folder unread for good.
   * Null when there is nothing to do with it at this poll.
   */
  private async readAsNeeded(session: Session, client: ImapClient, key: string, listed: UnreadEmail, left: LeftEmails): Promise<UnreadEmail | EmailMessage | null> {
    const { uid } = listed;
    if (this.heldAfterError.has(key)) return listed;
    const recorded = this.recorded.has(key);
    let email = listed;
    // Its marks may be others since the listing: without its keyword it is to be dispatched, and one
    // that another channel has recorded with an error since then stays in the folder.
    if (this.config.subjectFilter !== '' || recorded || listed.dispatched) {
      const head = await this.read(session, key, uid, left, () => client.readHead(uid));
      if (head === null || !session.live) return null;
      if (!recorded && !this.matchesSubjectFilter(head)) {
        this.failed.delete(key);
        this.filteredOut.add(key);
        return null;
      }
      email = head;
    }
    return recorded || email.held || email.dispatched ? email : this.read(session, key, uid, left, () => client.read(uid));
  }

  /** Null for one that costs only itself. Rejects when the connection is lost or in doubt. */
  private async read<T>(session: Session, key: string, uid: number, left: LeftEmails, reading: () => Promise<T | null>): Promise<T | null> {
    try {
      const email = await withTimeout(reading(), IMAP_OP_TIMEOUT_MS, `IMAP read of UID ${String(uid)}`);
      if (email !== null) return email;
      // Once can be an email that was removed since the listing.
      if (this.failed.has(key)) left.failure ??= new Error(`The IMAP server lists UID ${String(uid)} and does not send it`);
    } catch (err) {
      if (!session.live) throw err;
      if (!(err instanceof ImapRefusal)) {
        this.leaveUnread(key, left);
        throw err;
      }
      left.failure ??= err;
    }
    this.leaveUnread(key, left);
    return null;
  }

  private leaveUnread(key: string, left: LeftEmails): void {
    // Behind those that failed before it.
    this.failed.delete(key);
    this.failed.add(key);
    left.unreadable.push(key);
  }

  /** A server may close a connection that is kept from poll to poll, so one that fails is replaced at once. */
  private async list(session: Session): Promise<{ readonly client: ImapClient; readonly unread: UnreadEmails }> {
    const kept = session.client;
    if (kept !== null) {
      const listed = await tryCatch(() => this.unreadOf(kept));
      if (listed.ok) return { client: kept, unread: listed.value };
      if (!session.live) throw listed.error;
      this.logger.warn(errorInfo(listed.error), 'Email folder could not be read on the connection kept from the last poll; trying a new one');
      await this.disconnect(session);
      if (!session.live) throw listed.error;
    }
    const client = await this.connect(session);
    if (!session.live) throw new Error('The source was stopped while it connected');
    return { client, unread: await this.unreadOf(client) };
  }

  private unreadOf(client: ImapClient): Promise<UnreadEmails> {
    return withTimeout(client.listUnread(this.config.folder), IMAP_OP_TIMEOUT_MS, 'IMAP listUnread');
  }

  /** A listing can lack an email that is still there, so only one that was dealt with is forgotten when it is gone. */
  private forgetGone({ uidValidity, emails }: UnreadEmails): void {
    const listed = new Set(emails.map(({ uid }) => keyOf(uidValidity, uid)));
    const otherFolder = (key: string): boolean => !key.startsWith(keyOf(uidValidity, ''));
    for (const [key, { done }] of this.recorded) {
      if (otherFolder(key) || (done && !listed.has(key))) this.recorded.delete(key);
    }
    for (const [key, { removed }] of this.copied) {
      if (otherFolder(key) || (removed && !listed.has(key))) this.copied.delete(key);
    }
    for (const keys of [this.heldAfterError, this.reported, this.reportedUnreadable]) {
      for (const key of keys) {
        if (otherFolder(key)) keys.delete(key);
      }
    }
    for (const keys of [this.failed, this.filteredOut]) {
      for (const key of keys) {
        if (!listed.has(key)) keys.delete(key);
      }
    }
  }

  private async connect(session: Session): Promise<ImapClient> {
    // Without UIDVALIDITY a UID means nothing on another connection. `failed` stays: it only says what to read last.
    for (const keys of [this.recorded, this.heldAfterError, this.filteredOut]) {
      for (const key of keys.keys()) {
        if (key.startsWith(keyOf('', ''))) keys.delete(key);
      }
    }
    const client = this.createClient(this.config);
    session.connecting = client;
    try {
      session.client = await connectFresh(client, IMAP_OP_TIMEOUT_MS, 'IMAP connect', () => client.disconnect());
    } finally {
      session.connecting = null;
    }
    return session.client;
  }

  private disconnect(session: Session): Promise<void> {
    const { client } = session;
    if (client) {
      // Drop it first: a later stop must not log this session out again.
      session.client = null;
      session.closed = closeQuietly({
        close: () => client.disconnect(),
        timeoutMs: IMAP_OP_TIMEOUT_MS,
        label: 'IMAP disconnect',
        logger: this.logger,
        message: 'Error disconnecting IMAP client',
      });
    }
    return session.closed;
  }

  private matchesSubjectFilter(msg: EmailHead): boolean {
    if (!this.config.subjectFilter) return true;
    return msg.subject.toLowerCase().includes(this.config.subjectFilter.toLowerCase());
  }

  /** Rejects when the connection is in doubt, so no further email is dispatched that it could not mark. */
  private async processEmail(client: ImapClient, key: string, email: UnreadEmail | EmailMessage, left: LeftEmails): Promise<void> {
    if (email.held) {
      left.held.push(key);
      return;
    }
    if (this.heldAfterError.has(key)) {
      await this.markOnServer(client, email.uid, ERROR_KEYWORD);
      return;
    }
    if (this.isLeft(key, email)) {
      left.notDeleted.push(key);
      return;
    }
    const before = email.dispatched || this.recorded.has(key);
    if (!before) {
      if (!('source' in email)) throw new Error(`UID ${String(email.uid)} was not downloaded and cannot be dispatched`);
      if (!(await this.dispatch(client, email, key))) return;
    }
    const done = await this.postProcessed(client, email, key);
    // After the post-action, or a mark that always fails would keep it from being tried.
    if (!done && before && !email.dispatched) await this.markOnServer(client, email.uid, DISPATCHED_KEYWORD);
  }

  /** False when the server refused it. */
  private async postProcessed(client: ImapClient, email: UnreadEmail, key: string): Promise<boolean> {
    try {
      await this.postProcess(client, email.uid, key);
      const copy = this.copied.get(key);
      if (copy) copy.removed = true;
      const entry = this.recorded.get(key);
      if (entry) entry.done = true;
      return true;
    } catch (err) {
      // Still in `recorded`, so the next poll retries only the post-action.
      if (this.copied.has(key)) {
        this.logger.error(
          { ...errorInfo(err), uid: email.uid, copiedTo: this.config.moveToFolder },
          'Email copied and not removed from its folder; will retry only the removal. A restart or a redeploy before that copies it once more',
        );
      } else {
        this.logger.error({ ...errorInfo(err), uid: email.uid }, 'Email post-action failed after dispatch; will retry the post-action only');
      }
      if (!(err instanceof ImapRefusal)) throw err;
      return false;
    }
  }

  /** Its keyword is from before this channel was deployed, or another channel's: `DELETE` goes only by what this instance recorded. */
  private isLeft(key: string, email: UnreadEmail): boolean {
    return this.config.postAction === EMAIL_POST_ACTION.DELETE && email.dispatched && !this.recorded.has(key);
  }

  /** One the log has named already: nothing is done with it. */
  private isLeftAsBefore(key: string, email: UnreadEmail): boolean {
    // What the server shows counts from here on: without the keyword, the email is dispatched again.
    if (email.held && this.heldAfterError.delete(key)) this.reported.add(key);
    return this.reported.has(key) && (email.held || this.isLeft(key, email));
  }

  private report({ unreadable, notDeleted, held }: LeftEmails): void {
    this.reportOnce(
      this.reportedUnreadable,
      unreadable,
      'Emails could not be read: the mail server listed them and did not answer with their content. Those that are still in the folder stay there, unread, and are tried again at every poll, after all others',
    );
    this.reportOnce(
      this.reported,
      notDeleted,
      'Emails not deleted: their keyword says that they were dispatched before this channel was deployed, or by another channel. They stay in the folder; delete them there if their messages are recorded',
    );
    this.reportOnce(
      this.reported,
      held,
      `Emails not read: their keyword ${ERROR_KEYWORD} says that their messages were recorded with an error, by this channel or another. They stay in the folder until it is removed`,
    );
  }

  private reportOnce(reported: Set<string>, keys: readonly string[], message: string): void {
    const unreported = keys.filter((key) => !reported.has(key));
    if (unreported.length === 0) return;
    for (const key of unreported) reported.add(key);
    const uids = unreported.slice(0, REPORTED_UIDS).map((key) => Number(key.slice(key.lastIndexOf(':') + 1)));
    this.logger.warn({ emails: unreported.length, uids, folder: this.config.folder }, message);
  }

  /** True when the pipeline took the email without an error, so it gets its post-action. */
  private async dispatch(client: ImapClient, email: EmailMessage, key: string): Promise<boolean> {
    const { dispatcher } = this;
    if (!dispatcher) return false;
    const { uid, source } = email;
    const charset = charsetOf(email);
    const raw: RawMessage = {
      content: source.toString(charset),
      sourceMap: {
        subject: email.subject,
        from: email.from,
        to: email.to,
        date: email.date,
        attachmentCount: countAttachments(source),
        charset,
      },
    };

    const result = await this.dispatchRaw(dispatcher, raw);
    if (!result.ok) {
      // Left unread on the server, so the next poll retries it.
      this.logger.error({ ...errorInfo(result.error), uid }, 'Email dispatch failed; message left unread for retry');
      return false;
    }
    const failure = this.failureOf(result);
    if (failure !== null) {
      // Recorded with an error: no post-action (it would report success) and no second dispatch.
      this.heldAfterError.add(key);
      this.logger.error(
        { ...errorInfo(failure), uid, keyword: ERROR_KEYWORD },
        'Pipeline recorded an error for this email; it is left in the mailbox and not dispatched again',
      );
      await this.markOnServer(client, uid, ERROR_KEYWORD);
      return false;
    }
    this.recorded.set(key, { done: false, charset });
    await this.markOnServer(client, uid, DISPATCHED_KEYWORD);
    return true;
  }

  /** A throw becomes a failed result: the email stays unread, and those after it are still taken. */
  private async dispatchRaw(dispatcher: MessageDispatcher, raw: RawMessage): Promise<Result<DispatchResult>> {
    const called = await tryCatch(() => dispatcher(raw));
    return called.ok ? called.value : called;
  }

  /** `DELETE` takes away what a message with a failed destination is reprocessed from, when the channel does not store it. */
  private failureOf(result: Result<DispatchResult>): Error | null {
    if (result.ok && result.value.destinationFailed === true && this.config.postAction === EMAIL_POST_ACTION.DELETE) {
      return new Error(`A destination or the postprocessor failed for message ${String(result.value.messageId)}`);
    }
    return dispatchFailure(result);
  }

  /** What is in memory still prevents a duplicate when this fails, until a restart or a redeploy. */
  private async markOnServer(client: ImapClient, uid: number, keyword: string): Promise<void> {
    try {
      const stored = await withTimeout(client.mark(uid, keyword), IMAP_OP_TIMEOUT_MS, 'IMAP mark');
      if (!stored && !this.warnedNoKeywords) {
        this.warnedNoKeywords = true;
        this.logger.warn(
          { uid, folder: this.config.folder, keyword },
          'Mailbox does not accept custom IMAP keywords; an email that is left in it may be dispatched again after a restart or a redeploy',
        );
      }
    } catch (err) {
      this.logger.error(
        { ...errorInfo(err), uid, keyword },
        'Could not mark the email on the server; if it is left in the mailbox, a restart or a redeploy may dispatch it again',
      );
      if (!(err instanceof ImapRefusal)) throw err;
    }
  }

  private async postProcess(client: ImapClient, uid: number, key: string): Promise<void> {
    switch (this.config.postAction) {
      case EMAIL_POST_ACTION.DELETE:
        if (this.recorded.get(key)?.charset === 'utf-8') {
          await withTimeout(client.deleteMessage(uid), IMAP_OP_TIMEOUT_MS, 'IMAP deleteMessage');
        } else {
          this.logger.error({ uid, folder: this.config.folder }, 'Email marked read, not deleted: it is not valid UTF-8, and not every storage mode keeps the charset its message was read in');
          await withTimeout(client.markRead(uid), IMAP_OP_TIMEOUT_MS, 'IMAP markRead');
        }
        break;
      case EMAIL_POST_ACTION.MARK_READ:
        await withTimeout(client.markRead(uid), IMAP_OP_TIMEOUT_MS, 'IMAP markRead');
        break;
      case EMAIL_POST_ACTION.MOVE:
        if (this.copied.has(key)) {
          await withTimeout(client.deleteMessage(uid), IMAP_OP_TIMEOUT_MS, 'IMAP deleteMessage');
        } else {
          await withTimeout(client.moveMessage(uid, this.config.moveToFolder, () => { this.copied.set(key, { removed: false }); }), IMAP_OP_TIMEOUT_MS, 'IMAP moveMessage');
        }
        break;
    }
  }
}

/** The cycle keeps the connection for an email in hand, and closes it. */
function destroyIdle(session: Session): void {
  if (session.inHand) return;
  session.client?.destroy();
  session.client = null;
}

function keyOf(uidValidity: string, uid: number | ''): string {
  return `${uidValidity}:${String(uid)}`;
}

/** No byte is replaced: an email that is not valid UTF-8 is read with each as the character of its number. */
function charsetOf({ source }: EmailMessage): EmailCharset {
  return isUtf8(source) ? 'utf-8' : 'latin1';
}
