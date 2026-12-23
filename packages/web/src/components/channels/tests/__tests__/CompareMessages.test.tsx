// The comparison of stored messages on the Tests tab (#345, D-607).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import type { ChannelReplay, ChannelTestResult, ReplayedMessage, ReplayedMessageDetail, ReplayVerdict } from '@galvanigraph/core-models';
import { lightTheme } from '../../../../styles/theme.js';
import type { TestedChannel } from '../tested-channel.js';
import { CompareMessages } from '../CompareMessages.js';

vi.mock('../../../editors/TextEditor.js', () => ({ TextEditor: ({ label, value }: { label: string; value: string }) => <textarea aria-label={label} value={value} readOnly /> }));
vi.mock('../../../editors/CodeDiffEditor.js', () => ({
  CodeDiffEditor: ({ label, original, modified }: { label: string; original: string; modified: string }) => <p aria-label={label}>{original} / {modified}</p>,
}));

const CHANNEL: TestedChannel = {
  id: 'c1', revision: 2, version: 'SAVED', isHl7: false, writeRefusal: '', runRefusal: '', replayRefusal: '',
  destinations: [{ metaDataId: 1, name: 'To the lab' }],
};
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });
const AT = '2026-12-01T10:00:00.000Z';
const message = (messageId: number, verdict: ReplayVerdict, more: Partial<ReplayedMessage> = {}): ReplayedMessage => (
  { messageId, receivedAt: AT, verdict, reasons: [], differences: [], asStored: true, durationMs: 1, ...more }
);
const replay = (messages: readonly ReplayedMessage[], more: Partial<ChannelReplay> = {}): ChannelReplay => ({ deployedRevision: 1, savedRevision: 2, settingsChanged: [], messages, ...more });
const result = (content: string, more: Partial<ChannelTestResult> = {}): ChannelTestResult => ({
  outcome: 'PROCESSED', error: null, reply: null, destinations: [{ metaDataId: 1, name: 'To the lab', status: 'SENT', content, variables: {}, response: null, error: null }],
  metadata: {}, calls: [], logs: [], missing: { calls: [], answers: [], configuration: [] }, timeZone: 'UTC', durationMs: 5, ...more,
});
const DIFFERS = message(41, 'DIFFERS', { differences: [{ metaDataId: 1, what: 'content' }] });

let answer: (path: string, body: unknown, signal: AbortSignal) => unknown;
let asked: Array<{ readonly path: string; readonly body: unknown }>;

function open(channel: TestedChannel = CHANNEL): ReturnType<typeof render> {
  return render(<QueryClientProvider client={new QueryClient()}><ThemeProvider theme={THEME}><CompareMessages channel={channel} /></ThemeProvider></QueryClientProvider>);
}
async function compare(given: ChannelReplay): Promise<void> {
  answer = () => given;
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  await screen.findByRole('button', { name: 'Compare' });
}
/** The first: each chip of the table is one too. */
const status = (): string => screen.getAllByRole('status')[0]?.textContent ?? '';
async function openMessage(detail: Partial<ReplayedMessageDetail>): Promise<HTMLElement> {
  await compare(replay([DIFFERS]));
  answer = () => ({ ...replay([]), message: DIFFERS, differences: [], deployed: result('old'), saved: result('new'), ...detail });
  fireEvent.click(screen.getByRole('button', { name: 'Message 41' }));
  await screen.findByText(/^Received/, { selector: 'p' });
  return screen.getByRole('dialog', { name: 'Message 41, deployed and saved' });
}

beforeEach(() => {
  asked = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const [path, body] = [input.replace('/api/v1/channels/c1', ''), JSON.parse(init.body as string) as unknown];
    asked.push({ path, body });
    const data = await answer(path, body, init.signal!);
    return data instanceof Response ? data : Response.json({ success: true, data });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('a comparison of the last messages', () => {
  it('counts what came out the same, and lists only the others', async () => {
    await compare(replay([message(42, 'SAME'), message(40, 'NOT_COMPARABLE', { reasons: ['CALL'] }), DIFFERS]));
    expect(asked).toEqual([{ path: '/replay', body: { last: 20 } }]);
    expect(status()).toBe('1 of 3 messages came out the same, 1 differs, 1 cannot be compared');
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(rows[0]).toContain('Message 41DiffersTo the lab: content');
    expect(rows[1]).toContain('Message 40Not comparableA script asks another system');
    expect(rows).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('takes as many as were chosen', async () => {
    answer = () => replay([message(42, 'SAME')]);
    open();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Messages' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Last 100' }));
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() => { expect(status()).toBe('1 of 1 message came out the same'); });
    expect(asked[0]?.body).toEqual({ last: 100 });
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('names the connectors whose settings changed, which it does not test', async () => {
    await compare(replay([message(42, 'SAME')], { settingsChanged: [0, 1] }));
    expect(screen.getByRole('alert').textContent).toContain('The connector settings or the queue of the source, To the lab changed.');
  });

  it('says when the deployed channel gives something else than what is stored', async () => {
    await compare(replay([message(42, 'SAME', { asStored: false }), message(41, 'SAME', { asStored: null })]));
    expect(screen.getByRole('alert').textContent).toContain('For 1 message the deployed channel gives something else now');
  });

  it('says when both versions are the same one', async () => {
    await compare(replay([message(42, 'SAME')], { deployedRevision: 2 }));
    expect(screen.getByRole('alert').textContent).toContain('The deployed channel is the saved one.');
  });

  it('says that there is nothing to compare', async () => {
    await compare(replay([], { deployedRevision: 2 }));
    expect(status()).toContain('nothing to compare');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says why it was refused, and keeps what came before', async () => {
    let requests = 0;
    answer = () => {
      requests += 1;
      return requests === 1 ? replay([message(42, 'SAME'), message(41, 'NOT_RUN')]) : Response.json({ success: false, error: { code: 'CONFLICT', message: 'The channel is not deployed' } }, { status: 409 });
    };
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByText('The channel is not deployed')).not.toBeNull();
    expect(status()).toBe('1 of 2 messages came out the same, 1 not run');
  });

  it('ends on the server when it is stopped, or when the page is left', async () => {
    const signals: AbortSignal[] = [];
    answer = async (_path, _body, signal) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason as Error); }); });
    };
    const { unmount } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Compare' }));
    expect(signals[0]?.aborted).toBe(true);
    expect(screen.queryByText("Couldn't compare the messages")).toBeNull();
    await waitFor(() => { expect(signals).toHaveLength(2); });
    unmount();
    expect(signals[1]?.aborted).toBe(true);
  });

  it('is not offered to someone who may not read the messages', () => {
    open({ ...CHANNEL, replayRefusal: 'Requires messages:read permission on this channel' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Compare' }).disabled).toBe(true);
  });
});

describe('one message of a comparison', () => {
  it('shows what the deployed channel gives beside what the saved one does', async () => {
    const dialog = await openMessage({ differences: [
      { metaDataId: 1, what: 'content', expected: 'old', actual: 'new' }, { metaDataId: 1, what: 'variables.mrn', expected: '7', actual: 7 }, { metaDataId: null, what: 'error', expected: null, actual: 'No such code' },
    ] });
    expect(asked[1]).toEqual({ path: '/replay/41', body: {} });
    expect(within(dialog).getByLabelText('To the lab: Content, deployed and saved').textContent).toBe('old / new');
    expect(within(dialog).getByRole('group', { name: 'To the lab: Variable mrn' }).textContent).toContain('Deployed: "7"Saved: 7');
    expect(within(dialog).getByRole('group', { name: 'The channel: Error' }).textContent).toContain('Deployed: nothingSaved: "No such code"');
    expect(within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: 'Sent to To the lab' }).value).toBe('new');
  });

  it('says that it is not what is stored', async () => {
    const dialog = await openMessage({ message: message(41, 'DIFFERS', { asStored: false }) });
    expect(within(dialog).getByText(/^The deployed channel gives something else now/)).not.toBeNull();
  });

  it('says that the server had no time for it', async () => {
    const dialog = await openMessage({ message: message(41, 'NOT_RUN', { asStored: null }), differences: [], deployed: null, saved: null });
    expect(within(dialog).getByText(/^The server was too busy to run it/)).not.toBeNull();
  });

  it('says why it proves nothing', async () => {
    const dialog = await openMessage({ message: message(41, 'NOT_COMPARABLE', { reasons: ['ANSWER'], asStored: null }) });
    expect(within(dialog).getByText(/^It cannot be told whether/).textContent).toContain('What a destination was answered then is not stored.');
  });

  it('says which version could not be run', async () => {
    const dialog = await openMessage({ message: message(41, 'NOT_COMPARABLE', { reasons: ['STOPPED'] }), saved: result('', { outcome: 'NOT_RUN', error: 'The deploy script failed' }) });
    expect(within(dialog).getByText('Saved: The deploy script failed')).not.toBeNull();
    expect(within(dialog).queryByRole('region')).toBeNull();
  });

  it('can be tried again, and closed', async () => {
    await compare(replay([DIFFERS]));
    answer = () => Response.json({ success: false, error: { code: 'NOT_FOUND', message: 'Message not found: 41' } }, { status: 404 });
    fireEvent.click(screen.getByRole('button', { name: 'Message 41' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => { expect(asked).toHaveLength(3); });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });
});
