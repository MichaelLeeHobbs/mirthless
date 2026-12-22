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
const SENT = { success: true, data: { messageId: 7 } };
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
    return Response.json(answer, { status: answer === SENT ? 200 : 409 });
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
  ['the server refuses it', REFUSED, 'The channel is stopped.'],
  ['the server cannot be reached', new TypeError('Failed to fetch'), 'Failed to fetch'],
])('says so when %s, and offers the text again for that channel only', async (_when, answer, reason) => {
  answers = [answer, SENT];
  show();
  send('c1', ADT);
  await waitFor(() => { expect(said()).toEqual([`error: The message to c1 was not sent. Send Message still has its text. ${reason}`]); });

  press('Send to c2');
  expect(text()).toBe('');
  press('Cancel');

  press('Send to c1');
  expect(text()).toBe(ADT);
  expect(screen.getByRole('alert').textContent).toContain('This message could not be sent');
  press('Send');
  await waitFor(() => { expect(said().at(-1)).toBe('success: Message sent successfully'); });
  expect(sent).toEqual([ADT, ADT]);

  press('Send to c1');
  expect(text()).toBe('');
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
  await waitFor(() => { expect(said().at(-1)).toBe('error: The message to c2 was not sent. The channel is stopped.'); });
  for (const channel of ['c1', 'c2']) {
    press(`Send to ${channel}`);
    expect(text()).toBe('');
    press('Cancel');
  }
});
