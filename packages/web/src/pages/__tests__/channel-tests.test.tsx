// The Tests tab of a channel (#345, D-605).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { ALL_CHANNELS, type ChannelTestResult, type TestCaseDetail, type TestCaseRun } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { ChannelEditorPage } from '../ChannelEditorPage.js';
import { signIn, signOut, type Scope } from './support/sign-in.js';
import { storedChannel } from './support/stored-channel.js';

vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));
interface FakeEditorProps { readonly label: string; readonly value: string; readonly onChange?: (v: string) => void }
const fakeEditor = vi.hoisted(() => ({ label, value, onChange }: FakeEditorProps) => (
  <textarea aria-label={label} value={value} readOnly={onChange === undefined} onChange={(e) => { onChange?.(e.target.value); }} />
));
vi.mock('../../components/editors/ScriptEditor.js', () => ({ ScriptEditor: fakeEditor }));
vi.mock('../../components/editors/TextEditor.js', () => ({ TextEditor: fakeEditor }));
vi.mock('../../components/editors/CodeDiffEditor.js', () => ({
  CodeDiffEditor: ({ label, original, modified }: { label: string; original: string; modified: string }) => <p aria-label={label}>{original} / {modified}</p>,
}));

type Json = Record<string, unknown>;
interface Call { readonly route: string; readonly body: Json }

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const AT = '2026-12-01T10:00:00.000Z';
const CASES = `/channels/${A}/test-cases`;
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });
const ok = (data: unknown): Response => Response.json({ success: true, data });
/** An answer that waits until the test lets it go. */
function held(answer: () => Response): { readonly wait: () => Promise<Response>; readonly release: () => void } {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { wait: async () => { await released; return answer(); }, release: () => { release(); } };
}
const refused = (message: string): Response => Response.json({ success: false, error: { code: 'X', message } }, { status: 409 });

const detail = (id: string, name: string): TestCaseDetail => ({
  id, name, description: '', revision: 4, updatedAt: AT,
  case: { input: 'one\rtwo', time: AT, sourceMap: {}, maps: { global: {}, globalChannel: {}, configuration: {} }, answers: [{ metaDataId: 1, status: 'SENT', content: '', final: false }], calls: [] },
  expected: { outcome: 'PROCESSED', destinations: [{ metaDataId: 1, status: 'SENT', content: 'old' }] },
});
const result = (content: string, more: Partial<ChannelTestResult> = {}): ChannelTestResult => ({
  outcome: 'PROCESSED', error: null, reply: null,
  destinations: [{ metaDataId: 1, name: 'To the lab', status: 'SENT', content, variables: {}, response: null, error: null }],
  metadata: {}, calls: [], logs: [], missing: { calls: [], answers: [], configuration: [] }, timeZone: 'UTC', durationMs: 5, ...more,
});
const ran = (id: string, name: string, verdict: TestCaseRun['verdict'], more: Partial<TestCaseRun> = {}): TestCaseRun => (
  { id, name, revision: 4, verdict, error: null, differences: [], missing: 0, durationMs: 5, ...more }
);

let stored: TestCaseDetail[];
let answers: Record<string, (body: Json) => Response | Promise<Response>>;
let client: QueryClient;
let router: ReturnType<typeof createMemoryRouter>;
let calls: Call[];
let revision: number;

function open(): void {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  router = createMemoryRouter([
    { path: '/channels/:id', element: <ChannelEditorPage /> }, { path: '*', element: <p>Another page</p> },
  ], { initialEntries: [`/channels/${A}`] });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={THEME}><RouterProvider router={router} /></ThemeProvider>
    </QueryClientProvider>,
  );
}
async function openTests(): Promise<void> {
  open();
  fireEvent.click(await screen.findByRole('tab', { name: 'Tests' }));
}
async function openCase(name = 'First'): Promise<void> {
  await openTests();
  fireEvent.click(await screen.findByRole('button', { name }));
  await screen.findByRole('textbox', { name: 'Message that comes in' });
}

const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
const type = (name: string | RegExp, value: string): void => { fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } }); };
const nameField = (): HTMLInputElement => screen.getByRole<HTMLInputElement>('textbox', { name: /^Name/ });
const isOff = (name: string): boolean => screen.getByRole<HTMLButtonElement>('button', { name }).disabled;
const row = (name: string): HTMLElement => screen.getByRole('button', { name }).closest('tr')!;
const sentTo = (route: string): Json[] => calls.filter((c) => c.route === route).map((c) => c.body);
const run = async (): Promise<HTMLElement> => {
  press('Run');
  return screen.findByText(/^The message ended as/);
};
const verdict = (): string | null => within(screen.getByRole('region', { name: 'Result' })).queryByText(/^(Passed|Failed|Incomplete|Not run)$/)?.textContent ?? null;
const saveMadeUp = async (): Promise<void> => {
  press('Save test case');
  fireEvent.click(await screen.findByRole('button', { name: 'It is made up, save' }));
};

beforeEach(() => {
  stored = [detail('t1', 'First'), detail('t2', 'Second')];
  calls = [];
  revision = 3;
  answers = {
    [`GET /channels/${A}`]: () => ok({ ...storedChannel(A, 'Orders'), revision }),
    'GET /channels/status': () => ok([]),
    'GET /channel-groups': () => ok([{ id: 'g1', name: 'Labs' }]),
    'GET /channel-groups/memberships': () => ok([{ channelGroupId: 'g1', channelId: A }]),
    [`GET ${CASES}`]: () => ok(stored.map(({ case: _case, expected: _expected, ...summary }) => summary)),
    [`GET ${CASES}/t1`]: () => ok(stored[0]),
    [`GET ${CASES}/t2`]: () => ok(stored[1]),
    [`POST ${CASES}/try`]: () => ok({ verdict: null, differences: [], result: result('new') }),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const route = `${init?.method ?? 'GET'} ${input.replace('/api/v1', '').split('?')[0] ?? ''}`;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Json : {};
    calls.push({ route, body });
    return answers[route]?.(body) ?? refused(`No ${route}`);
  }));
  signIn({ 'channels:write': ALL_CHANNELS, 'channels:deploy': ALL_CHANNELS });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  signOut();
});

describe('the test cases of a channel', () => {
  it('say how each came out, and what differs', async () => {
    answers[`POST ${CASES}/run`] = () => ok({ passed: false, cases: [
      ran('t1', 'First', 'FAILED', { differences: [{ metaDataId: 1, what: 'content' }] }), ran('t2', 'Second', 'INCOMPLETE', { missing: 2 }),
    ] });
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    expect(row('First').textContent).toContain('Not run yet');
    press('Run all');
    await waitFor(() => { expect(row('First').textContent).toContain('FailedTo the lab: content'); });
    expect(row('Second').textContent).toContain('IncompleteLacks 2 things that the channel asks for');
    expect(screen.getByText('0 of 2 passed')).not.toBeNull();
    expect(sentTo(`POST ${CASES}/run`)).toEqual([{ version: 'SAVED' }]);
  });

  it('stand beside a comparison of stored messages, for someone who may read those', async () => {
    await openTests();
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Compare' })).disabled).toBe(true);
    cleanup();
    signIn({ 'channels:write': ALL_CHANNELS, 'messages:read': ALL_CHANNELS });
    await openTests();
    await waitFor(() => { expect(isOff('Compare')).toBe(false); });
    fireEvent.click(await screen.findByRole('button', { name: 'First' }));
    await screen.findByRole('textbox', { name: 'Message that comes in' });
    expect(screen.queryByRole('button', { name: 'Compare' })).toBeNull();
  });

  it('run again by themselves when the time was up, and keep what the others came to', async () => {
    answers[`POST ${CASES}/run`] = (body) => ok({ passed: false, cases: 'ids' in body ? [ran('t2', 'Second', 'PASSED')] : [ran('t1', 'First', 'PASSED'), ran('t2', 'Second', 'NOT_RUN')] });
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    press('Run all');
    fireEvent.click(await screen.findByRole('button', { name: 'Run the 1 that did not run' }));
    expect(await screen.findByText('2 of 2 passed')).not.toBeNull();
    expect(sentTo(`POST ${CASES}/run`)[1]).toEqual({ version: 'SAVED', ids: ['t2'] });
  });

  it('have no result of the saved channel left when the deployed one is chosen', async () => {
    answers[`POST ${CASES}/run`] = () => ok({ passed: true, cases: [ran('t1', 'First', 'PASSED'), ran('t2', 'Second', 'PASSED')] });
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    press('Run all');
    await screen.findByText('2 of 2 passed');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Test the channel' }));
    fireEvent.click(await screen.findByRole('option', { name: 'As deployed' }));
    expect(row('First').textContent).toContain('Not run yet');
    press('Run all');
    await waitFor(() => { expect(sentTo(`POST ${CASES}/run`)[1]).toEqual({ version: 'DEPLOYED' }); });
  });

  it('say why they were not run, or could not be read', async () => {
    answers[`POST ${CASES}/run`] = () => refused('The channel is not deployed');
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    press('Run all');
    expect(await screen.findByText('The channel is not deployed')).not.toBeNull();
    cleanup();
    answers[`GET ${CASES}`] = () => refused('No database');
    await openTests();
    expect(await screen.findByText("Couldn't load the test cases")).not.toBeNull();
    expect(screen.queryByText('No test cases yet')).toBeNull();
  });

  it('are deleted once that is confirmed', async () => {
    answers[`DELETE ${CASES}/t1`] = () => { stored = stored.slice(1); return ok(null); };
    await openTests();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete First' }));
    expect(sentTo(`DELETE ${CASES}/t1`)).toHaveLength(0);
    press('Delete');
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'First' })).toBeNull(); });
  });

  it('go on with their run while one of them is open', async () => {
    const run2 = held(() => ok({ passed: true, cases: [ran('t1', 'First', 'PASSED'), ran('t2', 'Second', 'PASSED')] }));
    answers[`POST ${CASES}/run`] = run2.wait;
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    press('Run all');
    await waitFor(() => { expect(isOff('Run all')).toBe(true); });
    expect(isOff('Delete First')).toBe(true);
    press('First');
    await screen.findByRole('textbox', { name: 'Message that comes in' });
    press('All test cases');
    expect(await screen.findByRole('button', { name: 'Run all' })).toHaveProperty('disabled', true);
    run2.release();
    expect(await screen.findByText('2 of 2 passed')).not.toBeNull();
  });

  it('show no result of a case that somebody changed since', async () => {
    answers[`POST ${CASES}/run`] = () => ok({ passed: true, cases: [ran('t1', 'First', 'PASSED'), ran('t2', 'Second', 'PASSED')] });
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    press('Run all');
    await screen.findByText('2 of 2 passed');
    stored = [{ ...detail('t1', 'First'), revision: 5 }, detail('t2', 'Second')];
    await client.invalidateQueries();
    expect(await screen.findByText('1 of 2 passed')).not.toBeNull();
    expect(row('First').textContent).toContain('Not run yet');
  });

  it('keep a run and a delete apart, so that neither loses its answer', async () => {
    const gone = held(() => { stored = stored.slice(1); return ok(null); });
    answers[`DELETE ${CASES}/t1`] = gone.wait;
    await openTests();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete First' }));
    press('Delete');
    await waitFor(() => { expect(isOff('Run all')).toBe(true); });
    gone.release();
    await waitFor(() => { expect(isOff('Run all')).toBe(false); });
  });

  it.each([
    ['who holds neither permission is told both', {}, null, 'Requires channels:write or channels:deploy permission on this channel'],
    ['who may change another group is told that the groups are not known', { 'channels:write': ['g1'] as Scope }, 'No groups', "Couldn't load the channel groups, so it is not known whether you may test this channel"],
  ])('%s when they cannot run them', async (_name, held2, groupsError, why) => {
    signIn(held2);
    if (groupsError !== null) answers['GET /channel-groups/memberships'] = () => refused(groupsError);
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Run all' }).closest('[aria-label]')?.getAttribute('aria-label')).toBe(why); });
  });

  it.each<[string, Record<string, Scope>, boolean, boolean]>([
    ['who only reads the channel neither runs nor changes them', {}, true, true],
    ['who deploys the channel runs them and changes none', { 'channels:deploy': ['g1'] }, false, true],
    ['who changes another group does neither', { 'channels:write': ['g2'], 'channels:deploy': ['g2'] }, true, true],
    ['who changes the channel does both', { 'channels:write': ['g1'] }, false, false],
  ])('%s', async (_name, held, runOff, changeOff) => {
    signIn(held);
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    await waitFor(() => { expect(isOff('Run all')).toBe(runOff); });
    expect(isOff('New test case')).toBe(changeOff);
    expect(isOff('Delete First')).toBe(changeOff);
  });

  it('are not offered for a channel that is not saved yet', () => {
    const router = createMemoryRouter([{ path: '/channels/new', element: <ChannelEditorPage /> }], { initialEntries: ['/channels/new'] });
    render(<QueryClientProvider client={new QueryClient()}><ThemeProvider theme={THEME}><RouterProvider router={router} /></ThemeProvider></QueryClientProvider>);
    expect(screen.getByRole('tab', { name: 'Scripts' })).not.toBeNull();
    expect(screen.queryByRole('tab', { name: 'Tests' })).toBeNull();
  });
});

describe('a test case', () => {
  it('shows what came out beside what it expects, and passes with the new value', async () => {
    await openCase();
    await run();
    expect(verdict()).toBe('Failed');
    expect(screen.getByLabelText('To the lab: Content, expected and came out').textContent).toBe('old / new');
    expect(within(screen.getByRole('group', { name: 'To the lab: Status' })).getByText('same')).not.toBeNull();
    press('Expect the new value of To the lab: Content');
    expect(verdict()).toBe('Passed');
  });

  it('is made from the result of a new message, and saved once someone says that it is made up', async () => {
    answers[`POST ${CASES}`] = (body) => ok({ ...detail('t3', String(body['name'])), case: body['case'], expected: body['expected'], revision: 1 });
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    press('New test case');
    type(/^Name/, 'Third');
    type('Message that comes in', 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|T|2.5\rPID|||||DOE^JANE');
    press('Save test case');
    expect(await screen.findByText('Run the case and choose what has to come out')).not.toBeNull();
    await run();
    expect(verdict()).toBeNull();
    press('Expect this result');
    press('Do not check To the lab: Status');
    press('Save test case');
    expect(within(await screen.findByRole('dialog')).getByText('DOE^JANE')).not.toBeNull();
    expect(sentTo(`POST ${CASES}`)).toHaveLength(0);
    press('It is made up, save');
    await waitFor(() => { expect(isOff('Save test case')).toBe(true); });
    const [body] = sentTo(`POST ${CASES}`);
    expect(body).toMatchObject({ name: 'Third', madeUp: true, expected: { outcome: 'PROCESSED', destinations: [{ metaDataId: 1, content: 'new' }] } });
    expect(body?.['expected']).not.toHaveProperty('destinations.0.status');
    expect(verdict()).toBe('Passed');
    expect(screen.queryByText(/changed after this run/)).toBeNull();
  });

  it('replaces the one that was read, and the next save the one after it', async () => {
    let at = 4;
    answers[`PUT ${CASES}/t1`] = (body) => { at += 1; return ok({ ...detail('t1', String(body['name'])), revision: at }); };
    await openCase();
    type(/^Name/, 'Renamed');
    await saveMadeUp();
    await screen.findByRole('heading', { name: 'Renamed' });
    type(/^Name/, 'Again');
    await saveMadeUp();
    await screen.findByRole('heading', { name: 'Again' });
    expect(sentTo(`PUT ${CASES}/t1`).map((b) => b['revision'])).toEqual([4, 5]);
  });

  it('keeps what was typed when it cannot be saved', async () => {
    answers[`PUT ${CASES}/t1`] = () => refused('Someone else changed the test case');
    await openCase();
    type(/^Name/, 'Mine');
    await saveMadeUp();
    expect(await screen.findByText('Someone else changed the test case')).not.toBeNull();
    expect(nameField().value).toBe('Mine');
    expect(isOff('Save test case')).toBe(false);
  });

  it('keeps the line ends of its message through an edit', async () => {
    await openCase();
    type('Message that comes in', 'one\ntwo\nthree');
    await run();
    expect(sentTo(`POST ${CASES}/try`)[0]).toMatchObject({ version: 'SAVED', case: { input: 'one\rtwo\rthree' } });
  });

  it('has no verdict from before an edit, and says so', async () => {
    answers[`POST ${CASES}/try`] = () => ok({ verdict: null, differences: [], result: result('old') });
    await openCase();
    await run();
    type(/^Name/, 'Only the name');
    expect(screen.queryByText(/changed after this run/)).toBeNull();
    expect(verdict()).toBe('Passed');
    type('Message that comes in', 'other');
    expect(screen.getByText(/changed after this run/)).not.toBeNull();
    expect(verdict()).toBeNull();
    expect(screen.queryByText('same')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check everything' })).toBeNull();
  });

  it('gets the line ends of a sender for an HL7 message that is pasted', async () => {
    await openTests();
    await screen.findByRole('button', { name: 'First' });
    press('New test case');
    type('Message that comes in', 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|T|2.5\nPID|1||77\n');
    await run();
    expect(sentTo(`POST ${CASES}/try`)[0]).toMatchObject({ case: { input: 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|T|2.5\rPID|1||77\r' } });
  });

  it('is not run while it is saved, nor saved while it runs, so that no answer is lost', async () => {
    const saving = held(() => ok({ ...detail('t1', 'Mine'), revision: 5 }));
    const running = held(() => ok({ verdict: null, differences: [], result: result('old') }));
    answers[`PUT ${CASES}/t1`] = saving.wait;
    answers[`POST ${CASES}/try`] = running.wait;
    await openCase();
    type(/^Name/, 'Mine');
    press('Run');
    await waitFor(() => { expect(isOff('Run')).toBe(true); });
    expect(isOff('Save test case')).toBe(true);
    running.release();
    await screen.findByText(/^The message ended as/);
    await saveMadeUp();
    await waitFor(() => { expect(isOff('Run')).toBe(true); });
    expect(isOff('All test cases')).toBe(true);
    saving.release();
    expect(await screen.findByRole('heading', { name: 'Mine' })).not.toBeNull();
    expect(verdict()).toBe('Passed');
  });

  it('takes a generated message in beside what was typed meanwhile', async () => {
    const generated = held(() => ok({ messages: ['MSH|made up'] }));
    answers[`GET /channels/${A}`] = () => ok({ ...storedChannel(A, 'Orders'), revision, inboundDataType: 'HL7V2' });
    answers['POST /tools/messages'] = generated.wait;
    await openCase();
    press('Generate fake ADT');
    type(/^Name/, 'Typed meanwhile');
    generated.release();
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message that comes in' }).value).toBe('MSH|made up'); });
    expect(nameField().value).toBe('Typed meanwhile');
  });

  it('stays open when the channel cannot be read again', async () => {
    await openCase();
    type(/^Name/, 'Mine');
    answers[`GET /channels/${A}`] = () => refused('No database');
    await client.invalidateQueries({ refetchType: 'all' });
    await waitFor(() => { expect(client.getQueryCache().getAll().some((q) => q.state.status === 'error')).toBe(true); });
    expect(nameField().value).toBe('Mine');
  });

  it('is asked about before the page is left', async () => {
    await openCase();
    type(/^Name/, 'Mine');
    void router.navigate('/messages');
    expect(await screen.findByText(/A test case on the Tests tab has unsaved changes/)).not.toBeNull();
    press('Stay');
    await waitFor(() => { expect(screen.queryByText(/has unsaved changes/)).toBeNull(); });
    expect(nameField().value).toBe('Mine');
  });

  it('keeps the message and its result in no cache once the page is gone', async () => {
    await openCase();
    await run();
    cleanup();
    await waitFor(() => { expect(client.getMutationCache().getAll()).toEqual([]); });
  });

  it('says what of a case nobody looked through', async () => {
    await openCase();
    type(/^Name/, 'Mine');
    press('Save test case');
    expect(within(await screen.findByRole('dialog')).getByText(/could not be read as HL7 v2, so nothing here was looked through/)).not.toBeNull();
  });

  it('shows how two values differ that look the same, and keeps the line ends of a short one', async () => {
    const variables = (id: unknown, note: string): ChannelTestResult => {
      const all = result('old');
      return { ...all, destinations: [{ ...all.destinations[0]!, variables: { id, note } }] };
    };
    stored = [{ ...detail('t1', 'First'), expected: { destinations: [{ metaDataId: 1, variables: { id: '7', note: 'one\rtwo' } }] } }, detail('t2', 'Second')];
    answers[`POST ${CASES}/try`] = () => ok({ verdict: null, differences: [], result: variables(7, 'one\rtwo ') });
    await openCase();
    await run();
    expect(screen.getByText('Came out: 7, which is a number and not text')).not.toBeNull();
    press('Edit To the lab: Variable note');
    type('To the lab: Variable note', 'one\nthree');
    answers[`PUT ${CASES}/t1`] = (body) => ok({ ...detail('t1', 'First'), expected: body['expected'], revision: 5 });
    await saveMadeUp();
    await waitFor(() => { expect(sentTo(`PUT ${CASES}/t1`)[0]).toMatchObject({ expected: { destinations: [{ variables: { note: 'one\rthree' } }] } }); });
  });

  it('takes in what the channel asked for and did not find', async () => {
    const missing = { calls: [{ at: 0, kind: 'httpFetch' as const, target: 'GET http://codes.test/' }], answers: [], configuration: ['lab.key'] };
    answers[`POST ${CASES}/try`] = (body) => ok({ verdict: null, differences: [], result: result('old', (body['case'] as TestCaseDetail['case']).calls.length > 0 ? {} : { missing }) });
    await openCase();
    await run();
    expect(verdict()).toBe('Incomplete');
    expect(screen.getByText(/httpFetch GET http:\/\/codes.test\/, asked by the source or the channel/)).not.toBeNull();
    press('Add to the case');
    press('Run');
    await waitFor(() => { expect(verdict()).toBe('Passed'); });
    expect(sentTo(`POST ${CASES}/try`)[1]).toMatchObject({ case: { calls: [{ kind: 'httpFetch', result: { status: 200 } }], maps: { configuration: { 'lab.key': '' } } } });
  });

  it('says that only the line ends differ, which no editor shows', async () => {
    answers[`POST ${CASES}/try`] = () => ok({ verdict: null, differences: [], result: result('a\nb') });
    stored = [{ ...detail('t1', 'First'), expected: { destinations: [{ metaDataId: 1, content: 'a\rb' }] } }, detail('t2', 'Second')];
    await openCase();
    await run();
    expect(screen.getByText('Only the line ends differ: expected CR, came out LF.')).not.toBeNull();
  });

  it('gives a partner that refuses the message', async () => {
    await openCase();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'To the lab' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Fails or refuses it' }));
    type('Error of To the lab', 'No such order');
    fireEvent.click(screen.getByRole('checkbox', { name: /no queue sends it again/ }));
    await run();
    expect(sentTo(`POST ${CASES}/try`)[0]).toMatchObject({ case: { answers: [{ metaDataId: 1, status: 'ERROR', error: 'No such order', final: true }] } });
  });

  it('says why the test itself failed, and offers nothing to expect', async () => {
    answers[`POST ${CASES}/try`] = () => ok({ verdict: 'NOT_RUN', differences: [], result: { ...result('x'), outcome: 'NOT_RUN', error: 'Out of memory', destinations: [] } });
    await openCase();
    press('Run');
    expect(await screen.findByText('Out of memory')).not.toBeNull();
    expect(verdict()).toBe('Not run');
    expect(screen.queryByText('same')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check everything' })).toBeNull();
  });

  it('is left with unsaved changes only after a question', async () => {
    await openCase();
    type(/^Name/, 'Mine');
    press('All test cases');
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    await waitFor(() => { expect(nameField().value).toBe('Mine'); });
    press('All test cases');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('button', { name: 'First' })).not.toBeNull();
    expect(sentTo(`PUT ${CASES}/t1`)).toHaveLength(0);
  });

  it('keeps its changes while another tab of the channel is open', async () => {
    await openCase();
    type(/^Name/, 'Mine');
    fireEvent.click(screen.getByRole('tab', { name: 'Scripts' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Tests' }));
    expect(nameField().value).toBe('Mine');
  });

  it('says that it does not see unsaved changes of the channel', async () => {
    await openTests();
    expect(screen.queryByText(/unsaved changes/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    type(/^Channel Name|^Name/, 'Orders 2');
    fireEvent.click(screen.getByRole('tab', { name: 'Tests' }));
    expect(await screen.findByText(/A test does not see them until you save the channel/)).not.toBeNull();
  });

  it('says why it cannot be opened', async () => {
    answers[`GET ${CASES}/t1`] = () => refused('It was deleted');
    await openTests();
    fireEvent.click(await screen.findByRole('button', { name: 'First' }));
    expect(await screen.findByText('It was deleted')).not.toBeNull();
    press('All test cases');
    expect(await screen.findByRole('button', { name: 'Second' })).not.toBeNull();
  });
});
