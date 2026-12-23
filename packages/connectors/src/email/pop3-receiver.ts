import { createHash } from 'node:crypto';
import { settleUnlessAborted, stderr, tryCatch, type Result } from '@galvanigraph/core-util';
import type { SourceConnectorRuntime, SourceHealthHandler, MessageDispatcher } from '../base.js';
import { createConnectorLogger, errorInfo, type ConnectorLogger } from '../logger.js';
import { withTimeout } from '../timeout.js';
import { connectFresh } from '../client-lifecycle.js';
import { PollBackoff } from '../retry-wait.js';
import { envelopeOf } from './email-header.js';
import { dispatchEmail, matchesSubject, REPORTED_EMAILS, unrecorded } from './email-dispatch.js';
import type { MailServerOptions } from './mail-server.js';
import { createPop3Client, Pop3Refusal, type ListedEmail, type Pop3Client } from './pop3-client.js';

const POP3_OP_TIMEOUT_MS = 30_000;

/**
 * The server removes emails only when a session ends, so a crash before that has them all dispatched
 * again after the restart. A session longer than this is ended and another one begun.
 */
export const REMOVE_AFTER_MS = 60_000;

export interface Pop3ReceiverConfig extends MailServerOptions {
  readonly pollingIntervalMs: number;
  readonly subjectFilter: string;
}

export type Pop3ClientFactory = (options: MailServerOptions) => Pop3Client;

/** One start of the source. */
interface Session {
  client: Pop3Client | null;
  /** False once stop or halt is asked for: the poll in flight takes no more emails. */
  live: boolean;
  /** An email is being dispatched or marked as deleted. */
  inHand: boolean;
  /** Ids of the emails that the server removes once this connection quits. */
  marked: string[];
}

interface Poll {
  /** An id that is listed twice is that of two copies: the second one is for the next poll. */
  readonly tried: Set<string>;
  readonly unreadable: string[];
  failure: Error | null;
}

/** An Email source over POP3, which has no folders, no marks and no way to keep an email but to leave it unread (D-615). */
export class Pop3Receiver implements SourceConnectorRuntime {
  private readonly createClient: Pop3ClientFactory;
  private readonly logger: ConnectorLogger;
  private dispatcher: MessageDispatcher | null = null;
  private health: SourceHealthHandler = () => undefined;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly backoff: PollBackoff;
  private session: Session | null = null;
  /** Of the latest start: a halt aborts it, which ends what a stop waits for. */
  private halted = new AbortController();
  /** The poll in flight, of this session or of one that was halted; there is never a second, since the server lets in one client. */
  private polling: Promise<void> | null = null;
  /**
   * By id, the digest of an email this instance dispatched, and whether the server said that it removed it.
   * One that is listed again is removed without a dispatch only when it is still the same email.
   */
  private readonly recorded = new Map<string, { readonly digest: string; removed: boolean }>();
  /** Emails the pipeline recorded with an error: they stay on the server, and nothing there can say so. */
  private readonly heldAfterError = new Set<string>();
  /** By the subject filter. An email does not change, so its subject is not asked for again. */
  private readonly filteredOut = new Set<string>();
  /** Emails that could not be read, or that ended a poll, longest ago first: a poll tries them after all others. */
  private readonly failed = new Set<string>();
  private readonly reportedUnreadable = new Set<string>();

  constructor(private readonly config: Pop3ReceiverConfig, createClient?: Pop3ClientFactory, logger?: ConnectorLogger) {
    this.createClient = createClient ?? createPop3Client;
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
    return tryCatch(async () => undefined);
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.dispatcher) throw new Error('Dispatcher not set — call setDispatcher before start');
      const session: Session = { client: null, live: true, inHand: false, marked: [] };
      this.session = session;
      this.halted = new AbortController();
      this.backoff.worked();
      this.poll(session, () => this.checkMailbox(session));
      this.pollTimer = setInterval(() => {
        if (this.polling === null && this.backoff.due()) this.poll(session, () => this.takeEmails(session));
      }, this.config.pollingIntervalMs);
    });
  }

  /** Waits for the email in hand and for the removal of those before it, since only the end of the session removes them. */
  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      const { signal } = this.halted;
      this.endSession();
      if (this.polling !== null) await settleUnlessAborted(this.polling, signal);
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.endSession();
      this.halted.abort();
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => { this.dispatcher = null; });
  }

  private endSession(): void {
    const { session } = this;
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.session = null;
    if (session === null) return;
    session.live = false;
    if (!session.inHand && session.marked.length === 0) session.client?.destroy();
  }

  private poll(session: Session, work: () => Promise<void>): void {
    if (this.polling !== null) return;
    this.polling = this.attempt(session, work).finally(() => { this.polling = null; });
  }

  private async attempt(session: Session, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      // Otherwise a lost connection leaves the channel STARTED but silently idle.
      if (session.live || session.marked.length > 0) this.logger.error(errorInfo(err), 'Email poll failed; will connect again');
      if (!session.live) return;
      this.backoff.failed();
      this.health(stderr(err));
    } finally {
      session.client?.destroy();
      session.client = null;
      session.marked = [];
    }
  }

  /** A mailbox that cannot be read is told of at the start, not a polling interval later. */
  private async checkMailbox(session: Session): Promise<void> {
    await this.open(session);
    await this.quit(session);
  }

  private async open(session: Session): Promise<{ readonly client: Pop3Client; readonly emails: readonly ListedEmail[] }> {
    const client = this.createClient(this.config);
    session.client = client;
    await connectFresh(client, POP3_OP_TIMEOUT_MS, 'POP3 connect');
    return { client, emails: await withTimeout(client.list(), POP3_OP_TIMEOUT_MS, 'POP3 list') };
  }

  private async quit(session: Session): Promise<void> {
    const { client, marked } = session;
    if (client === null) return;
    try {
      await withTimeout(client.quit(), POP3_OP_TIMEOUT_MS, 'POP3 quit');
      for (const id of marked) {
        const email = this.recorded.get(id);
        if (email) email.removed = true;
      }
    } catch (err) {
      if (marked.length === 0) return;
      if (!(err instanceof Pop3Refusal)) throw err;
      this.logger.error({ ...errorInfo(err), emails: marked.length }, 'Emails dispatched and not all removed from the mail server; will retry only the removal');
    } finally {
      client.destroy();
      session.client = null;
      session.marked = [];
    }
  }

  private async takeEmails(session: Session): Promise<void> {
    const poll: Poll = { tried: new Set(), unreadable: [], failure: null };
    try {
      let more = true;
      while (more && session.live) more = await this.takeSome(session, poll);
    } finally {
      this.report(poll.unreadable);
    }
    if (session.live) this.health(poll.failure);
  }

  /** In one connection. True when it was ended to have the server remove emails, and others are left to take. */
  private async takeSome(session: Session, poll: Poll): Promise<boolean> {
    const { client, emails } = await this.open(session);
    this.backoff.worked();
    this.forgetGone(emails);
    if (session.live && this.failed.size === 0) this.health(null);
    const since = Date.now();
    let more = false;
    for (const email of this.inOrder(emails)) {
      if (!session.live) break;
      if (poll.tried.has(email.id) || this.staysThere(email.id)) continue;
      // One that failed may end the connection, and the server then removes nothing.
      more = session.marked.length > 0 && (Date.now() - since >= REMOVE_AFTER_MS || this.failed.has(email.id));
      if (more) break;
      poll.tried.add(email.id);
      await this.take(session, client, email, poll);
    }
    await this.quit(session);
    return more;
  }

  private staysThere(id: string): boolean {
    return this.heldAfterError.has(id) || this.filteredOut.has(id);
  }

  /** The failed ones take turns, because one that ends every poll would keep those after it waiting for good. */
  private inOrder(emails: readonly ListedEmail[]): readonly ListedEmail[] {
    const byId = new Map(emails.map((email) => [email.id, email]));
    const failed = [...this.failed].flatMap((id) => byId.get(id) ?? []);
    return [...emails.filter(({ id }) => !this.failed.has(id)), ...failed];
  }

  /** A listing can lack an email that is still there, so one that was dispatched is forgotten only when the server said it removed it. */
  private forgetGone(emails: readonly ListedEmail[]): void {
    const listed = new Set(emails.map(({ id }) => id));
    for (const [id, { removed }] of this.recorded) {
      if (removed && !listed.has(id)) this.recorded.delete(id);
    }
    for (const ids of [this.failed, this.filteredOut, this.reportedUnreadable]) {
      for (const id of ids) {
        if (!listed.has(id)) ids.delete(id);
      }
    }
  }

  private async take(session: Session, client: Pop3Client, { id, number }: ListedEmail, poll: Poll): Promise<void> {
    if (this.config.subjectFilter !== '' && !this.recorded.has(id)) {
      const head = await this.read(session, id, poll, () => client.readHead(number));
      if (head === null || !session.live) return;
      if (!matchesSubject(envelopeOf(head), this.config.subjectFilter)) {
        this.failed.delete(id);
        this.filteredOut.add(id);
        return;
      }
    }
    const source = await this.read(session, id, poll, () => client.read(number));
    if (source === null || !session.live) return;
    this.failed.delete(id);
    session.inHand = true;
    try {
      await this.process(session, client, { id, number }, source);
    } catch (err) {
      this.failed.add(id);
      throw err;
    } finally {
      session.inHand = false;
    }
  }

  /** Null for one that costs only itself. Rejects when the connection is lost or in doubt. */
  private async read(session: Session, id: string, poll: Poll, reading: () => Promise<Buffer>): Promise<Buffer | null> {
    try {
      return await withTimeout(reading(), POP3_OP_TIMEOUT_MS, 'POP3 read of an email');
    } catch (err) {
      if (!session.live) throw err;
      // Behind those that failed before it.
      this.failed.delete(id);
      this.failed.add(id);
      poll.unreadable.push(id);
      if (!(err instanceof Pop3Refusal)) throw err;
      poll.failure ??= err;
      return null;
    }
  }

  private async process(session: Session, client: Pop3Client, { id, number }: ListedEmail, source: Buffer): Promise<void> {
    const digest = createHash('sha256').update(source).digest('base64');
    const before = this.recorded.get(id);
    if (before?.digest !== digest) {
      if (!(await this.dispatch(id, digest, source))) return;
    } else if (before.removed) {
      this.logger.warn({ id }, 'The mail server still has an email that it said it removed, or a second copy of it; it is removed and not dispatched again');
    }
    try {
      await withTimeout(client.markDeleted(number), POP3_OP_TIMEOUT_MS, 'POP3 delete');
      session.marked.push(id);
    } catch (err) {
      this.logger.error({ ...errorInfo(err), id }, 'Email dispatched and not removed from the mail server; will retry only the removal');
      if (!(err instanceof Pop3Refusal)) throw err;
    }
  }

  /** True when the pipeline took the email without an error, so it is removed. */
  private async dispatch(id: string, digest: string, source: Buffer): Promise<boolean> {
    const { dispatcher } = this;
    if (!dispatcher) return false;
    const { result } = await dispatchEmail(dispatcher, source, envelopeOf(source));
    if (!result.ok) {
      this.logger.error({ ...errorInfo(result.error), id }, 'Email dispatch failed; it stays on the mail server and is tried again');
      return false;
    }
    const failure = unrecorded(result, true);
    if (failure !== null) {
      this.heldAfterError.add(id);
      this.logger.error(
        { ...errorInfo(failure), id },
        'Pipeline recorded an error for this email; it stays on the mail server and is not dispatched again before a restart or a redeploy',
      );
      return false;
    }
    this.recorded.set(id, { digest, removed: false });
    return true;
  }

  private report(unreadable: readonly string[]): void {
    const unreported = unreadable.filter((id) => !this.reportedUnreadable.has(id));
    if (unreported.length === 0) return;
    for (const id of unreported) this.reportedUnreadable.add(id);
    this.logger.warn(
      { emails: unreported.length, ids: unreported.slice(0, REPORTED_EMAILS) },
      'Emails could not be read. They stay on the mail server and are tried again at every poll, after all others',
    );
  }
}
