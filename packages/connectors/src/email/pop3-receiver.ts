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

/** A mailbox email, told from others that are listed with the same id. */
interface Email extends ListedEmail {
  /** For a poll, which can take several sessions. */
  readonly key: string;
  /** Another email is listed with the same id. */
  readonly shared: boolean;
}

/** `held`: recorded with an error, so it stays on the server. `removed`: the server said so. */
type Fate = 'dispatched' | 'removed' | 'held';

/** One start of the source. */
interface Session {
  client: Pop3Client | null;
  /** False once stop or halt is asked for: the poll in flight takes no more emails. */
  live: boolean;
  /** An email is being dispatched or marked as deleted. */
  inHand: boolean;
  /** The emails that the server removes once this connection quits. */
  marked: { readonly id: string; readonly digest: string }[];
}

interface Poll {
  readonly tried: Set<string>;
  readonly unreadable: string[];
  failure: Error | null;
}

const LOST_AT_STOP = 'Emails dispatched and not removed from the mail server before the source stopped: a redeploy or a restart of the server sends them again';

function toEmails(listed: readonly ListedEmail[]): readonly Email[] {
  const times = new Map<string, number>();
  for (const { id } of listed) times.set(id, (times.get(id) ?? 0) + 1);
  const seen = new Map<string, number>();
  return listed.map((email) => {
    const nth = (seen.get(email.id) ?? 0) + 1;
    seen.set(email.id, nth);
    return { ...email, key: `${email.id} ${String(nth)}`, shared: times.get(email.id) !== 1 };
  });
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
   * What became of the emails this instance dispatched, by id and then by digest: a server can give the id of an email that is
   * gone to a new one, or one id to several.
   */
  private readonly fates = new Map<string, Map<string, Fate>>();
  /** Ids of held emails that a listing lacked, or had more than once: what has the id now can be another email. */
  private readonly inDoubt = new Set<string>();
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
      if (!session.live) {
        if (session.marked.length > 0) this.logger.error({ ...errorInfo(err), emails: session.marked.length }, LOST_AT_STOP);
        return;
      }
      // Otherwise a lost connection leaves the channel STARTED but silently idle.
      this.logger.error(errorInfo(err), 'Email poll failed; will connect again');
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

  private async open(session: Session): Promise<{ readonly client: Pop3Client; readonly emails: readonly Email[] }> {
    const client = this.createClient(this.config);
    session.client = client;
    await connectFresh(client, POP3_OP_TIMEOUT_MS, 'POP3 connect');
    return { client, emails: toEmails(await withTimeout(client.list(), POP3_OP_TIMEOUT_MS, 'POP3 list')) };
  }

  private async quit(session: Session): Promise<void> {
    const { client, marked } = session;
    if (client === null) return;
    try {
      await withTimeout(client.quit(), POP3_OP_TIMEOUT_MS, 'POP3 quit');
      for (const { id, digest } of marked) this.setFate(id, digest, 'removed');
    } catch (err) {
      if (marked.length === 0) return;
      if (!(err instanceof Pop3Refusal)) throw err;
      this.logger.error({ ...errorInfo(err), emails: marked.length }, session.live ? 'Emails dispatched and not all removed from the mail server; will retry only the removal' : LOST_AT_STOP);
    } finally {
      client.destroy();
      session.client = null;
    }
    session.marked = [];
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
      if (poll.tried.has(email.key) || this.staysThere(email)) continue;
      // One that failed may end the connection, and the server then removes nothing.
      more = session.marked.length > 0 && (Date.now() - since >= REMOVE_AFTER_MS || this.failed.has(email.id));
      if (more) break;
      poll.tried.add(email.key);
      await this.take(session, client, email, poll);
    }
    await this.quit(session);
    return more;
  }

  /** Known without reading it. */
  private staysThere({ id, shared }: Email): boolean {
    if (shared) return false;
    const fates = this.fates.get(id);
    return this.filteredOut.has(id) || (fates !== undefined && !this.inDoubt.has(id) && [...fates.values()].every((fate) => fate === 'held'));
  }

  private setFate(id: string, digest: string, fate: Fate): void {
    this.fates.set(id, (this.fates.get(id) ?? new Map<string, Fate>()).set(digest, fate));
  }

  /** The failed ones take turns, because one that ends every poll would keep those after it waiting for good. */
  private inOrder(emails: readonly Email[]): readonly Email[] {
    const turns = new Map([...this.failed].map((id, i) => [id, i + 1]));
    const turnOf = ({ id }: Email): number => turns.get(id) ?? 0;
    return [...emails].sort((a, b) => turnOf(a) - turnOf(b));
  }

  /** A listing can lack an email that is still there, so one that was dispatched is forgotten only when the server said it removed it. */
  private forgetGone(emails: readonly Email[]): void {
    const listed = new Set(emails.map(({ id }) => id));
    const listedOnce = new Set(emails.filter(({ shared }) => !shared).map(({ id }) => id));
    for (const [id, fates] of this.fates) {
      if (listedOnce.has(id)) continue;
      this.inDoubt.add(id);
      if (!listed.has(id)) this.forgetRemoved(id, fates);
    }
    for (const [ids, still] of [[this.failed, listed], [this.reportedUnreadable, listed], [this.filteredOut, listedOnce]] as const) {
      for (const id of ids) if (!still.has(id)) ids.delete(id);
    }
  }

  private forgetRemoved(id: string, fates: Map<string, Fate>): void {
    for (const [digest, fate] of fates) if (fate === 'removed') fates.delete(digest);
    if (fates.size > 0) return;
    this.fates.delete(id);
    this.inDoubt.delete(id);
  }

  private async take(session: Session, client: Pop3Client, email: Email, poll: Poll): Promise<void> {
    const { id, number } = email;
    if (this.config.subjectFilter !== '' && !this.fates.has(id)) {
      const head = await this.read(session, id, poll, () => client.readHead(number));
      if (head === null || !session.live || this.filterOut(email, head)) return;
    }
    const source = await this.read(session, id, poll, () => client.read(number));
    if (source === null || !session.live) return;
    this.failed.delete(id);
    session.inHand = true;
    try {
      await this.process(session, client, email, source);
    } catch (err) {
      this.failed.add(id);
      throw err;
    } finally {
      session.inHand = false;
    }
  }

  private filterOut({ id, shared }: Email, headOrWhole: Buffer): boolean {
    if (matchesSubject(envelopeOf(headOrWhole), this.config.subjectFilter)) return false;
    this.failed.delete(id);
    if (!shared) this.filteredOut.add(id);
    return true;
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

  private async process(session: Session, client: Pop3Client, email: Email, source: Buffer): Promise<void> {
    const { id, number, shared } = email;
    const digest = createHash('sha256').update(source).digest('base64');
    const before = this.fates.get(id)?.get(digest);
    if (before === 'held') {
      if (shared) return;
      this.fates.set(id, new Map([[digest, before]]));
      this.inDoubt.delete(id);
      return;
    }
    if (before === undefined) {
      if (this.filterOut(email, source) || !(await this.dispatch(id, digest, source))) return;
    } else if (before === 'removed') {
      this.logger.warn({ id }, 'The mail server still has an email that it said it removed, or a second copy of it; it is removed and not dispatched again');
    }
    try {
      await withTimeout(client.markDeleted(number), POP3_OP_TIMEOUT_MS, 'POP3 delete');
      session.marked.push({ id, digest });
    } catch (err) {
      this.logger.error({ ...errorInfo(err), id }, session.live ? 'Email dispatched and not removed from the mail server; will retry only the removal' : LOST_AT_STOP);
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
      this.setFate(id, digest, 'held');
      this.logger.error(
        { ...errorInfo(failure), id },
        'Pipeline recorded an error for this email; it stays on the mail server and is not dispatched again before a restart or a redeploy',
      );
      return false;
    }
    this.setFate(id, digest, 'dispatched');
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
