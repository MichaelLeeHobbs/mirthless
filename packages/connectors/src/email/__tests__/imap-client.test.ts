import { describe, it, expect, vi, type Mock } from 'vitest';
import { DISPATCHED_KEYWORD, ERROR_KEYWORD, ImapRefusal, wrapImapFlow, type ImapFlowFetchMessage, type ImapFlowInstance } from '../imap-client.js';

interface FakeFlow {
  readonly flow: ImapFlowInstance;
  readonly ranges: readonly string[];
  readonly queries: readonly Record<string, unknown>[];
  readonly messageDelete: Mock;
  readonly messageMove: Mock;
  readonly messageFlagsAdd: Mock;
}

function fakeFlow(
  capabilities: readonly string[] = ['UIDPLUS', 'MOVE'],
  rows: readonly ImapFlowFetchMessage[] = [],
  uids: unknown = rows.map((row) => row.uid),
): FakeFlow {
  const ranges: string[] = [];
  const queries: Record<string, unknown>[] = [];
  const messageDelete = vi.fn().mockResolvedValue(true);
  const messageMove = vi.fn().mockResolvedValue({ path: 'INBOX' });
  const messageFlagsAdd = vi.fn().mockResolvedValue(true);
  const flow: ImapFlowInstance = {
    connect: async () => undefined,
    on: () => undefined,
    getMailboxLock: async () => ({ release: () => undefined }),
    search: async () => uids,
    async *fetch(range, query) { ranges.push(range); queries.push(query); yield* rows; },
    messageFlagsAdd,
    messageMove,
    messageDelete,
    capabilities: new Map(capabilities.map((name) => [name, true])),
    mailbox: { uidValidity: 17n },
    usable: true,
    logout: async () => undefined,
    close: () => undefined,
  };
  return { flow, ranges, queries, messageDelete, messageMove, messageFlagsAdd };
}

const ROW = { uid: 4, source: Buffer.from('Subject: ORU\r\n\r\nraw'), flags: new Set<string>() };

describe('the IMAP client\'s deletion', () => {
  it('removes the one email, by its UID', async () => {
    const { flow, messageDelete } = fakeFlow();
    await wrapImapFlow(flow).deleteMessage(4);
    expect(messageDelete).toHaveBeenCalledExactlyOnceWith('4', { uid: true });
  });

  it('refuses before it flags anything when the server can only remove all flagged emails', async () => {
    const { flow, messageDelete, messageFlagsAdd } = fakeFlow(['MOVE']);
    await expect(wrapImapFlow(flow).deleteMessage(4)).rejects.toThrow(ImapRefusal);
    expect(messageDelete).not.toHaveBeenCalled();
    expect(messageFlagsAdd).not.toHaveBeenCalled();
  });

  it.each([[false], [undefined]])('is refused when imapflow answers %s', async (answer) => {
    const { flow, messageDelete } = fakeFlow();
    messageDelete.mockResolvedValue(answer);
    await expect(wrapImapFlow(flow).deleteMessage(4)).rejects.toThrow(ImapRefusal);
  });

  // imapflow answers false for a command it was running when the connection went.
  it.each([
    ['is gone', { usable: false }],
    ['has no folder open any more', { mailbox: false as const }],
    ['is being closed by the server', { byeReason: 'shutting down' }],
  ])('is no refusal when the connection %s', async (_what, state) => {
    const { flow, messageDelete } = fakeFlow();
    messageDelete.mockResolvedValue(false);
    const failure: unknown = await wrapImapFlow({ ...flow, ...state }).deleteMessage(4).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ImapRefusal);
  });

  it.each([{ usable: false }, { mailbox: false as const }, { byeReason: 'shutting down' }])('nor is it for a flag (%o)', async (state) => {
    const { flow, messageFlagsAdd } = fakeFlow();
    messageFlagsAdd.mockResolvedValue(false);
    const failure: unknown = await wrapImapFlow({ ...flow, ...state }).markRead(4).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ImapRefusal);
  });

  it.each(['deleteMessage', 'moveMessage'] as const)('%s is refused when the server does not say that UIDs last', async (action) => {
    const { flow, messageDelete, messageMove } = fakeFlow();
    await expect(wrapImapFlow({ ...flow, mailbox: {} })[action](4, 'Done')).rejects.toThrow(ImapRefusal);
    expect(messageDelete).not.toHaveBeenCalled();
    expect(messageMove).not.toHaveBeenCalled();
  });
});

describe('the IMAP client\'s move', () => {
  it.each([[['MOVE']], [['UIDPLUS']]])('moves the one email, by its UID, with %s', async (capabilities) => {
    const { flow, messageMove } = fakeFlow(capabilities);
    await wrapImapFlow(flow).moveMessage(4, 'Done');
    expect(messageMove).toHaveBeenCalledExactlyOnceWith('4', 'Done', { uid: true });
  });

  it('refuses when imapflow would copy the email and then remove all flagged ones', async () => {
    const { flow, messageMove } = fakeFlow([]);
    await expect(wrapImapFlow(flow).moveMessage(4, 'Done')).rejects.toThrow(ImapRefusal);
    expect(messageMove).not.toHaveBeenCalled();
  });
});

describe('the IMAP client\'s fetch', () => {
  it('lists the unread emails with their marks and the folder\'s UIDVALIDITY', async () => {
    const { flow } = fakeFlow([], [ROW, { uid: 5, flags: new Set([DISPATCHED_KEYWORD]) }, { uid: 6, flags: new Set([ERROR_KEYWORD]) }]);
    expect(await wrapImapFlow(flow).listUnread('INBOX')).toEqual({
      uidValidity: '17',
      emails: [{ uid: 4, dispatched: false, held: false }, { uid: 5, dispatched: true, held: false }, { uid: 6, dispatched: false, held: true }],
    });
  });

  it('lists an email whose marks the server does not say', async () => {
    const { flow } = fakeFlow([], [], [4]);
    expect((await wrapImapFlow(flow).listUnread('INBOX')).emails).toEqual([{ uid: 4, dispatched: false, held: false }]);
  });

  it('reads one email, and asks for no more than its bytes and marks', async () => {
    const { flow, ranges, queries } = fakeFlow([], [ROW]);
    expect(await wrapImapFlow(flow).read(4)).toMatchObject({ uid: 4, subject: 'ORU', source: ROW.source, dispatched: false, held: false });
    expect(ranges).toEqual(['4']);
    expect(queries).toEqual([{ source: true, uid: true, flags: true }]);
  });

  it.each([
    ['only its flags', { uid: 4, flags: new Set(['\\Seen']) }],
    ['no flags', { ...ROW, flags: undefined }],
    ['no source', { ...ROW, source: undefined }],
    ['an empty source', { ...ROW, source: Buffer.alloc(0) }],
  ] as ReadonlyArray<readonly [string, ImapFlowFetchMessage]>)('takes a row with %s for no email', async (_what, row) => {
    const { flow } = fakeFlow([], [row]);
    expect(await wrapImapFlow(flow).read(4)).toBeNull();
  });

  it('takes no other email for the one it reads', async () => {
    const { flow } = fakeFlow([], [ROW, { ...ROW, uid: 5 }]);
    expect(await wrapImapFlow(flow).read(4)).toMatchObject({ uid: 4 });
    expect((await wrapImapFlow(fakeFlow([], [ROW, { ...ROW, uid: 5 }], [4]).flow).listUnread('INBOX')).emails).toHaveLength(1);
  });

  it('keeps an email it has read when a change of its flags comes after it', async () => {
    const { flow } = fakeFlow([], [ROW, { uid: 4, flags: new Set(['\\Seen']) }]);
    expect(await wrapImapFlow(flow).read(4)).toMatchObject({ subject: 'ORU' });
  });

  const failingWith = (err: Error): ImapFlowInstance => ({ ...fakeFlow().flow, async *fetch(): AsyncGenerator<ImapFlowFetchMessage> { yield* []; throw err; } });

  it.each(['NO', 'BAD'])('says that the server refused an email it answers %s for', async (responseStatus) => {
    const reading = wrapImapFlow(failingWith(Object.assign(new Error('Command failed'), { responseStatus }))).read(4);
    await expect(reading).rejects.toThrow(ImapRefusal);
    await expect(reading).rejects.toThrow('did not send UID 4: Command failed');
  });

  it('gives the server\'s own reason for a refusal', async () => {
    const refusal = Object.assign(new Error('Command failed'), { responseStatus: 'NO', responseText: 'Message is corrupt' });
    await expect(wrapImapFlow(failingWith(refusal)).read(4)).rejects.toThrow('did not send UID 4: Message is corrupt');
  });

  it('does not take a limit on all commands for a refusal of the email', async () => {
    const throttled = Object.assign(new Error('Too many requests'), { responseStatus: 'BAD', code: 'ETHROTTLE' });
    await expect(wrapImapFlow(failingWith(throttled)).read(4)).rejects.toBe(throttled);
  });

  it('does not take an answer that ends the connection for a refusal', async () => {
    const tooLong = Object.assign(new Error('Response has more than 1000000 tokens'), { code: 'TooManyTokens' });
    await expect(wrapImapFlow(failingWith(tooLong)).read(4)).rejects.toBe(tooLong);
  });

  it('fails, and is no empty folder, when the server refuses the search', async () => {
    const { flow } = fakeFlow([], [ROW], false);
    await expect(wrapImapFlow(flow).listUnread('INBOX')).rejects.toThrow('did not answer the search');
  });

  it('asks for many emails in commands of a length a server takes', async () => {
    const { flow, ranges } = fakeFlow([], [], Array.from({ length: 450 }, (_, i) => i + 1));
    await wrapImapFlow(flow).listUnread('INBOX');
    expect(ranges.map((range) => range.split(',').length)).toEqual([200, 200, 50]);
  });

  it('fails when the folder is not open', async () => {
    const { flow } = fakeFlow();
    await expect(wrapImapFlow({ ...flow, mailbox: false }).listUnread('INBOX')).rejects.toThrow('"INBOX" is not open');
  });
});

describe('the IMAP client\'s keyword', () => {
  const withPermanentFlags = (flow: ImapFlowInstance, permanentFlags?: ReadonlySet<string>): ImapFlowInstance =>
    ({ ...flow, mailbox: { uidValidity: 17n, ...(permanentFlags ? { permanentFlags } : {}) } });

  it.each([
    ['takes any', new Set(['\\*'])],
    ['lists it', new Set(['$GalvaniGraphError'])],
    ['does not say', undefined],
  ])('is set when the mailbox %s', async (_what, permanentFlags) => {
    const { flow, messageFlagsAdd } = fakeFlow();
    expect(await wrapImapFlow(withPermanentFlags(flow, permanentFlags)).mark(4, '$GalvaniGraphError')).toBe(true);
    expect(messageFlagsAdd).toHaveBeenCalledExactlyOnceWith('4', ['$GalvaniGraphError'], { uid: true });
  });

  it('is not set, and said to be refused, when the mailbox takes none', async () => {
    const { flow, messageFlagsAdd } = fakeFlow();
    expect(await wrapImapFlow(withPermanentFlags(flow, new Set(['\\Seen']))).mark(4, '$GalvaniGraphError')).toBe(false);
    expect(messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('fails when the server does not set it, which imapflow answers as a mailbox that takes none', async () => {
    const { flow, messageFlagsAdd } = fakeFlow();
    messageFlagsAdd.mockResolvedValue(false);
    await expect(wrapImapFlow(flow).mark(4, '$GalvaniGraphError')).rejects.toThrow(ImapRefusal);
  });
});

describe('a folder without UIDVALIDITY', () => {
  it('is read', async () => {
    const { flow } = fakeFlow([], [ROW]);
    expect((await wrapImapFlow({ ...flow, mailbox: {} }).listUnread('INBOX')).emails).toHaveLength(1);
  });
});
