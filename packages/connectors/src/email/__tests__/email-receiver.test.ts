import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import type { RawMessage, DispatchResult } from '../../base.js';
import { stderr, type Result } from '@galvanigraph/core-util';
import {
  EmailReceiver,
  EMAIL_PROTOCOL,
  EMAIL_POST_ACTION,
  type EmailReceiverConfig,
  type ImapClientFactory,
} from '../email-receiver.js';
import {
  DISPATCHED_KEYWORD,
  ERROR_KEYWORD,
  hasDispatchedKeyword,
  hasErrorKeyword,
  ImapRefusal,
  type ImapClient,
  type EmailMessage,
  type UnreadEmails,
} from '../imap-client.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';

function makeConfig(overrides?: Partial<EmailReceiverConfig>): EmailReceiverConfig {
  return {
    host: 'mail.example.com',
    port: 993,
    secure: true,
    requireTLS: false,
    username: 'user@example.com',
    password: 'secret',
    protocol: EMAIL_PROTOCOL.IMAP,
    folder: 'INBOX',
    pollingIntervalMs: 5_000,
    postAction: EMAIL_POST_ACTION.MARK_READ,
    moveToFolder: '',
    subjectFilter: '',
    ...overrides,
  };
}

function makeMessage({ body = 'MSH|^~\\&|SENDER|HOSPITAL', ...overrides }: Partial<EmailMessage> & { readonly body?: string } = {}): EmailMessage {
  return {
    uid: 1,
    subject: 'Lab Results',
    from: 'sender@hospital.org',
    to: 'receiver@clinic.org',
    date: '2026-01-15T10:30:00.000Z',
    source: Buffer.from(body),
    dispatched: false,
    held: false,
    ...overrides,
  };
}

interface Folder {
  readonly uidValidity: string;
  readonly emails: readonly EmailMessage[];
  /** UIDs the server lists and does not answer. */
  readonly unreadable: readonly number[];
}

/** What a poll finds in the folder. */
interface MockClient extends ImapClient {
  readonly fetchUnread: Mock<(folder: string) => Promise<Folder>>;
  readonly readHead: Mock<ImapClient['readHead']>;
  readonly read: Mock<ImapClient['read']>;
}

function listing(emails: readonly EmailMessage[], uidValidity = '1', unreadable: readonly number[] = []): Folder {
  return { uidValidity, emails, unreadable };
}

function makeMockClient(messages: readonly EmailMessage[] = []): MockClient {
  let found = listing([]);
  const fetchUnread = vi.fn<(folder: string) => Promise<Folder>>().mockResolvedValue(listing(messages));
  return {
    connect: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    fetchUnread,
    listUnread: async (folder): Promise<UnreadEmails> => {
      found = await fetchUnread(folder);
      return { uidValidity: found.uidValidity, emails: [...found.emails, ...found.unreadable.map((uid) => ({ uid, dispatched: false, held: false }))] };
    },
    readHead: vi.fn<ImapClient['readHead']>(async (uid) => {
      const email = found.emails.find((one) => one.uid === uid);
      return email === undefined ? null : { uid, subject: email.subject, dispatched: email.dispatched, held: email.held };
    }),
    read: vi.fn<ImapClient['read']>(async (uid) => found.emails.find((email) => email.uid === uid) ?? null),
    markRead: vi.fn<(uid: number) => Promise<void>>().mockResolvedValue(undefined),
    mark: vi.fn<(uid: number, keyword: string) => Promise<boolean>>().mockResolvedValue(true),
    moveMessage: vi.fn<ImapClient['moveMessage']>().mockResolvedValue(undefined),
    deleteMessage: vi.fn<(uid: number) => Promise<void>>().mockResolvedValue(undefined),
    disconnect: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    destroy: vi.fn<() => void>(),
  };
}

function makeClientFactory(client: ImapClient): ImapClientFactory {
  return (): ImapClient => client;
}

function makeDispatcher(
  handler?: (raw: RawMessage) => DispatchResult,
): (raw: RawMessage) => Promise<Result<DispatchResult>> {
  return async (raw) => ({
    ok: true as const,
    value: handler
      ? handler(raw)
      : { messageId: 1 },
    error: null,
  });
}

function makeFailDispatcher(): (raw: RawMessage) => Promise<Result<DispatchResult>> {
  return async () => ({
    ok: false as const,
    value: null,
    error: stderr({ name: 'Error', code: 'DISPATCH_FAILED', message: 'dispatch failed' }),
  });
}

let receiver: EmailReceiver | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  if (receiver) {
    await receiver.onStop();
    await receiver.onUndeploy();
    receiver = null;
  }
});

describe('EmailReceiver', () => {
  describe('onDeploy', () => {
    it('validates host is required', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig({ host: '' }), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates port range', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig({ port: 0 }), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates port upper bound', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig({ port: 70000 }), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates username is required', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig({ username: '' }), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates password is required', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig({ password: '' }), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates folder is required', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig({ folder: '' }), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates polling interval minimum', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig({ pollingIntervalMs: 500 }), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('validates moveToFolder required when postAction is MOVE', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(
        makeConfig({ postAction: EMAIL_POST_ACTION.MOVE, moveToFolder: '' }),
        makeClientFactory(client),
      );
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(false);
    });

    it('deploys with valid config', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      const result = await receiver.onDeploy();
      expect(result.ok).toBe(true);
    });
  });

  describe('onStart', () => {
    it('errors if dispatcher not set', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      const result = await receiver.onStart();
      expect(result.ok).toBe(false);
    });

    it('starts successfully with dispatcher set', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher());
      const result = await receiver.onStart();
      expect(result.ok).toBe(true);
      expect(client.connect).toHaveBeenCalledOnce();
    });
  });

  describe('poll cycle', () => {
    it('fetches unread messages and dispatches them', async () => {
      const captured: RawMessage[] = [];
      const messages = [
        makeMessage({ uid: 1, subject: 'Lab Results' }),
        makeMessage({ uid: 2, subject: 'Radiology Report' }),
      ];
      const client = makeMockClient(messages);

      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: captured.length };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(captured).toHaveLength(2);
      expect(client.fetchUnread).toHaveBeenCalledWith('INBOX');
    });

    it('uses configured folder for fetching', async () => {
      const client = makeMockClient([]);

      receiver = new EmailReceiver(makeConfig({ folder: 'HL7' }), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.fetchUnread).toHaveBeenCalledWith('HL7');
    });

    it('sets content to email body', async () => {
      let capturedRaw: RawMessage | null = null;
      const msg = makeMessage({ body: 'MSH|^~\\&|SENDER|HOSPITAL' });
      const client = makeMockClient([msg]);

      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher((raw) => {
        capturedRaw = raw;
        return { messageId: 1 };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedRaw).not.toBeNull();
      expect(capturedRaw!.content).toBe('MSH|^~\\&|SENDER|HOSPITAL');
    });

    it('includes email metadata in sourceMap', async () => {
      let capturedRaw: RawMessage | null = null;
      const msg = makeMessage({
        subject: 'ORU Result',
        from: 'lab@hospital.org',
        to: 'ehr@clinic.org',
        date: '2026-01-15T10:30:00.000Z',
        source: Buffer.from('Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\ntext\r\n--b\r\nContent-Type: application/pdf\r\n\r\n%PDF\r\n--b--\r\n'),
      });
      const client = makeMockClient([msg]);

      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher((raw) => {
        capturedRaw = raw;
        return { messageId: 1 };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedRaw).not.toBeNull();
      expect(capturedRaw!.sourceMap['subject']).toBe('ORU Result');
      expect(capturedRaw!.sourceMap['from']).toBe('lab@hospital.org');
      expect(capturedRaw!.sourceMap['to']).toBe('ehr@clinic.org');
      expect(capturedRaw!.sourceMap['date']).toBe('2026-01-15T10:30:00.000Z');
      expect(capturedRaw!.sourceMap['attachmentCount']).toBe(1);
    });
  });

  describe('the bytes of an email (#369)', () => {
    async function read(source: Buffer): Promise<RawMessage | undefined> {
      const taken: RawMessage[] = [];
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(makeMockClient([makeMessage({ source })])));
      receiver.setDispatcher(makeDispatcher((raw) => { taken.push(raw); return { messageId: 1 }; }));
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(taken).toHaveLength(1);
      return taken[0];
    }

    it.each([
      ['ASCII', Buffer.from('Subject: ORU\r\n\r\nNa 140\r\n')],
      ['UTF-8', Buffer.from('Subject: ORU\r\n\r\nM\u00fcller \u65e5\u672c \u{1f600}\r\n')],
      ['UTF-8 with a byte order mark', Buffer.from('\ufeffSubject: ORU\r\n')],
    ])('are read as UTF-8 when they are valid: %s', async (_what, source) => {
      const raw = await read(source);
      expect(raw?.sourceMap['charset']).toBe('utf-8');
      expect(Buffer.from(raw!.content, 'utf8').equals(source)).toBe(true);
    });

    it.each([
      ['ISO-8859-1', Buffer.from('Content-Type: text/plain; charset=iso-8859-1\r\n\r\nM\xfcller\r\n', 'latin1'), 'M\u00fcller'],
      ['a UTF-8 part beside one that is not', Buffer.from('M\xc3\xbcller, M\xfcller', 'latin1'), 'M\u00c3\u00bcller, M\u00fcller'],
      ['every byte there is', Buffer.from(Array.from({ length: 256 }, (_, i) => i)), '\u0080\u0081'],
      ['cut off within a character', Buffer.from([0x4d, 0xc3]), 'M\u00c3'],
    ])('are one character each when they are not valid UTF-8, and the message says so: %s', async (_what, source, text) => {
      const raw = await read(source);
      expect(raw?.sourceMap['charset']).toBe('latin1');
      expect(raw?.content).toContain(text);
      expect(Buffer.from(raw!.content, 'latin1').equals(source)).toBe(true);
    });
  });

  describe('subject filter', () => {
    it('only processes messages matching subject filter', async () => {
      const captured: RawMessage[] = [];
      const messages = [
        makeMessage({ uid: 1, subject: 'HL7 Lab Results' }),
        makeMessage({ uid: 2, subject: 'Meeting Invite' }),
        makeMessage({ uid: 3, subject: 'HL7 Radiology' }),
      ];
      const client = makeMockClient(messages);

      receiver = new EmailReceiver(
        makeConfig({ subjectFilter: 'HL7' }),
        makeClientFactory(client),
      );
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: captured.length };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(captured).toHaveLength(2);
      expect(captured[0]!.sourceMap['subject']).toBe('HL7 Lab Results');
      expect(captured[1]!.sourceMap['subject']).toBe('HL7 Radiology');
    });

    it('subject filter is case insensitive', async () => {
      const captured: RawMessage[] = [];
      const messages = [
        makeMessage({ uid: 1, subject: 'hl7 results' }),
      ];
      const client = makeMockClient(messages);

      receiver = new EmailReceiver(
        makeConfig({ subjectFilter: 'HL7' }),
        makeClientFactory(client),
      );
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: 1 };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(captured).toHaveLength(1);
    });

    it('processes all messages when no subject filter', async () => {
      const captured: RawMessage[] = [];
      const messages = [
        makeMessage({ uid: 1, subject: 'Anything' }),
        makeMessage({ uid: 2, subject: 'Everything' }),
      ];
      const client = makeMockClient(messages);

      receiver = new EmailReceiver(
        makeConfig({ subjectFilter: '' }),
        makeClientFactory(client),
      );
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: captured.length };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(captured).toHaveLength(2);
    });
  });

  describe('post-action: DELETE', () => {
    it('deletes message after successful dispatch', async () => {
      const msg = makeMessage({ uid: 42 });
      const client = makeMockClient([msg]);

      receiver = new EmailReceiver(
        makeConfig({ postAction: EMAIL_POST_ACTION.DELETE }),
        makeClientFactory(client),
      );
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.deleteMessage).toHaveBeenCalledWith(42);
    });
  });

  describe('post-action: MARK_READ', () => {
    it('marks message as read after successful dispatch', async () => {
      const msg = makeMessage({ uid: 7 });
      const client = makeMockClient([msg]);

      receiver = new EmailReceiver(
        makeConfig({ postAction: EMAIL_POST_ACTION.MARK_READ }),
        makeClientFactory(client),
      );
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.markRead).toHaveBeenCalledWith(7);
    });
  });

  describe('post-action: MOVE', () => {
    it('moves message to target folder after successful dispatch', async () => {
      const msg = makeMessage({ uid: 15 });
      const client = makeMockClient([msg]);

      receiver = new EmailReceiver(
        makeConfig({
          postAction: EMAIL_POST_ACTION.MOVE,
          moveToFolder: 'Processed',
        }),
        makeClientFactory(client),
      );
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.moveMessage).toHaveBeenCalledWith(15, 'Processed', expect.any(Function));
    });

    describe('by a copy, on a server without MOVE (#484)', () => {
      const MOVE = { postAction: EMAIL_POST_ACTION.MOVE, moveToFolder: 'Processed' };

      async function startMoving(client: MockClient): Promise<{ readonly dispatched: string[]; readonly errors: ReturnType<typeof makeMockLogger>['errors'] }> {
        const dispatched: string[] = [];
        const { logger, errors } = makeMockLogger();
        receiver = new EmailReceiver(makeConfig(MOVE), makeClientFactory(client), logger);
        receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw.content); return { messageId: 1 }; }));
        await receiver.onStart();
        return { dispatched, errors };
      }

      /** The server copies, and does not remove. */
      function copiesOnly(client: MockClient, err: Error): void {
        vi.mocked(client.moveMessage).mockImplementation(async (_uid, _folder, onCopied) => { onCopied(); throw err; });
      }

      it.each([
        ['whose removal the server refuses', new ImapRefusal('refused')],
        ['whose connection is lost before the removal', new Error('Connection closed')],
      ])('copies an email once %s, and tries only the removal again', async (_what, err) => {
        const client = makeMockClient([makeMessage({ uid: 15 })]);
        copiesOnly(client, err);
        vi.mocked(client.deleteMessage).mockRejectedValueOnce(new ImapRefusal('refused')).mockResolvedValue(undefined);
        const { dispatched, errors } = await startMoving(client);

        await vi.advanceTimersByTimeAsync(15_000);

        expect(dispatched).toHaveLength(1);
        expect(client.moveMessage).toHaveBeenCalledOnce();
        expect(vi.mocked(client.deleteMessage).mock.calls).toEqual([[15], [15]]);
        expect(errors.filter((e) => e.msg.includes('copied and not removed')).map((e) => e.obj)).toEqual([
          expect.objectContaining({ uid: 15, copiedTo: 'Processed' }),
          expect.objectContaining({ uid: 15, copiedTo: 'Processed' }),
        ]);
      });

      it('copies again an email whose copy failed', async () => {
        const client = makeMockClient([makeMessage({ uid: 15 })]);
        vi.mocked(client.moveMessage).mockRejectedValue(new ImapRefusal('no such folder'));
        const { errors } = await startMoving(client);

        await vi.advanceTimersByTimeAsync(10_000);

        expect(client.moveMessage).toHaveBeenCalledTimes(2);
        expect(client.deleteMessage).not.toHaveBeenCalled();
        expect(errors.map((e) => e.msg)).toEqual(Array(2).fill('Email post-action failed after dispatch; will retry the post-action only'));
      });

      it('does not copy an email again that the server says it removed and goes on listing', async () => {
        const client = makeMockClient([makeMessage({ uid: 15 })]);
        vi.mocked(client.moveMessage).mockImplementation(async (_uid, _folder, onCopied) => { onCopied(); });
        await startMoving(client);

        await vi.advanceTimersByTimeAsync(15_000);

        expect(client.moveMessage).toHaveBeenCalledOnce();
        expect(client.deleteMessage).toHaveBeenCalledTimes(2);
      });

      it('copies an email that only its keyword says was dispatched once too, as after a restart', async () => {
        const client = makeMockClient([makeMessage({ uid: 15, dispatched: true })]);
        copiesOnly(client, new ImapRefusal('refused'));
        vi.mocked(client.deleteMessage).mockRejectedValue(new ImapRefusal('refused'));
        await startMoving(client);

        await vi.advanceTimersByTimeAsync(15_000);

        expect(client.moveMessage).toHaveBeenCalledOnce();
        expect(client.deleteMessage).toHaveBeenCalledTimes(2);
      });

      it('does not take an email for one it copied from a folder that was made anew', async () => {
        const client = makeMockClient();
        client.fetchUnread
          .mockResolvedValueOnce(listing([makeMessage({ uid: 15, body: 'old' })], '1'))
          .mockResolvedValue(listing([makeMessage({ uid: 15, body: 'new' })], '2'));
        copiesOnly(client, new ImapRefusal('refused'));
        const { dispatched } = await startMoving(client);

        await vi.advanceTimersByTimeAsync(10_000);

        expect(dispatched).toEqual(['old', 'new']);
        expect(client.moveMessage).toHaveBeenCalledTimes(2);
        expect(client.deleteMessage).not.toHaveBeenCalled();
      });
    });
  });

  describe('post-action: skipped on dispatch failure', () => {
    it('does not apply post-action when dispatch fails', async () => {
      const msg = makeMessage({ uid: 99 });
      const client = makeMockClient([msg]);

      receiver = new EmailReceiver(
        makeConfig({ postAction: EMAIL_POST_ACTION.DELETE }),
        makeClientFactory(client),
      );
      receiver.setDispatcher(makeFailDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.deleteMessage).not.toHaveBeenCalled();
      expect(client.markRead).not.toHaveBeenCalled();
      expect(client.moveMessage).not.toHaveBeenCalled();
    });
  });

  describe('post-action failure', () => {
    it('retries only the post-action, never dispatching the same email twice', async () => {
      const msg = makeMessage({ uid: 7 });
      const client = makeMockClient([msg]);
      vi.mocked(client.markRead)
        .mockRejectedValueOnce(new ImapRefusal('IMAP STORE failed'))
        .mockResolvedValue(undefined);
      const dispatched: RawMessage[] = [];
      const { logger, errors } = makeMockLogger();

      receiver = new EmailReceiver(makeConfig({ postAction: EMAIL_POST_ACTION.MARK_READ }), makeClientFactory(client), logger);
      receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw); return { messageId: 1 }; }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(dispatched).toHaveLength(1);
      expect(client.markRead).toHaveBeenCalledTimes(2);
      expect(errors.some((e) => e.msg.includes('post-action failed'))).toBe(true);
    });

    it('logs a dispatch failure and leaves the email for retry', async () => {
      const client = makeMockClient([makeMessage({ uid: 8 })]);
      const { logger, errors } = makeMockLogger();

      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), logger);
      receiver.setDispatcher(makeFailDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(errors.some((e) => e.msg.includes('dispatch failed'))).toBe(true);
      expect(client.markRead).not.toHaveBeenCalled();
    });

    it('keeps processing the rest of the cycle and the client when one email throws', async () => {
      const client = makeMockClient([makeMessage({ uid: 1 }), makeMessage({ uid: 2, body: 'second' })]);
      const dispatched: string[] = [];
      const { logger, errors } = makeMockLogger();

      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), logger);
      receiver.setDispatcher(async (raw) => {
        if (raw.content !== 'second') throw new Error('dispatcher blew up');
        dispatched.push(raw.content);
        return { ok: true as const, value: { messageId: 2 }, error: null };
      });
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(dispatched).toEqual(['second']);
      expect(client.markRead).toHaveBeenCalledWith(2);
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(errors.some((e) => e.msg.includes('dispatch failed') && e.obj['uid'] === 1)).toBe(true);
    });
  });

  describe('connection error handling', () => {
    it('continues polling after fetch error', async () => {
      const captured: RawMessage[] = [];
      const msg = makeMessage({ uid: 1 });
      const client = makeMockClient([]);

      let callCount = 0;
      vi.mocked(client.fetchUnread).mockImplementation(async () => {
        callCount++;
        // On the kept connection and on the one that replaces it.
        if (callCount <= 2) throw new Error('Connection lost');
        return listing([msg]);
      });

      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher((raw) => {
        captured.push(raw);
        return { messageId: 1 };
      }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(captured).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(captured).toHaveLength(1);
    });

    it('closes a client whose connect failed on start and does not keep it, so stop does not log it out again', async () => {
      const client = makeMockClient();
      vi.mocked(client.connect).mockRejectedValue(new Error('Connection refused'));
      // Logging out a session that never connected fails.
      vi.mocked(client.disconnect).mockRejectedValue(new Error('Not connected'));

      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(0);
      // The failed connect is cleaned up once (its error ignored), in case the library logs in late.
      expect(client.disconnect).toHaveBeenCalledTimes(1);

      const stopResult = await receiver.onStop();
      expect(stopResult.ok).toBe(true);
      expect(client.disconnect).toHaveBeenCalledTimes(1);
    });

    it('does not log out an already stopped session again when a restart fails', async () => {
      const first = makeMockClient();
      const second = makeMockClient();
      vi.mocked(second.connect).mockRejectedValue(new Error('Connection refused'));
      const clients = [first, second];
      let next = 0;
      receiver = new EmailReceiver(makeConfig(), () => clients[next++] ?? second);
      receiver.setDispatcher(makeDispatcher());

      expect((await receiver.onStart()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect((await receiver.onStop()).ok).toBe(true);
      // A second logout of the closed session would fail.
      vi.mocked(first.disconnect).mockRejectedValue(new Error('Not connected'));

      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(0);
      expect((await receiver.onStop()).ok).toBe(true);
      expect(first.disconnect).toHaveBeenCalledTimes(1);
    });
  });

  // Pause is onStop then onStart on the same instance.
  describe('stopping during a dispatch', () => {
    function pendingDispatcher(): {
      readonly dispatcher: (raw: RawMessage) => Promise<Result<DispatchResult>>;
      readonly calls: () => number;
      readonly release: () => void;
    } {
      let calls = 0;
      let release = (): void => undefined;
      const dispatcher = (): Promise<Result<DispatchResult>> => {
        calls++;
        if (calls > 1) return Promise.resolve({ ok: true as const, value: { messageId: calls }, error: null });
        return new Promise((resolve) => {
          release = (): void => { resolve({ ok: true as const, value: { messageId: 1 }, error: null }); };
        });
      };
      return { dispatcher, calls: () => calls, release: () => { release(); } };
    }

    it('stop waits for the dispatch in flight, so the email is post-processed and not dispatched again', async () => {
      const client = makeMockClient([makeMessage({ uid: 7 })]);
      const pending = pendingDispatcher();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(pending.dispatcher);
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pending.calls()).toBe(1);

      const stopping = receiver.onStop();
      pending.release();
      expect((await stopping).ok).toBe(true);
      expect(client.markRead).toHaveBeenCalledWith(7);

      // Resume: the server would no longer list it as unread.
      vi.mocked(client.fetchUnread).mockResolvedValue(listing([]));
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pending.calls()).toBe(1);
    });

    it('a stop waits for the dispatch however long it takes, and takes no email after it (#413)', async () => {
      const client = makeMockClient([makeMessage({ uid: 7 }), makeMessage({ uid: 8 })]);
      const pending = pendingDispatcher();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(pending.dispatcher);
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);

      let stopped = false;
      const stopping = receiver.onStop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(stopped).toBe(false);
      pending.release();
      await stopping;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(pending.calls()).toBe(1);
      expect(client.markRead).toHaveBeenCalledExactlyOnceWith(7);
      expect(client.disconnect).toHaveBeenCalledOnce();
    });

    it('a stop during a fetch dispatches nothing of what it brings (#413)', async () => {
      const client = makeMockClient();
      let fetched = (unread: Folder): void => { void unread; };
      vi.mocked(client.fetchUnread).mockReturnValue(new Promise((resolve) => { fetched = resolve; }));
      const pending = pendingDispatcher();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(pending.dispatcher);
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);

      expect((await receiver.onStop()).ok).toBe(true);
      fetched(listing([makeMessage()]));
      await vi.advanceTimersByTimeAsync(60_000);

      expect(pending.calls()).toBe(0);
      expect(client.disconnect).toHaveBeenCalledOnce();
    });

    it('a halt does not wait, takes no email after it, and the one in hand is marked and closed when its message has ended', async () => {
      const client = makeMockClient([makeMessage({ uid: 8 }), makeMessage({ uid: 9 })]);
      const resumed = makeMockClient([makeMessage({ uid: 9 })]);
      const clients = [client, resumed];
      const pending = pendingDispatcher();
      receiver = new EmailReceiver(makeConfig(), () => clients.shift()!);
      receiver.setDispatcher(pending.dispatcher);
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);

      expect((await receiver.onHalt()).ok).toBe(true);
      expect(client.destroy).not.toHaveBeenCalled();
      await receiver.onStart();
      pending.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.mark).toHaveBeenCalledExactlyOnceWith(8, DISPATCHED_KEYWORD);
      expect(client.markRead).toHaveBeenCalledExactlyOnceWith(8);
      expect(client.disconnect).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(pending.calls()).toBe(2);
      expect(resumed.markRead).toHaveBeenCalledExactlyOnceWith(9);
    });

    it('a stop waits for an email that an earlier halt left in hand, and a halt ends that too', async () => {
      const first = makeMockClient([makeMessage({ uid: 8 })]);
      const second = makeMockClient();
      const clients = [first, second];
      const pending = pendingDispatcher();
      receiver = new EmailReceiver(makeConfig(), () => clients.shift()!);
      receiver.setDispatcher(pending.dispatcher);
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);
      await receiver.onHalt();
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(0);

      let stopped = false;
      const stopping = receiver.onStop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stopped).toBe(false);
      await receiver.onHalt();
      await stopping;
      expect(second.destroy).toHaveBeenCalledOnce();
      pending.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(first.markRead).toHaveBeenCalledExactlyOnceWith(8);
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.markRead).not.toHaveBeenCalled();
    });

    it('a halt ends a stop that waits, and the email in hand is still marked and post-processed on its connection', async () => {
      const client = makeMockClient([makeMessage({ uid: 8 })]);
      const calls: string[] = [];
      vi.mocked(client.mark).mockImplementation(async () => { calls.push('mark'); return true; });
      vi.mocked(client.markRead).mockImplementation(async () => { calls.push('markRead'); });
      vi.mocked(client.disconnect).mockImplementation(async () => { calls.push('disconnect'); });
      vi.mocked(client.destroy).mockImplementation(() => { calls.push('destroy'); });
      const pending = pendingDispatcher();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(pending.dispatcher);
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);

      const stopping = receiver.onStop();
      await receiver.onHalt();
      expect((await stopping).ok).toBe(true);
      expect(calls).toEqual([]);
      pending.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(['mark', 'markRead', 'disconnect']);
    });

    it('a halt ends a stop whose logout the server does not answer', async () => {
      const client = makeMockClient();
      vi.mocked(client.disconnect).mockReturnValue(new Promise(() => { /* never */ }));
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      const stopping = receiver.onStop();
      await receiver.onHalt();

      expect((await stopping).ok).toBe(true);
      receiver = null;
    });

    it('fetches nothing over a connection that opened after a halt', async () => {
      const first = makeMockClient();
      vi.mocked(first.fetchUnread).mockRejectedValue(new Error('Connection lost'));
      const second = makeMockClient([makeMessage()]);
      let connected = (): void => undefined;
      vi.mocked(second.connect).mockReturnValue(new Promise((resolve) => { connected = resolve; }));
      const clients = [first, second];
      receiver = new EmailReceiver(makeConfig(), () => clients.shift()!, makeMockLogger().logger);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(10_000);

      await receiver.onHalt();
      connected();
      await vi.advanceTimersByTimeAsync(0);

      expect(second.fetchUnread).not.toHaveBeenCalled();
      expect(second.disconnect).toHaveBeenCalledOnce();
      receiver = null;
    });

    it.each(['onStop', 'onHalt'] as const)('%s ends a connect of the poll cycle, and the next start polls at once (#484)', async (end) => {
      const lost = makeMockClient();
      lost.fetchUnread.mockRejectedValue(new Error('Connection lost'));
      const hung = makeMockClient();
      let fail = (err: Error): void => { void err; };
      vi.mocked(hung.connect).mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
      vi.mocked(hung.destroy).mockImplementation(() => { fail(new Error('Connection not available')); });
      const next = makeMockClient([makeMessage({ uid: 3 })]);
      const clients = [lost, hung, next];
      const { logger, errors } = makeMockLogger();
      receiver = new EmailReceiver(makeConfig(), () => clients.shift()!, logger);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(hung.connect).toHaveBeenCalledOnce();

      expect((await receiver[end]()).ok).toBe(true);
      expect(hung.destroy).toHaveBeenCalledOnce();
      expect((await receiver.onStart()).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(next.markRead).toHaveBeenCalledExactlyOnceWith(3);
      expect(errors).toEqual([]);
    });

    it('a halt closes an idle connection without asking a server that may not answer (#413)', async () => {
      const client = makeMockClient();
      vi.mocked(client.disconnect).mockReturnValue(new Promise(() => { /* never */ }));
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      expect((await receiver.onHalt()).ok).toBe(true);

      expect(client.destroy).toHaveBeenCalledOnce();
      receiver = null;
    });
  });

  describe('lifecycle', () => {
    it('stops and disconnects client', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      const stopResult = await receiver.onStop();
      expect(stopResult.ok).toBe(true);
      expect(client.disconnect).toHaveBeenCalledOnce();

      const undeployResult = await receiver.onUndeploy();
      expect(undeployResult.ok).toBe(true);

      receiver = null;
    });

    it('undeploy clears dispatcher', async () => {
      const client = makeMockClient();
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client));
      receiver.setDispatcher(makeDispatcher());

      await receiver.onUndeploy();

      const startResult = await receiver.onStart();
      expect(startResult.ok).toBe(false);

      receiver = null;
    });
  });

  describe('failure visibility & reconnect', () => {
    it('logs a poll failure when a new connection fails too, and reconnects on the next cycle', async () => {
      const kept = makeMockClient();
      vi.mocked(kept.fetchUnread).mockRejectedValue(new Error('IMAP connection dropped'));
      const client1 = makeMockClient();
      vi.mocked(client1.fetchUnread).mockRejectedValue(new Error('IMAP connection dropped'));
      const client2 = makeMockClient([makeMessage()]);

      const clients = [kept, client1, client2];
      let idx = 0;
      const factory: ImapClientFactory = (): ImapClient => clients[idx++]!;

      const dispatched: RawMessage[] = [];
      const { logger, errors } = makeMockLogger();
      receiver = new EmailReceiver(makeConfig({ pollingIntervalMs: 1_000 }), factory, logger);
      receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw); return { messageId: 1 }; }));
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(errors.some((e) => e.msg.includes('poll cycle failed'))).toBe(true);
      expect(dispatched).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(vi.mocked(client2.connect)).toHaveBeenCalled();
      expect(dispatched).toHaveLength(1);
    });

    it('times out a hung listing instead of wedging the poll loop', async () => {
      const client = makeMockClient();
      vi.mocked(client.fetchUnread).mockReturnValue(new Promise(() => { /* never */ }));

      const { logger, errors } = makeMockLogger();
      receiver = new EmailReceiver(makeConfig({ pollingIntervalMs: 1_000 }), makeClientFactory(client), logger);
      receiver.setDispatcher(makeDispatcher());
      await receiver.onStart();

      // Trigger a poll, then let the 30s op timeout elapse, on the kept connection and on a new one.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(errors.some((e) => e.msg.includes('poll cycle failed'))).toBe(true);
    });

    it('times out a hung disconnect after a poll failure and reconnects on a fresh client', async () => {
      const client1 = makeMockClient();
      vi.mocked(client1.fetchUnread).mockRejectedValue(new Error('IMAP connection dropped'));
      vi.mocked(client1.disconnect).mockReturnValue(new Promise(() => { /* never */ }));
      const client2 = makeMockClient();
      vi.mocked(client2.fetchUnread).mockResolvedValueOnce(listing([makeMessage()]));

      const clients = [client1, client2];
      let idx = 0;
      const factory: ImapClientFactory = (): ImapClient => clients[idx++]!;

      const dispatched: RawMessage[] = [];
      const { logger, warnings } = makeMockLogger();
      receiver = new EmailReceiver(makeConfig({ pollingIntervalMs: 1_000 }), factory, logger);
      receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw); return { messageId: 1 }; }));
      await receiver.onStart();

      // Poll fails, then the hung disconnect must give up after the 30s op timeout.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(30_000);
      const warning = warnings.find((w) => w.msg === 'Error disconnecting IMAP client');
      expect(warning?.obj['errMsg']).toBe('IMAP disconnect timed out after 30000ms');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(vi.mocked(client2.connect)).toHaveBeenCalledOnce();
      expect(dispatched).toHaveLength(1);
    });
  });

  describe('dispatched keyword', () => {
    it('sets the GalvaniGraph keyword', () => {
      expect(DISPATCHED_KEYWORD).toBe('$GalvaniGraphDispatched');
    });

    // Earlier names' keywords (D-205, D-309), so an email handled before a rename is not delivered twice.
    it.each(['$GalvaniGraphDispatched', '$GalvaniFlowDispatched', '$MirthlessDispatched'])(
      'counts an email marked %s as dispatched',
      (keyword) => {
        expect(hasDispatchedKeyword(new Set(['\\Flagged', keyword]))).toBe(true);
      },
    );

    it('treats an email without either keyword, or without flags, as not dispatched', () => {
      expect(hasDispatchedKeyword(new Set(['\\Flagged', '$Other']))).toBe(false);
      expect(hasDispatchedKeyword(undefined)).toBe(false);
    });

    it('reads a keyword in whatever case the server answers with', () => {
      expect(hasDispatchedKeyword(new Set(['$galvanigraphdispatched']))).toBe(true);
      expect(hasErrorKeyword(new Set(['$GALVANIGRAPHERROR']))).toBe(true);
      expect(hasErrorKeyword(new Set([DISPATCHED_KEYWORD]))).toBe(false);
      expect(hasErrorKeyword(undefined)).toBe(false);
    });

    async function startWith(client: ImapClient, dispatched: RawMessage[], logger = makeMockLogger().logger): Promise<void> {
      receiver = new EmailReceiver(makeConfig({ postAction: EMAIL_POST_ACTION.MARK_READ }), makeClientFactory(client), logger);
      receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw); return { messageId: 1 }; }));
      await receiver.onStart();
    }

    it('marks the email dispatched on the server before running the post-action', async () => {
      const client = makeMockClient([makeMessage({ uid: 3 })]);
      await startWith(client, []);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.mark).toHaveBeenCalledWith(3, DISPATCHED_KEYWORD);
      const markOrder = vi.mocked(client.mark).mock.invocationCallOrder[0]!;
      const readOrder = vi.mocked(client.markRead).mock.invocationCallOrder[0]!;
      expect(markOrder).toBeLessThan(readOrder);
    });

    it('after a restart, retries only the post-action for an email that carries the keyword', async () => {
      const client = makeMockClient([makeMessage({ uid: 4, dispatched: true })]);
      const dispatched: RawMessage[] = [];
      await startWith(client, dispatched);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(dispatched).toHaveLength(0);
      expect(client.mark).not.toHaveBeenCalled();
      expect(client.markRead).toHaveBeenCalledWith(4);
    });

    it('does not mark an email whose dispatch failed', async () => {
      const client = makeMockClient([makeMessage({ uid: 5 })]);
      receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
      receiver.setDispatcher(makeFailDispatcher());
      await receiver.onStart();

      await vi.advanceTimersByTimeAsync(5_000);

      expect(client.mark).not.toHaveBeenCalled();
    });

    it('warns once when the mailbox does not accept custom keywords, and still finishes each email', async () => {
      const client = makeMockClient([makeMessage({ uid: 1 }), makeMessage({ uid: 2 })]);
      vi.mocked(client.mark).mockResolvedValue(false);
      const { logger, warnings } = makeMockLogger();
      const dispatched: RawMessage[] = [];
      await startWith(client, dispatched, logger);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(dispatched).toHaveLength(2);
      expect(client.markRead).toHaveBeenCalledTimes(2);
      const keywordWarnings = warnings.filter((w) => w.obj['keyword'] === DISPATCHED_KEYWORD);
      expect(keywordWarnings).toHaveLength(1);
    });

    it('takes no further email on a connection that could not set the keyword, and runs the post-action on the next (#413)', async () => {
      const client = makeMockClient([makeMessage({ uid: 6 }), makeMessage({ uid: 7 })]);
      vi.mocked(client.mark).mockRejectedValueOnce(new Error('Connection lost'));
      const { logger, errors } = makeMockLogger();
      const dispatched: RawMessage[] = [];
      await startWith(client, dispatched, logger);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(errors.some((e) => e.msg.includes('Could not mark the email on the server'))).toBe(true);
      // The second could not have been marked either, and a restart would dispatch it again.
      expect(dispatched).toHaveLength(1);
      expect(client.markRead).not.toHaveBeenCalled();
      expect(client.disconnect).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(dispatched).toHaveLength(2);
      // The new one first, then the one to be tried again.
      expect(client.markRead).toHaveBeenNthCalledWith(1, 7);
      expect(client.markRead).toHaveBeenNthCalledWith(2, 6);
    });

    it('takes no further email on a connection whose post-action hangs (#413)', async () => {
      const client = makeMockClient([makeMessage({ uid: 6 }), makeMessage({ uid: 7 })]);
      vi.mocked(client.markRead).mockReturnValueOnce(new Promise(() => { /* never */ }));
      const { logger } = makeMockLogger();
      const dispatched: RawMessage[] = [];
      await startWith(client, dispatched, logger);

      await vi.advanceTimersByTimeAsync(34_000);
      expect(dispatched).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(dispatched).toHaveLength(2);
      expect(client.disconnect).toHaveBeenCalledOnce();
    });
  });
});

describe('EmailReceiver when the pipeline recorded an error', () => {
  function errorDispatcher(dispatched: string[]): (raw: RawMessage) => Promise<Result<DispatchResult>> {
    return async (raw) => {
      dispatched.push(raw.content);
      return { ok: true as const, value: { messageId: 5, status: 'ERROR' as const }, error: null };
    };
  }

  it('leaves the email in the mailbox, marks it and does not dispatch it again', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread).mockResolvedValueOnce(listing([makeMessage({ uid: 77 })])).mockResolvedValue(listing([makeMessage({ uid: 77, held: true })]));
    const dispatched: string[] = [];
    const { logger, warnings } = makeMockLogger();
    receiver = new EmailReceiver(makeConfig({ postAction: EMAIL_POST_ACTION.DELETE }), makeClientFactory(client), logger);
    receiver.setDispatcher(errorDispatcher(dispatched));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(warnings).toEqual([]);
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(client.markRead).not.toHaveBeenCalled();
    expect(client.moveMessage).not.toHaveBeenCalled();
    expect(client.mark).toHaveBeenCalledExactlyOnceWith(77, ERROR_KEYWORD);
    expect(dispatched).toHaveLength(1);
  });

  it('a new instance, as after a redeploy, leaves an email that carries the mark alone, and says so once (#413)', async () => {
    const client = makeMockClient([makeMessage({ uid: 77, held: true })]);
    const dispatched: string[] = [];
    const { logger, warnings } = makeMockLogger();
    receiver = new EmailReceiver(makeConfig({ postAction: EMAIL_POST_ACTION.DELETE }), makeClientFactory(client), logger);
    receiver.setDispatcher(errorDispatcher(dispatched));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(dispatched).toEqual([]);
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(client.mark).not.toHaveBeenCalled();
    expect(warnings.map((w) => w.obj)).toEqual([{ emails: 1, uids: [77], folder: 'INBOX' }]);
  });

  it('sets the mark again at the next poll when it could not', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 77 })]))
      .mockResolvedValueOnce(listing([makeMessage({ uid: 77 })]))
      .mockResolvedValue(listing([makeMessage({ uid: 77, held: true })]));
    vi.mocked(client.mark).mockRejectedValueOnce(new Error('Connection lost'));
    const dispatched: string[] = [];
    receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
    receiver.setDispatcher(errorDispatcher(dispatched));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(vi.mocked(client.mark).mock.calls).toEqual([[77, ERROR_KEYWORD], [77, ERROR_KEYWORD]]);
    expect(dispatched).toHaveLength(1);
  });

  it('reads the email again once the mark is removed from it, without a redeploy', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 77 })]))
      .mockResolvedValueOnce(listing([makeMessage({ uid: 77, held: true })]))
      .mockResolvedValueOnce(listing([makeMessage({ uid: 77 })]))
      .mockResolvedValue(listing([makeMessage({ uid: 77, held: true })]));
    const dispatched: string[] = [];
    receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
    receiver.setDispatcher(errorDispatcher(dispatched));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(20_000);

    expect(dispatched).toHaveLength(2);
  });
});

describe('EmailReceiver with post-action DELETE (#413)', () => {
  async function startDeleting(client: ImapClient, outcome: Partial<DispatchResult> = {}): Promise<{ dispatched: string[]; warnings: ReturnType<typeof makeMockLogger>['warnings']; errors: ReturnType<typeof makeMockLogger>['errors'] }> {
    const { logger, warnings, errors } = makeMockLogger();
    const dispatched: string[] = [];
    receiver = new EmailReceiver(makeConfig({ postAction: EMAIL_POST_ACTION.DELETE }), makeClientFactory(client), logger);
    receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw.content); return { messageId: 1, ...outcome }; }));
    await receiver.onStart();
    return { dispatched, warnings, errors };
  }

  it('deletes no email that only its keyword says was dispatched, and says once how many it leaves', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, dispatched: true }), makeMessage({ uid: 2, dispatched: true }), makeMessage({ uid: 3 })]);
    const { dispatched, warnings } = await startDeleting(client);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(dispatched).toHaveLength(1);
    expect(vi.mocked(client.deleteMessage).mock.calls.map(([uid]) => uid)).not.toContain(1);
    expect(vi.mocked(client.deleteMessage).mock.calls.map(([uid]) => uid)).not.toContain(2);
    expect(warnings.map((w) => w.obj)).toEqual([{ emails: 2, uids: [1, 2], folder: 'INBOX' }]);
  });

  it('retries the deletion of an email it dispatched itself, which carries its keyword by then', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 4 })]))
      .mockResolvedValueOnce(listing([makeMessage({ uid: 4, dispatched: true })]))
      .mockResolvedValue(listing([]));
    vi.mocked(client.deleteMessage).mockRejectedValueOnce(new ImapRefusal('refused'));
    const { dispatched } = await startDeleting(client);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(dispatched).toHaveLength(1);
    expect(client.deleteMessage).toHaveBeenCalledTimes(2);
  });

  it('does not dispatch an email again that the server says it deleted and goes on listing', async () => {
    const client = makeMockClient([makeMessage({ uid: 5 })]);
    vi.mocked(client.mark).mockResolvedValue(false);
    const { dispatched } = await startDeleting(client);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(dispatched).toHaveLength(1);
    expect(client.deleteMessage).toHaveBeenCalledTimes(3);
  });

  it('keeps an email whose message has a failed destination, as one recorded with an error', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread).mockResolvedValueOnce(listing([makeMessage({ uid: 6 })])).mockResolvedValue(listing([makeMessage({ uid: 6, held: true })]));
    const { dispatched } = await startDeleting(client, { destinationFailed: true });

    await vi.advanceTimersByTimeAsync(15_000);

    expect(dispatched).toHaveLength(1);
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(client.mark).toHaveBeenCalledExactlyOnceWith(6, ERROR_KEYWORD);
  });

  it('deletes an email that is not valid UTF-8 as any other, and logs no error', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 7, source: Buffer.from('M\xfcller', 'latin1') })]))
      .mockResolvedValue(listing([]));
    const { errors } = await startDeleting(client);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(client.deleteMessage).toHaveBeenCalledExactlyOnceWith(7);
    expect(client.markRead).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });
});

describe('EmailReceiver and what a poll lists (#413)', () => {
  async function startWith(client: ImapClient, overrides: Partial<EmailReceiverConfig> = {}): Promise<{ dispatched: string[]; log: ReturnType<typeof makeMockLogger> }> {
    const log = makeMockLogger();
    const dispatched: string[] = [];
    receiver = new EmailReceiver(makeConfig(overrides), makeClientFactory(client), log.logger);
    receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw.content); return { messageId: 1 }; }));
    await receiver.onStart();
    return { dispatched, log };
  }

  it('does not dispatch an email again that one poll did not list, and goes on with its deletion', async () => {
    const client = makeMockClient();
    vi.mocked(client.mark).mockResolvedValue(false);
    vi.mocked(client.deleteMessage).mockRejectedValueOnce(new ImapRefusal('refused'));
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 5 })]))
      .mockResolvedValueOnce(listing([]))
      .mockResolvedValueOnce(listing([makeMessage({ uid: 5 })]))
      .mockResolvedValue(listing([]));
    const { dispatched } = await startWith(client, { postAction: EMAIL_POST_ACTION.DELETE });

    await vi.advanceTimersByTimeAsync(20_000);

    expect(dispatched).toHaveLength(1);
    expect(client.deleteMessage).toHaveBeenCalledTimes(2);
  });

  it('forgets an email that was post-processed once it is no longer listed', async () => {
    const client = makeMockClient();
    vi.mocked(client.mark).mockResolvedValue(false);
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 5 })]))
      .mockResolvedValueOnce(listing([]))
      .mockResolvedValueOnce(listing([makeMessage({ uid: 5 })]))
      .mockResolvedValue(listing([]));
    const { dispatched } = await startWith(client);

    // Marked unread by a person, in a mailbox that keeps no keyword: read again.
    await vi.advanceTimersByTimeAsync(20_000);

    expect(dispatched).toHaveLength(2);
  });

  it('a post-action the server refuses does not keep the next email from being taken', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 }), makeMessage({ uid: 2 })]);
    vi.mocked(client.markRead).mockRejectedValueOnce(new ImapRefusal('refused'));
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toHaveLength(2);
    expect(client.disconnect).not.toHaveBeenCalled();
  });

  it('a mark the server refuses does not keep the email from its post-action', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    vi.mocked(client.mark).mockRejectedValue(new ImapRefusal('refused'));
    await startWith(client);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(client.markRead).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('an email whose post-action always fails is tried after the new ones, which it would hold up', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, body: 'poison' }), makeMessage({ uid: 2, body: 'b' }), makeMessage({ uid: 3, body: 'c' })]);
    vi.mocked(client.markRead).mockImplementation(async (uid) => { if (uid === 1) throw new Error('Connection lost'); });
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dispatched).toEqual(['poison', 'b', 'c']);
  });

  it('sets the keyword of a dispatched email again when the server does not show it', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 1 })]))
      .mockResolvedValueOnce(listing([makeMessage({ uid: 1 })]))
      .mockResolvedValue(listing([makeMessage({ uid: 1, dispatched: true })]));
    vi.mocked(client.mark).mockRejectedValueOnce(new ImapRefusal('throttled'));
    vi.mocked(client.markRead).mockRejectedValue(new ImapRefusal('refused'));
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(vi.mocked(client.mark).mock.calls).toEqual([[1, DISPATCHED_KEYWORD], [1, DISPATCHED_KEYWORD]]);
    expect(dispatched).toHaveLength(1);
  });

  it('a mark that always fails does not keep an email from its post-action', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    vi.mocked(client.mark).mockRejectedValue(new Error('Connection lost'));
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dispatched).toHaveLength(1);
    expect(client.markRead).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not take an email for one it knew on an earlier connection when the server does not say that UIDs last', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread)
      .mockResolvedValueOnce(listing([makeMessage({ uid: 1, body: 'old' })], ''))
      .mockResolvedValue(listing([makeMessage({ uid: 1, body: 'new' })], ''));
    vi.mocked(client.markRead).mockRejectedValueOnce(new Error('Connection lost'));
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dispatched).toEqual(['old', 'new']);
  });

  it('says once which emails the server listed and did not answer', async () => {
    const client = makeMockClient();
    vi.mocked(client.fetchUnread).mockResolvedValue(listing([], '1', [4, 9]));
    const { log } = await startWith(client);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(log.warnings.map((w) => w.obj)).toEqual([{ emails: 2, uids: [4, 9], folder: 'INBOX' }]);
  });

  it('asks once for the subject of an email that it leaves in the folder and has said so of', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, held: true, subject: 'ORU' })]);
    const { log } = await startWith(client, { subjectFilter: 'ORU' });

    await vi.advanceTimersByTimeAsync(15_000);

    expect(client.readHead).toHaveBeenCalledExactlyOnceWith(1);
    expect(client.read).not.toHaveBeenCalled();
    expect(log.warnings).toHaveLength(1);
  });

  it('deletes an email that is not valid UTF-8 when it tries again without downloading it', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, source: Buffer.from([0x4d, 0xfc]) })]);
    vi.mocked(client.deleteMessage).mockRejectedValueOnce(new ImapRefusal('refused'));
    await startWith(client, { postAction: EMAIL_POST_ACTION.DELETE });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(client.read).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.mocked(client.deleteMessage).mock.calls).toEqual([[1], [1]]);
    expect(client.markRead).not.toHaveBeenCalled();
  });

  it('downloads no email that it only marks or leaves (#484)', async () => {
    const client = makeMockClient([
      makeMessage({ uid: 1, held: true }),
      makeMessage({ uid: 2, dispatched: true }),
      makeMessage({ uid: 3 }),
    ]);
    vi.mocked(client.markRead).mockRejectedValue(new ImapRefusal('refused'));
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(15_000);

    expect(dispatched).toHaveLength(1);
    expect(client.read.mock.calls).toEqual([[3]]);
    expect(vi.mocked(client.markRead).mock.calls).toEqual([[3], [2], [2], [3], [2], [3]]);
  });

  it('downloads an email recorded with an error once, also where the mailbox takes no keyword (#484)', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    vi.mocked(client.mark).mockResolvedValue(false);
    receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher(() => ({ messageId: 1, status: 'ERROR' })));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(client.fetchUnread).toHaveBeenCalledTimes(3);
    expect(client.read).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('dispatches an email whose keyword was removed after the listing', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, dispatched: true })]);
    client.readHead.mockResolvedValue({ uid: 1, subject: 'ORU', dispatched: false, held: false });
    client.read.mockResolvedValue(makeMessage({ uid: 1 }));
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toHaveLength(1);
  });

  it.each([EMAIL_POST_ACTION.DELETE, EMAIL_POST_ACTION.MOVE])('does not retry %s for an email that another channel recorded with an error after the listing', async (postAction) => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    const action = vi.mocked(postAction === EMAIL_POST_ACTION.DELETE ? client.deleteMessage : client.moveMessage);
    action.mockRejectedValue(new ImapRefusal('refused'));
    const { dispatched } = await startWith(client, { postAction, moveToFolder: 'Done' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(action).toHaveBeenCalledOnce();
    client.readHead.mockResolvedValue({ uid: 1, subject: 'ORU', dispatched: true, held: true });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(client.readHead).toHaveBeenCalledExactlyOnceWith(1);
    expect(action).toHaveBeenCalledOnce();
    expect(dispatched).toHaveLength(1);
  });

  it('does not download an email once it is stopped while it asks for the subject', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, subject: 'ORU' })]);
    let answer!: (head: Awaited<ReturnType<ImapClient['readHead']>>) => void;
    client.readHead.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await startWith(client, { subjectFilter: 'ORU' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.readHead).toHaveBeenCalledOnce();

    await receiver!.onStop();
    answer({ uid: 1, subject: 'ORU', dispatched: false, held: false });
    await vi.advanceTimersByTimeAsync(0);

    expect(client.read).not.toHaveBeenCalled();
  });

  it('does not dispatch an email that another channel dispatched after the listing', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    client.read.mockResolvedValue(makeMessage({ uid: 1, dispatched: true }));
    const { dispatched } = await startWith(client);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toEqual([]);
    expect(client.markRead).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('neither dispatches nor deletes an email that another channel dispatched after the listing', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    client.read.mockResolvedValue(makeMessage({ uid: 1, dispatched: true }));
    const { dispatched, log } = await startWith(client, { postAction: EMAIL_POST_ACTION.DELETE });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dispatched).toEqual([]);
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(client.markRead).not.toHaveBeenCalled();
    expect(log.warnings.map((w) => w.msg)).toEqual([expect.stringContaining('Emails not deleted')]);
  });

  it('leaves another channel\'s dispatched email alone when its own subject filter leaves it out', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, dispatched: true, subject: 'Newsletter' })]);
    await startWith(client, { subjectFilter: 'ORU', postAction: EMAIL_POST_ACTION.MARK_READ });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(client.markRead).not.toHaveBeenCalled();
    expect(client.readHead).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not download an email that the subject filter leaves out, and asks for its subject once', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, subject: 'Newsletter' })]);
    const { logger } = makeMockLogger();
    receiver = new EmailReceiver(makeConfig({ subjectFilter: 'ORU' }), makeClientFactory(client), logger);
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(client.fetchUnread).toHaveBeenCalledTimes(3);
    expect(client.readHead).toHaveBeenCalledExactlyOnceWith(1);
    expect(client.read).not.toHaveBeenCalled();
  });

  it('filters an email on a new connection to a server without UIDVALIDITY, where its UID may be another\'s', async () => {
    const first = makeMockClient();
    first.fetchUnread.mockResolvedValueOnce(listing([makeMessage({ uid: 1, subject: 'Newsletter' })], '')).mockRejectedValue(new Error('gone'));
    const second = makeMockClient();
    second.fetchUnread.mockResolvedValue(listing([makeMessage({ uid: 1, subject: 'ORU', body: 'result' })], ''));
    const dispatched: string[] = [];
    const clients = [first, second];
    receiver = new EmailReceiver(makeConfig({ subjectFilter: 'ORU' }), () => clients.shift()!, makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw.content); return { messageId: 1 }; }));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(10_000);

    expect(dispatched).toEqual(['result']);
  });

  it('says nothing of emails that the subject filter leaves out', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, held: true, subject: 'other' })]);
    const { log } = await startWith(client, { subjectFilter: 'HL7' });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(log.warnings).toEqual([]);
  });

  it('a failed destination behind an early answer holds an email only where it would be deleted', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher(() => ({ messageId: 1, destinationFailed: true })));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(client.markRead).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('a stop waits for the logout that the cycle began, and a fetch that it ended is no error', async () => {
    const client = makeMockClient();
    let fetchFails = (err: Error): void => { void err; };
    vi.mocked(client.fetchUnread).mockReturnValue(new Promise((_resolve, reject) => { fetchFails = reject; }));
    let loggedOut = (): void => undefined;
    vi.mocked(client.disconnect).mockReturnValue(new Promise((resolve) => { loggedOut = resolve; }));
    const { log } = await startWith(client);
    await vi.advanceTimersByTimeAsync(5_000);

    const first = receiver!.onStop();
    fetchFails(new Error('Connection closed'));
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    void first.then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    loggedOut();
    await first;
    expect(log.errors).toEqual([]);
    expect(client.disconnect).toHaveBeenCalledOnce();
  });

  it('a stop waits for the logout after the email in hand, which its cycle begins', async () => {
    const client = makeMockClient([makeMessage({ uid: 1 })]);
    let loggedOut = (): void => undefined;
    vi.mocked(client.disconnect).mockReturnValue(new Promise((resolve) => { loggedOut = resolve; }));
    let letGo = (): void => undefined;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
    receiver.setDispatcher(async () => { await held; return { ok: true as const, value: { messageId: 1 }, error: null }; });
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    let stopped = false;
    const stopping = receiver.onStop().then(() => { stopped = true; });
    letGo();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.markRead).toHaveBeenCalledOnce();
    expect(stopped).toBe(false);
    loggedOut();
    await stopping;
  });
});

describe('EmailReceiver and an email that cannot be read', () => {
  const bodies = ['first', 'second', 'third'].map((body, i) => makeMessage({ uid: i + 1, body }));
  let dispatched: string[];
  /** In order, whether for the head or the whole of the email. */
  let asked: number[];
  let health: (string | null)[];
  let log: ReturnType<typeof makeMockLogger>;

  /** Each client is a connection; the last one stays. The second email fails to be read for as long as `failure` says. */
  async function startWith(clients: readonly MockClient[], failure: () => Error | null, overrides: Partial<EmailReceiverConfig> = {}): Promise<void> {
    dispatched = [];
    asked = [];
    health = [];
    log = makeMockLogger();
    for (const client of clients) {
      const readHead = client.readHead.getMockImplementation()!;
      client.readHead.mockImplementation((uid) => { asked.push(uid); return readHead(uid); });
      const read = client.read.getMockImplementation()!;
      client.read.mockImplementation(async (uid) => {
        asked.push(uid);
        const failed = uid === 2 ? failure() : null;
        if (failed !== null) throw failed;
        return read(uid);
      });
    }
    let connected = 0;
    receiver = new EmailReceiver(makeConfig(overrides), () => clients[Math.min(connected++, clients.length - 1)]!, log.logger);
    receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw.content); return { messageId: 1 }; }));
    receiver.setHealthHandler((reason) => { health.push(reason?.message ?? null); });
    await receiver.onStart();
  }

  it('costs only itself when the server refuses it, and says so', async () => {
    await startWith([makeMockClient(bodies)], () => new ImapRefusal('The IMAP server did not send UID 2'));

    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toEqual(['first', 'third']);
    expect(log.warnings.map((w) => w.obj)).toEqual([{ emails: 1, uids: [2], folder: 'INBOX' }]);
    expect(health.at(-1)).toBe('The IMAP server did not send UID 2');
  });

  it('costs only itself when the server does not send its subject, and is tried again after all others', async () => {
    const client = makeMockClient(bodies);
    await startWith([client], () => null, { subjectFilter: 'Lab' });
    const readHead = client.readHead.getMockImplementation()!;
    client.readHead.mockImplementation(async (uid) => {
      const head = await readHead(uid);
      return uid === 2 ? null : head;
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(dispatched).toEqual(['first', 'third']);
    expect(log.warnings.map((w) => w.obj)).toEqual([{ emails: 1, uids: [2], folder: 'INBOX' }]);
    expect(health.at(-1)).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(health.at(-1)).toBe('The IMAP server lists UID 2 and does not send it');
    expect(asked).toEqual([1, 1, 2, 3, 3, 1, 3, 2]);
  });

  it('is failing the source when the server sends its subject and never its content', async () => {
    const client = makeMockClient([bodies[1]!]);
    await startWith([client], () => null, { subjectFilter: 'Lab' });
    client.read.mockResolvedValue(null);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(health.at(-1)).toBe('The IMAP server lists UID 2 and does not send it');
  });

  it('fails the source without a break for as long as it is there', async () => {
    await startWith([makeMockClient([bodies[1]!])], () => new ImapRefusal('refused'));
    await vi.advanceTimersByTimeAsync(5_000);
    health.length = 0;

    await vi.advanceTimersByTimeAsync(10_000);

    expect(health).toEqual(['refused', 'refused']);
  });

  it('is read after one that was dispatched before', async () => {
    const client = makeMockClient([bodies[1]!, makeMessage({ uid: 3, dispatched: true })]);
    await startWith([client], () => new Error('Connection closed'));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(asked).toEqual([2, 3, 2]);
  });

  it('is read after all others once it ended the connection', async () => {
    const lost = makeMockClient(bodies);
    const next = makeMockClient([bodies[1]!, bodies[2]!]);
    await startWith([lost, next], () => new Error('Connection closed'));

    await vi.advanceTimersByTimeAsync(5_000);
    expect(dispatched).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toEqual(['first', 'third']);
    expect(next.read.mock.calls).toEqual([[3], [2]]);
    expect(health.at(-1)).toBe('Connection closed');
    expect(log.warnings.map((w) => w.obj)).toEqual([{ emails: 1, uids: [2], folder: 'INBOX' }]);
  });

  it('is read after all others once it took too long', async () => {
    const slow = makeMockClient(bodies);
    const next = makeMockClient([bodies[1]!, bodies[2]!]);
    await startWith([slow, next], () => null);
    slow.read.mockImplementation((uid) => uid === 2 ? new Promise(() => undefined) : Promise.resolve(bodies[uid - 1]!));

    await vi.advanceTimersByTimeAsync(5_000 + 30_000 + 5_000);

    expect(dispatched).toEqual(['first', 'third', 'second']);
  });

  it('keeps no other that failed once from its next try', async () => {
    const client = makeMockClient(bodies.slice(1));
    let thirdFails = true;
    await startWith([client], () => new Error('Connection closed'));
    const read = client.read.getMockImplementation()!;
    client.read.mockImplementation(async (uid) => {
      if (uid !== 3 || !thirdFails) return read(uid);
      thirdFails = false;
      throw new Error('Connection closed');
    });

    await vi.advanceTimersByTimeAsync(15_000);

    expect(client.read.mock.calls).toEqual([[2], [3], [2]]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(dispatched).toEqual(['third']);
  });

  it('is failing the source when the server lists it a second time and does not send it', async () => {
    const client = makeMockClient();
    client.fetchUnread.mockResolvedValue(listing([], '1', [4]));
    await startWith([client], () => null);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(health.at(-1)).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(health.at(-1)).toBe('The IMAP server lists UID 4 and does not send it');
  });

  it('is not said of one whose reading a stop cut short', async () => {
    const client = makeMockClient(bodies);
    let cut: (reason: Error) => void = () => undefined;
    await startWith([client], () => null);
    client.read.mockReturnValue(new Promise((_resolve, reject) => { cut = reject; }));
    vi.mocked(client.disconnect).mockImplementation(async () => { cut(new Error('Connection closed')); });
    await vi.advanceTimersByTimeAsync(5_000);

    await receiver!.onStop();

    expect(log.warnings).toEqual([]);
  });

  it('gets its next try although another ends every poll with its post-action', async () => {
    const client = makeMockClient([bodies[1]!, makeMessage({ uid: 3, dispatched: true })]);
    let failure: Error | null = new Error('Connection closed');
    await startWith([client], () => failure);
    vi.mocked(client.markRead).mockRejectedValue(new Error('Connection closed'));
    await vi.advanceTimersByTimeAsync(5_000);
    failure = null;

    await vi.advanceTimersByTimeAsync(10_000);

    expect(asked).toEqual([2, 3, 2]);
    expect(dispatched).toEqual(['second']);
  });

  it('is still known to have failed after a stop cut its next try short', async () => {
    const client = makeMockClient([bodies[1]!]);
    let cut: (reason: Error) => void = () => undefined;
    await startWith([client], () => new ImapRefusal('refused'));
    await vi.advanceTimersByTimeAsync(5_000);
    client.read.mockReturnValueOnce(new Promise((_resolve, reject) => { cut = reject; }));
    vi.mocked(client.disconnect).mockImplementation(async () => { cut(new Error('Connection closed')); });
    await vi.advanceTimersByTimeAsync(5_000);
    await receiver!.onStop();
    health.length = 0;

    await receiver!.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(health.filter((reason) => reason === null)).toEqual([]);
    expect(health.at(-1)).toBe('refused');
  });

  it('is dispatched, and the source is well again, once it can be read', async () => {
    let failure: Error | null = new ImapRefusal('refused');
    await startWith([makeMockClient([bodies[1]!])], () => failure);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(health.at(-1)).toBe('refused');

    failure = null;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toEqual(['second']);
    expect(health.at(-1)).toBeNull();
  });

  it('is not failing the source any more once it is gone from the folder', async () => {
    const client = makeMockClient(bodies);
    client.fetchUnread.mockResolvedValueOnce(listing([bodies[1]!])).mockResolvedValue(listing([]));
    await startWith([client], () => new ImapRefusal('refused'));
    await vi.advanceTimersByTimeAsync(5_000);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(health.at(-1)).toBeNull();
  });
});

describe('EmailReceiver when the mailbox was made anew (#413)', () => {
  // A UID means nothing under another UIDVALIDITY.
  it('does not take a new email for the one whose post-action failed', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, body: 'old' })]);
    vi.mocked(client.deleteMessage).mockRejectedValueOnce(new ImapRefusal('refused'));
    const dispatched: string[] = [];
    receiver = new EmailReceiver(makeConfig({ postAction: EMAIL_POST_ACTION.DELETE }), makeClientFactory(client), makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(raw.content); return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    vi.mocked(client.fetchUnread).mockResolvedValueOnce(listing([makeMessage({ uid: 1, body: 'new' })], '2')).mockResolvedValue(listing([], '2'));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toEqual(['old', 'new']);
  });

  it('does not take a new email for the one that was recorded with an error', async () => {
    const client = makeMockClient([makeMessage({ uid: 1, body: 'old' })]);
    const dispatched: string[] = [];
    receiver = new EmailReceiver(makeConfig(), makeClientFactory(client), makeMockLogger().logger);
    receiver.setDispatcher(makeDispatcher((raw) => {
      dispatched.push(raw.content);
      return { messageId: 1, status: raw.content === 'old' ? 'ERROR' : 'PROCESSED' };
    }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    vi.mocked(client.fetchUnread).mockResolvedValueOnce(listing([makeMessage({ uid: 1, body: 'new' })], '2')).mockResolvedValue(listing([], '2'));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatched).toEqual(['old', 'new']);
  });
});
