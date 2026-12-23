import { constants } from 'node:buffer';
import { createRequire } from 'node:module';
import { createConnectorLogger, errorInfo } from '../logger.js';
import { envelopeOf, type Envelope } from './email-header.js';

// ESM has no bare `require` at runtime (vitest injects one, which hid this).
const require = createRequire(import.meta.url);

/**
 * Lives on the mail server, so a restart before the post-action succeeds retries
 * only the post-action, not the dispatch.
 */
export const DISPATCHED_KEYWORD = '$GalvaniGraphDispatched';

/**
 * Keywords from earlier names (D-309, D-205): read as dispatched, never set, so an
 * email handled before a rename is not delivered again.
 */
export const LEGACY_DISPATCHED_KEYWORDS: readonly string[] = ['$GalvaniFlowDispatched', '$MirthlessDispatched'];

/** On an email the pipeline recorded with an error: it is left alone until someone removes the keyword. */
export const ERROR_KEYWORD = '$GalvaniGraphError';

/** IMAP keywords are the same in any case, and a server may answer with another than was set. */
function hasKeyword(flags: ReadonlySet<string> | undefined, keywords: readonly string[]): boolean {
  const names = new Set(keywords.map((keyword) => keyword.toLowerCase()));
  return [...flags ?? []].some((flag) => names.has(flag.toLowerCase()));
}

export function hasDispatchedKeyword(flags: ReadonlySet<string> | undefined): boolean {
  return hasKeyword(flags, [DISPATCHED_KEYWORD, ...LEGACY_DISPATCHED_KEYWORDS]);
}

export function hasErrorKeyword(flags: ReadonlySet<string> | undefined): boolean {
  return hasKeyword(flags, [ERROR_KEYWORD]);
}

export interface UnreadEmail {
  readonly uid: number;
  /** True when the email already carries {@link DISPATCHED_KEYWORD} or one of {@link LEGACY_DISPATCHED_KEYWORDS}. */
  readonly dispatched: boolean;
  /** True when the email carries {@link ERROR_KEYWORD}. */
  readonly held: boolean;
}

export interface EmailHead extends UnreadEmail {
  readonly subject: string;
}

export interface EmailMessage extends UnreadEmail, Envelope {
  readonly source: Buffer;
}

export interface UnreadEmails {
  /** Of the folder: under another one, the same UID is another email. */
  readonly uidValidity: string;
  readonly emails: readonly UnreadEmail[];
}

/** The server answered that it does not do it. Any other error leaves open what it did, and the connection in doubt. */
export class ImapRefusal extends Error {}

export interface ImapClient {
  connect(): Promise<void>;
  listUnread(folder: string): Promise<UnreadEmails>;
  /** The marks an email has now and its subject, without its content. Answers as {@link read} does. */
  readHead(uid: number): Promise<EmailHead | null>;
  /**
   * One email of the folder listed last, so that one that cannot be read keeps no other from being read.
   * Null when the server answers without it.
   */
  read(uid: number): Promise<EmailMessage | null>;
  markRead(uid: number): Promise<void>;
  /** Resolves false when the mailbox does not accept custom keywords. */
  mark(uid: number, keyword: string): Promise<boolean>;
  /**
   * On a server without MOVE this is a copy and then a removal. `onCopied` is called between the two:
   * a caller that tries again after it calls {@link deleteMessage}, or the email is copied again.
   */
  moveMessage(uid: number, folder: string, onCopied: () => void): Promise<void>;
  /** This email only, whatever else in the folder is flagged deleted. */
  deleteMessage(uid: number): Promise<void>;
  disconnect(): Promise<void>;
  /** Closes the connection without a word to the server. */
  destroy(): void;
}

export interface ImapConnectionOptions {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  /** STARTTLS before the login, so the password never crosses a plaintext connection. */
  readonly requireTLS: boolean;
  /** PEM of the CA to trust in place of those that come with Node. */
  readonly ca?: string | undefined;
  readonly username: string;
  readonly password: string;
}

export interface ImapFlowFetchMessage {
  readonly uid?: number;
  /** False for NIL. */
  readonly source?: Buffer | false;
  /** False for NIL. */
  readonly headers?: Buffer | false;
  readonly flags?: ReadonlySet<string>;
}

interface ByUid {
  readonly uid: true;
}

interface ImapFlowMailbox {
  readonly uidValidity?: bigint;
  /** What the mailbox keeps; every keyword when `\\*` is one of them, or when the server does not say. */
  readonly permanentFlags?: ReadonlySet<string>;
}

export interface ImapFlowInstance {
  connect(): Promise<void>;
  on(event: string, listener: (arg: unknown) => void): void;
  getMailboxLock(folder: string): Promise<{ release(): void }>;
  search(query: Record<string, unknown>, options: ByUid): Promise<unknown>;
  fetch(range: string, query: Record<string, unknown>, options: ByUid): AsyncIterable<ImapFlowFetchMessage>;
  messageFlagsAdd(range: string, flags: readonly string[], options: ByUid): Promise<boolean>;
  messageCopy(range: string, destination: string, options: ByUid): Promise<unknown>;
  messageMove(range: string, destination: string, options: ByUid): Promise<unknown>;
  messageDelete(range: string, options: ByUid): Promise<boolean | undefined>;
  readonly capabilities: ReadonlyMap<string, unknown>;
  readonly mailbox: ImapFlowMailbox | false;
  /** False once the connection is gone. */
  readonly usable: boolean;
  /** Why the server is closing the connection, once it has said so. */
  readonly byeReason?: unknown;
  logout(): Promise<void>;
  close(): void;
}

const BY_UID: ByUid = { uid: true };

/** imapflow reports a failed move, deletion or flag change by resolving false, a lost connection included. */
function requireDone(client: ImapFlowInstance, done: unknown, action: string, uid: number): void {
  if (done) return;
  if (!client.usable || client.mailbox === false || client.byeReason !== undefined) {
    throw new Error(`The IMAP connection was lost; it is not known whether the server did this: ${action} for UID ${String(uid)}`);
  }
  throw new ImapRefusal(`IMAP server refused to ${action} for UID ${String(uid)}`);
}

/** Without UIDVALIDITY nothing tells whether a UID is still that of the email it was when it was read. */
function requireLastingUids({ mailbox }: ImapFlowInstance): void {
  if (mailbox === false) throw new Error('The IMAP connection has no folder open any more');
  if (mailbox.uidValidity !== undefined) return;
  throw new ImapRefusal('The IMAP server does not say whether the UIDs of the folder last (UIDVALIDITY); use MARK_READ');
}

/**
 * Without UIDPLUS imapflow sends a plain EXPUNGE, which removes every email in the folder that
 * is flagged deleted, whoever flagged it.
 */
function requireUidExpunge(client: ImapFlowInstance, instead: string): void {
  if (client.capabilities.has('UIDPLUS')) return;
  throw new ImapRefusal(`The IMAP server cannot remove one email by itself (it does not offer UIDPLUS); use ${instead}`);
}

function keepsKeyword({ mailbox }: ImapFlowInstance, keyword: string): boolean {
  const kept = mailbox === false ? undefined : mailbox.permanentFlags;
  return kept === undefined || kept.has('\\*') || kept.has(keyword);
}

/** Null for a row without all of the email: the server may add one at any time that says only that its flags changed. */
function toEmail({ uid, source, flags }: ImapFlowFetchMessage): EmailMessage | null {
  if (uid === undefined || !source || source.length === 0 || flags === undefined) return null;
  return { ...toUnread(uid, flags), ...envelopeOf(source), source };
}

function toHead({ uid, headers, flags }: ImapFlowFetchMessage): EmailHead | null {
  if (uid === undefined || !headers || headers.length === 0 || flags === undefined) return null;
  return { ...toUnread(uid, flags), subject: envelopeOf(headers).subject };
}

function toUnread(uid: number, flags: ReadonlySet<string> | undefined): UnreadEmail {
  return { uid, dispatched: hasDispatchedKeyword(flags), held: hasErrorKeyword(flags) };
}

/** A search the server refuses answers false, which a fetch by query takes for an empty folder. */
async function searchUnread(client: ImapFlowInstance): Promise<readonly number[]> {
  const uids = await client.search({ seen: false }, BY_UID);
  if (!Array.isArray(uids)) throw new Error('The IMAP server did not answer the search for unread emails');
  return uids.filter((uid): uid is number => Number.isSafeInteger(uid) && uid > 0);
}

/** A server limits how long a command may be. */
const FETCH_CHUNK = 200;

async function listUnread(client: ImapFlowInstance, folder: string): Promise<UnreadEmails> {
  const lock = await client.getMailboxLock(folder);
  try {
    if (client.mailbox === false) throw new Error(`The IMAP folder "${folder}" is not open`);
    const uidValidity = String(client.mailbox.uidValidity ?? '');
    const uids = await searchUnread(client);
    const flags = new Map<number, ReadonlySet<string>>();
    for (let i = 0; i < uids.length; i += FETCH_CHUNK) {
      const range = uids.slice(i, i + FETCH_CHUNK).join(',');
      for await (const row of client.fetch(range, { uid: true, flags: true }, BY_UID)) {
        if (row.uid !== undefined && row.flags !== undefined) flags.set(row.uid, row.flags);
      }
    }
    return { uidValidity, emails: uids.map((uid) => toUnread(uid, flags.get(uid))) };
  } finally {
    lock.release();
  }
}

/** Any other failure, such as an answer imapflow cannot take, ends the connection, which still reads as usable then. */
function isAnsweredNo(err: unknown): err is Error {
  if (!(err instanceof Error) || !('responseStatus' in err)) return false;
  const throttled = 'code' in err && err.code === 'ETHROTTLE';
  return (err.responseStatus === 'NO' || err.responseStatus === 'BAD') && !throttled;
}

async function readOne<T extends UnreadEmail>(
  client: ImapFlowInstance,
  uid: number,
  part: 'source' | 'headers',
  read: (row: ImapFlowFetchMessage) => T | null,
): Promise<T | null> {
  let email: T | null = null;
  try {
    for await (const row of client.fetch(String(uid), { [part]: true, uid: true, flags: true }, BY_UID)) {
      if (row.uid === uid) email = read(row) ?? email;
    }
  } catch (err) {
    if (!isAnsweredNo(err)) throw err;
    const why = 'responseText' in err && typeof err.responseText === 'string' && err.responseText !== '' ? err.responseText : err.message;
    throw new ImapRefusal(`The IMAP server did not send UID ${String(uid)}: ${why}`, { cause: err });
  }
  return email;
}

async function moveEmail(client: ImapFlowInstance, uid: number, folder: string, onCopied: () => void): Promise<void> {
  requireLastingUids(client);
  if (client.capabilities.has('MOVE')) {
    requireDone(client, await client.messageMove(String(uid), folder, BY_UID), `move to "${folder}"`, uid);
    return;
  }
  // imapflow's messageMove would do the same two, and answers false whichever failed.
  requireUidExpunge(client, 'MARK_READ');
  requireDone(client, await client.messageCopy(String(uid), folder, BY_UID), `copy to "${folder}"`, uid);
  onCopied();
  requireDone(client, await client.messageDelete(String(uid), BY_UID), `remove it after a copy to "${folder}"`, uid);
}

export function wrapImapFlow(client: ImapFlowInstance): ImapClient {
  return {
    async connect(): Promise<void> {
      await client.connect();
    },
    listUnread: (folder) => listUnread(client, folder),
    readHead: (uid) => readOne(client, uid, 'headers', toHead),
    read: (uid) => readOne(client, uid, 'source', toEmail),
    async markRead(uid: number): Promise<void> {
      requireDone(client, await client.messageFlagsAdd(String(uid), ['\\Seen'], BY_UID), 'mark read', uid);
    },
    async mark(uid: number, keyword: string): Promise<boolean> {
      // imapflow answers false for this too, as for a server that refuses.
      if (!keepsKeyword(client, keyword)) return false;
      requireDone(client, await client.messageFlagsAdd(String(uid), [keyword], BY_UID), `set ${keyword}`, uid);
      return true;
    },
    moveMessage: (uid, folder, onCopied) => moveEmail(client, uid, folder, onCopied),
    async deleteMessage(uid: number): Promise<void> {
      requireLastingUids(client);
      requireUidExpunge(client, 'MARK_READ or MOVE');
      requireDone(client, await client.messageDelete(String(uid), BY_UID), 'delete', uid);
    },
    async disconnect(): Promise<void> {
      await client.logout();
    },
    destroy(): void {
      client.close();
    },
  };
}

export function createImapClient(options: ImapConnectionOptions): ImapClient {
  const { ImapFlow } = require('imapflow') as { ImapFlow: new (opts: Record<string, unknown>) => ImapFlowInstance };

  const client = new ImapFlow({
    host: options.host,
    port: options.port,
    secure: options.secure,
    // Left out, imapflow takes STARTTLS when it is offered. With `secure` it refuses the setting.
    ...(options.requireTLS && !options.secure ? { doSTARTTLS: true } : {}),
    ...(options.ca ? { tls: { ca: options.ca } } : {}),
    auth: { user: options.username, pass: options.password },
    logger: false,
    // The longest text there can be: a larger email could not become a message, and is not downloaded.
    maxLiteralSize: constants.MAX_STRING_LENGTH,
  });

  // ImapFlow emits 'error' when the connection drops between polls; with no listener
  // Node kills the engine process. The poll loop reconnects.
  const logger = createConnectorLogger('EMAIL');
  client.on('error', (err: unknown) => {
    logger.warn(errorInfo(err), 'IMAP client error (will reconnect on next poll)');
  });
  return wrapImapFlow(client);
}
