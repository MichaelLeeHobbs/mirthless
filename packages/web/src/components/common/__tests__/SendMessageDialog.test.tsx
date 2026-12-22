// The dialog closes at once (D-116), and its opener unmounts it then. The outcome is said all the same, and a text that was not sent is not lost (#650).

import { useState, type ReactNode } from 'react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';
import { useNotificationStore } from '../../../stores/notification.store.js';
import { signIn, signOut } from '../../../pages/__tests__/support/sign-in.js';
import { fakeEditor } from '../../editors/__tests__/fake-monaco.js';

vi.mock('../../editors/monaco.js', async () => (await import('../../editors/__tests__/fake-monaco.js')).fakeMonacoModule());
vi.mock('@monaco-editor/react', async () => (await import('../../editors/__tests__/fake-monaco.js')).fakeMonacoReact);

const { SendMessageDialog } = await import('../SendMessageDialog.js');

const ADT = 'MSH|^~\\&|TEST|LAB|||20261222||ADT^A01|1|T|2.5';
const REFUSED = { success: false, error: { code: 'INVALID_STATE', message: 'The channel is stopped.' } };
const LOST = new TypeError('Failed to fetch');
const SENT = { success: true, data: { messageId: 7, status: 'PROCESSED' } };
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });

let sent: string[];
/** The next answers, the first for the first send. */
let answers: Array<unknown>;
let held: Promise<void> | null;

/** The store takes the same text within 1.5 s for a repeat of it. */
const moveClock = (): void => { vi.setSystemTime(Date.now() + 2000); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  moveClock();
  sent = [];
  answers = [];
  held = null;
  signIn({ 'channels:deploy': 'all' });
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit): Promise<Response> => {
    sent.push((JSON.parse(init?.body as string) as { content: string }).content);
    const answer = answers.shift();
    await held;
    if (answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer;
    return Response.json(answer, { status: (answer as { success: boolean }).success ? 200 : 409 });
  });
});
afterEach(() => {
  cleanup();
  signOut();
  useNotificationStore.setState({ notifications: [] });
  vi.unstubAllGlobals();
});
afterAll(() => { vi.useRealTimers(); });

function Dashboard(): ReactNode {
  const [target, setTarget] = useState<string | null>(null);
  return (
    <>
      {['c1', 'c2'].map((id) => <button key={id} type="button" onClick={() => { setTarget(id); }}>{`Send to ${id}`}</button>)}
      {target === null ? null : <SendMessageDialog channelId={target} channelName={target} onClose={() => { setTarget(null); }} />}
    </>
  );
}
function show(): void {
  const client = new QueryClient();
  render(<ThemeProvider theme={THEME}><QueryClientProvider client={client}><Dashboard /></QueryClientProvider></ThemeProvider>);
}

const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name, hidden: true })); };
const text = (): string => fakeEditor('Message').getValue();
const type = (value: string): void => { act(() => { fakeEditor('Message').type(value); }); };
const said = (): readonly string[] => useNotificationStore.getState().notifications.map((n) => `${n.severity}: ${n.message}`);
const wasNotSent = (): Promise<void> => waitFor(() => { expect(said().at(-1) ?? '').toContain('was not sent'); });

function send(channelId: string, content: string): void {
  press(`Send to ${channelId}`);
  type(content);
  press('Send');
  expect(screen.queryByRole('dialog')).toBeNull();
}

it('says that the message was sent, and starts empty the next time', async () => {
  answers = [SENT];
  show();
  send('c1', ADT);

  await waitFor(() => { expect(said()).toEqual(['success: Message sent successfully']); });
  press('Send to c1');
  expect(text()).toBe('');
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  ['the message is not sent', REFUSED, 'The message to c1 was not sent.', 'This message was not sent.'],
  ['a proxy refuses it as too large', new Response('<html>413 Request Entity Too Large</html>', { status: 413 }), 'The message to c1 was not sent.', 'This message was not sent.'],
  ['nobody answers', LOST, 'It is not known whether the message to c1 arrived.', 'It is not known whether this message arrived.'],
  ['the server fails while storing it', Response.json({ success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }, { status: 500 }), 'It is not known whether the message to c1 arrived.', 'It is not known whether this message arrived.'],
  ['a proxy gives up waiting', new Response('<html>504 Gateway Time-out</html>', { status: 504 }), 'It is not known whether the message to c1 arrived.', 'It is not known whether this message arrived.'],
])('says so when %s, and offers the text again for that channel only', async (_when, answer, outcome, warning) => {
  answers = [answer, SENT];
  show();
  send('c1', ADT);
  await waitFor(() => { expect(said()).toEqual([expect.stringContaining(`error: ${outcome} Send Message still has its text. `)]); });

  press('Send to c2');
  expect(text()).toBe('');
  press('Cancel');

  press('Send to c1');
  expect(text()).toBe(ADT);
  expect(screen.getByRole('alert').textContent).toContain(warning);
  press('Send');
  await waitFor(() => { expect(said().at(-1)).toBe('success: Message sent successfully'); });
  expect(sent).toEqual([ADT, ADT]);

  press('Send to c1');
  expect(text()).toBe('');
});

it.each([
  ['the channel', { status: 'ERROR' }],
  ['a destination', { status: 'PROCESSED', destinationFailed: true }],
])('says that the message failed in %s, and does not offer it: the channel has it', async (_where, outcome) => {
  answers = [{ success: true, data: { messageId: 7, ...outcome } }];
  show();
  send('c1', ADT);

  await waitFor(() => { expect(said()).toEqual(['error: c1 took the message, but it failed there. See message 7 of the channel.']); });
  press('Send to c1');
  expect(text()).toBe('');
});

it('keeps every message that was not sent: sending one again leaves the one that failed meanwhile', async () => {
  let failFirst = (): void => undefined;
  let failSecond = (): void => undefined;
  answers = [REFUSED, LOST, SENT];
  show();
  held = new Promise((resolve) => { failFirst = resolve; });
  send('c1', 'first');
  await waitFor(() => { expect(sent).toHaveLength(1); });
  held = new Promise((resolve) => { failSecond = resolve; });
  send('c1', 'second');
  await waitFor(() => { expect(sent).toHaveLength(2); });
  held = null;
  await act(async () => { failFirst(); });
  await wasNotSent();

  press('Send to c1');
  expect(text()).toBe('first');
  await act(async () => { failSecond(); });
  await waitFor(() => { expect(said().join()).toContain('It is not known'); });
  press('Send');
  await waitFor(() => { expect(said().join()).toContain('Message sent successfully'); });
  press('Send to c1');
  expect(text()).toBe('second');
});

it('does not offer the text while its send is still under way', async () => {
  let release = (): void => undefined;
  held = new Promise((resolve) => { release = resolve; });
  answers = [REFUSED, REFUSED];
  show();
  send('c1', ADT);
  await act(async () => { release(); });
  await wasNotSent();

  moveClock();
  useNotificationStore.setState({ notifications: [] });
  held = new Promise((resolve) => { release = resolve; });
  press('Send to c1');
  press('Send');
  press('Send to c1');
  expect(text()).toBe('');
  press('Cancel');
  await act(async () => { release(); });
  await wasNotSent();
  press('Send to c1');
  expect(text()).toBe(ADT);
});

it('keeps what was changed in it on Cancel, and forgets it once it was emptied', async () => {
  answers = [REFUSED];
  show();
  send('c1', ADT);
  await wasNotSent();

  press('Send to c1');
  type(`${ADT}\rPID|1`);
  press('Cancel');
  press('Send to c1');
  expect(text()).toBe(`${ADT}\rPID|1`);
  type('');
  press('Cancel');
  press('Send to c1');
  expect(text()).toBe('');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('drops a text that was typed and not sent, on Cancel', () => {
  show();
  press('Send to c1');
  type(ADT);
  press('Cancel');
  press('Send to c1');
  expect(text()).toBe('');
});

it('is gone after the sign-out, also when the send fails only then', async () => {
  let release = (): void => undefined;
  answers = [REFUSED, REFUSED];
  show();
  send('c1', ADT);
  await wasNotSent();
  held = new Promise((resolve) => { release = resolve; });
  send('c2', ADT);
  await waitFor(() => { expect(sent).toHaveLength(2); });

  act(() => { signOut(); });
  act(() => { signIn({}); });
  await act(async () => { release(); });
  await waitFor(() => { expect(said().at(-1)).toBe('error: A message sent before the sign-in was not sent.'); });
  for (const channel of ['c1', 'c2']) {
    press(`Send to ${channel}`);
    expect(text()).toBe('');
    press('Cancel');
  }
});
