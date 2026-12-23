// An EMAIL source over POP3 (#172), by its own client against a POP3 server in this process.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { startPop3Server, type Pop3Server } from '../../__fixtures__/starttls-server.js';
import { makeMockLogger, type MockLogger } from '../../__fixtures__/mock-logger.js';
import type { DispatchResult, RawMessage } from '../../base.js';
import type { Result } from '@galvanigraph/core-util';
import { UNIT_WAIT } from '../../../../test-limits.js';
import { Pop3Receiver, REMOVE_AFTER_MS } from '../pop3-receiver.js';

const email = (subject: string, body = 'MSH|'): string => `Subject: ${subject}\r\nFrom: Lab <lab@example.com>\r\nTo: mirth@example.com\r\n\r\n${body}\r\n`;

const RECORDED: Result<DispatchResult> = { ok: true, value: { messageId: 1 }, error: null };
const FAILED: Result<DispatchResult> = { ok: false, value: null, error: { name: 'Error', message: 'the store is away' } as never };

let server: Pop3Server | null = null;
let sources: Pop3Receiver[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const source of sources) await source.onHalt();
  await server?.close();
  sources = [];
  server = null;
});

interface Started {
  readonly source: Pop3Receiver;
  readonly taken: RawMessage[];
  readonly health: () => string | null | undefined;
  readonly log: MockLogger;
}

async function start(answer: (raw: RawMessage) => Promise<Result<DispatchResult>> | Result<DispatchResult> = () => RECORDED, settings: { readonly subjectFilter?: string; readonly password?: string } = {}): Promise<Started> {
  const log = makeMockLogger();
  const source = new Pop3Receiver({
    host: '127.0.0.1', port: server!.port, secure: false, requireTLS: false, username: 'lab', password: 'secret', pollingIntervalMs: 20, subjectFilter: '', ...settings,
  }, undefined, log.logger);
  sources.push(source);
  const taken: RawMessage[] = [];
  let health: string | null | undefined;
  source.setHealthHandler((err) => { health = err === null ? null : err.message; });
  source.setDispatcher(async (raw) => { taken.push(raw); return answer(raw); });
  expect((await source.onDeploy()).ok).toBe(true);
  expect((await source.onStart()).ok).toBe(true);
  return { source, taken, health: () => health, log };
}

const subjects = (taken: readonly RawMessage[]): readonly unknown[] => taken.map(({ sourceMap }) => sourceMap?.['subject']);
/** Long enough for a poll that would do the wrong thing: this many sessions begun and ended after now. */
async function polls(count: number): Promise<void> {
  const from = server!.sessions();
  await vi.waitFor(() => { expect(server!.sessions()).toBeGreaterThan(from + count); }, UNIT_WAIT);
}

describe('an EMAIL source over POP3', () => {
  it('sends each email once, byte for byte, and removes it', async () => {
    const latin1 = email('two', 'M\u00fcller\r\n.\r\n..dots\r\nlast');
    server = await startPop3Server({ emails: [['a', email('one', '')], ['b', latin1]] });
    const { taken } = await start();

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);
    await polls(2);

    expect(taken).toHaveLength(2);
    expect(taken[0]).toEqual({
      content: email('one', ''),
      sourceMap: { subject: 'one', from: 'lab@example.com', to: 'mirth@example.com', date: '', attachmentCount: 0, charset: 'utf-8' },
    });
    expect(taken[1]?.sourceMap?.['charset']).toBe('latin1');
    expect(taken[1]?.content).toBe(latin1);
  });

  it('keeps an email that was not dispatched, and tries it again', async () => {
    server = await startPop3Server({ emails: [['a', email('one')], ['b', email('two')]] });
    const answers = [FAILED];
    const { taken } = await start(() => answers.shift() ?? RECORDED);

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);
    expect(subjects(taken)).toEqual(['one', 'two', 'one']);
  });

  it.each([
    ['recorded with an error', { messageId: 1, status: 'ERROR', errorMessage: 'no segment' }],
    ['whose destination failed', { messageId: 1, destinationFailed: true }],
  ])('leaves an email %s on the server and does not dispatch it again', async (_what, value) => {
    server = await startPop3Server({ emails: [['a', email('one')], ['b', email('two')]] });
    const { taken } = await start((raw) => (raw.sourceMap?.['subject'] === 'one' ? { ok: true, value: value as DispatchResult, error: null } : RECORDED));

    await vi.waitFor(() => { expect(server!.left()).toEqual(['a']); }, UNIT_WAIT);
    await polls(2);

    expect(subjects(taken)).toEqual(['one', 'two']);
  });

  it('tries only the removal again when the connection is lost before the server removed an email', async () => {
    let drops = 1;
    server = await startPop3Server({ emails: [['a', email('one')]], instead: (line) => (line === 'QUIT' && server!.marked() > 0 && drops-- > 0 ? null : undefined) });
    const { taken, log } = await start();

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);

    expect(taken).toHaveLength(1);
    expect(log.errors.map(({ msg }) => msg)).toEqual(['Email poll failed; will connect again']);
  });

  it.each(['DELE', 'QUIT'])('tries only the removal again when the server refuses %s', async (command) => {
    let refusals = 1;
    server = await startPop3Server({
      emails: [['a', email('one')]],
      instead: (line) => (line.startsWith(command) && (command === 'DELE' || server!.marked() > 0) && refusals-- > 0 ? '-ERR not now\r\n' : undefined),
    });
    const { taken, log } = await start();

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);

    expect(taken).toHaveLength(1);
    expect(log.errors).toEqual([{ obj: expect.objectContaining({ errMsg: expect.stringContaining('not now') }), msg: expect.stringContaining('retry only the removal') }]);
  });

  it('dispatches another email that has the id of one it dispatched, and removes a second copy without', async () => {
    server = await startPop3Server({ emails: [['1', email('one')], ['1', email('one')], ['1', email('other')]] });
    const { taken } = await start();

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);

    expect(subjects(taken)).toEqual(['one', 'other']);
  });

  it.each([
    ['listed beside it', [['1', email('HL7 one')], ['1', email('Lunch')]], []],
    ['that came after it was removed', [['1', email('HL7 one')]], [['1', email('Lunch')]]],
  ] as const)('leaves an email to the subject filter although its id is that of one it dispatched, %s', async (_what, emails, later) => {
    server = await startPop3Server({ emails });
    const { taken } = await start(undefined, { subjectFilter: 'hl7' });
    await vi.waitFor(() => { expect(server!.left()).toHaveLength(emails.length - 1); }, UNIT_WAIT);
    server.deliver(later);
    await polls(3);

    expect(subjects(taken)).toEqual(['HL7 one']);
    expect(server.left()).toEqual(['1']);
  });

  it('dispatches an email with the id of one that the subject filter left out, beside it or after it', async () => {
    server = await startPop3Server({ emails: [['1', email('Lunch')], ['1', email('HL7 one')]] });
    const { taken } = await start(undefined, { subjectFilter: 'hl7' });
    await vi.waitFor(() => { expect(subjects(taken)).toEqual(['HL7 one']); }, UNIT_WAIT);
    await vi.waitFor(() => { expect(server!.left()).toEqual(['1']); }, UNIT_WAIT);
    await polls(2);
    server.empty();
    await polls(2);
    server.deliver([['1', email('HL7 two')]]);

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);
    expect(subjects(taken)).toEqual(['HL7 one', 'HL7 two']);
  });

  it('dispatches an email with the id of one it left there after an error, beside it or after it, and not that one again', async () => {
    const bad = ['1', email('bad')] as const;
    server = await startPop3Server({ emails: [bad, ['1', email('two')]] });
    const { taken } = await start((raw) => (raw.sourceMap?.['subject'] === 'bad' ? { ok: true, value: { messageId: 1, status: 'ERROR' } as DispatchResult, error: null } : RECORDED));
    await vi.waitFor(() => { expect(subjects(taken)).toEqual(['bad', 'two']); }, UNIT_WAIT);
    await polls(2);
    expect(server.left()).toEqual(['1']);

    server.empty();
    await polls(2);
    server.deliver([bad]);
    await polls(3);
    const read = server.heard.filter(({ line }) => line === 'RETR 1').length;
    await polls(3);
    expect(server.heard.filter(({ line }) => line === 'RETR 1')).toHaveLength(read);
    expect(subjects(taken)).toEqual(['bad', 'two']);

    server.empty();
    await polls(2);
    server.deliver([['1', email('three')]]);
    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);
    expect(subjects(taken)).toEqual(['bad', 'two', 'three']);
  });

  it.each([['', 'RETR'], ['hl7', 'TOP and RETR']])('takes no email that the server sends without content (filter "%s", %s)', async (subjectFilter) => {
    server = await startPop3Server({ emails: [['a', email('HL7')]], instead: (line) => (/^(TOP|RETR)/.test(line) ? '+OK\r\n.\r\n' : undefined) });
    const { taken, health } = await start(undefined, { subjectFilter });

    await vi.waitFor(() => { expect(health()).toMatch(/email 1 without content/); }, UNIT_WAIT);
    await polls(2);
    expect(taken).toEqual([]);
    expect(server.left()).toEqual(['a']);
  });

  it('reads the whole email for its subject when the server sends its header without content', async () => {
    server = await startPop3Server({ emails: [['a', email('HL7')]], instead: (line) => (line.startsWith('TOP') ? '+OK\r\n.\r\n' : undefined) });
    const { taken } = await start(undefined, { subjectFilter: 'hl7' });

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);
    expect(subjects(taken)).toEqual(['HL7']);
  });

  it.each([
    ['the connection is lost at QUIT', 'QUIT', null],
    ['the server refuses QUIT', 'QUIT', '-ERR not now\r\n'],
    ['the server refuses DELE', 'DELE', '-ERR not now\r\n'],
  ])('says that a redeploy sends an email again when %s during a stop', async (_what, command, answer) => {
    server = await startPop3Server({ emails: [['a', email('one')]], instead: (line) => (line.startsWith(command) && (command === 'DELE' || server!.marked() > 0) ? answer : undefined) });
    let letGo = (): void => undefined;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    const { source, taken, log } = await start(async () => { await held; return RECORDED; });
    await vi.waitFor(() => { expect(taken).toHaveLength(1); }, UNIT_WAIT);

    const stopping = source.onStop();
    letGo();
    expect((await stopping).ok).toBe(true);

    expect(log.errors.map(({ msg }) => msg)).toEqual([expect.stringMatching(/a redeploy or a restart of the server sends them again/)]);
  });

  it('reads only the header of an email that the subject filter leaves out, and that once', async () => {
    server = await startPop3Server({ emails: [['a', email('Lunch')], ['b', email('HL7 result')]] });
    const { taken } = await start(undefined, { subjectFilter: 'hl7' });

    await vi.waitFor(() => { expect(server!.left()).toEqual(['a']); }, UNIT_WAIT);
    await polls(2);

    expect(subjects(taken)).toEqual(['HL7 result']);
    const said = server.heard.map(({ line }) => line).filter((line) => /^(TOP|RETR) 1/.test(line));
    expect(said).toEqual(['TOP 1 0']);
  });

  it('reads the whole email for its subject from a server without TOP', async () => {
    server = await startPop3Server({ emails: [['a', email('HL7 result')]], instead: (line) => (line.startsWith('TOP') ? '-ERR unknown command\r\n' : undefined) });
    const { taken } = await start(undefined, { subjectFilter: 'hl7' });

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);
    expect(subjects(taken)).toEqual(['HL7 result']);
  });

  it('reads the emails behind one that the server refuses to send, and says that it is failing', async () => {
    server = await startPop3Server({ emails: [['a', email('one')], ['b', email('two')]], instead: (line) => (line === 'RETR 1' ? '-ERR damaged\r\n' : undefined) });
    const { taken, health, log } = await start();

    await vi.waitFor(() => { expect(server!.left()).toEqual(['a']); }, UNIT_WAIT);
    await vi.waitFor(() => { expect(health()).toMatch(/damaged/); }, UNIT_WAIT);
    await polls(2);

    expect(subjects(taken)).toEqual(['two']);
    expect(log.warnings).toEqual([{ obj: { emails: 1, ids: ['a'] }, msg: expect.stringContaining('could not be read') }]);
  });

  it('removes the others although one email ends the connection at every poll', async () => {
    server = await startPop3Server({ emails: [['a', email('one')], ['b', email('two')], ['c', email('three')]], instead: (line) => (line.startsWith('RETR') && server!.left()[Number(line.slice(5)) - 1] === 'b' ? null : undefined) });
    const { taken, health } = await start();

    await vi.waitFor(() => { expect(server!.left()).toEqual(['b']); }, UNIT_WAIT);
    await vi.waitFor(() => { expect(health()).toMatch(/closed the connection/); }, UNIT_WAIT);

    expect(subjects(taken)).toEqual(['one', 'three']);
  });

  it('has the server remove what it dispatched after a minute, and goes on', async () => {
    server = await startPop3Server({ emails: [['a', email('one')], ['b', email('two')]] });
    const leftAt: (readonly string[])[] = [];
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await start(() => { leftAt.push(server!.left()); now += REMOVE_AFTER_MS; return RECORDED; });

    await vi.waitFor(() => { expect(server!.left()).toEqual([]); }, UNIT_WAIT);

    expect(leftAt).toEqual([['a', 'b'], ['b']]);
  });

  it('a stop waits for the email in hand and its removal, and takes no more', async () => {
    server = await startPop3Server({ emails: [['a', email('one')], ['b', email('two')]] });
    let letGo = (): void => undefined;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    const { source, taken } = await start(async () => { await held; return RECORDED; });
    await vi.waitFor(() => { expect(taken).toHaveLength(1); }, UNIT_WAIT);

    const stopping = source.onStop();
    letGo();
    expect((await stopping).ok).toBe(true);

    expect(server.left()).toEqual(['b']);
    expect(taken).toHaveLength(1);
  });

  it('a halt does not wait, ends the wait of a stop, and the email in hand is still removed', async () => {
    server = await startPop3Server({ emails: [['a', email('one')], ['b', email('two')]] });
    let letGo = (): void => undefined;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    const { source, taken } = await start(async () => { await held; return RECORDED; });
    await vi.waitFor(() => { expect(taken).toHaveLength(1); }, UNIT_WAIT);

    const stopping = source.onStop();
    expect((await source.onHalt()).ok).toBe(true);
    expect((await stopping).ok).toBe(true);
    expect(server.left()).toEqual(['a', 'b']);
    letGo();

    await vi.waitFor(() => { expect(server!.left()).toEqual(['b']); }, UNIT_WAIT);
    expect(taken).toHaveLength(1);
  });

  it('a stop ends an idle connection at once', async () => {
    server = await startPop3Server({ emails: [], instead: (line) => (line === 'UIDL' ? '' : undefined) });
    const { source } = await start();
    await vi.waitFor(() => { expect(server!.heard.at(-1)?.line).toBe('UIDL'); }, UNIT_WAIT);

    const from = performance.now();
    expect((await source.onStop()).ok).toBe(true);
    // The answer it waits for has a limit of 30 seconds.
    expect(performance.now() - from).toBeLessThan(15_000);
  });

  it.each([
    ['', undefined, /refused the sign-in: \[AUTH\] invalid login$/],
    [', though the server repeats it', (line: string) => (line.startsWith('PASS') ? `-ERR bad command: ${line}\r\n` : undefined), /refused the sign-in: bad command: PASS \[password\]$/],
  ])('says at the start why it cannot sign in, without the password%s', async (_what, instead, said) => {
    server = await startPop3Server({ emails: [], ...(instead ? { instead } : {}) });
    const { health, log } = await start(undefined, { password: 'wrong-one' });

    await vi.waitFor(() => { expect(health()).toMatch(said); }, UNIT_WAIT);
    expect(JSON.stringify([health(), log.errors])).not.toContain('wrong-one');
  });

  it('refuses a server that gives its emails no lasting ids', async () => {
    server = await startPop3Server({ emails: [['a', email('one')]], instead: (line) => (line === 'UIDL' ? '-ERR unknown command\r\n' : undefined) });
    const { health, taken } = await start();

    await vi.waitFor(() => { expect(health()).toMatch(/UIDL/); }, UNIT_WAIT);
    expect(taken).toEqual([]);
  });

  it('refuses to start without a dispatcher', async () => {
    const source = new Pop3Receiver({ host: 'h', port: 1, secure: false, requireTLS: false, username: 'u', password: 'p', pollingIntervalMs: 1_000, subjectFilter: '' });
    expect((await source.onStart()).ok).toBe(false);
    expect((await source.onUndeploy()).ok).toBe(true);
  });
});
