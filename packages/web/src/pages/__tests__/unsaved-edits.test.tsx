// What someone typed stays until they save it or let it go, whatever a save or a new read of the same thing brings (#619, D-441).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { ReactElement } from 'react';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { ChannelEditorPage } from '../ChannelEditorPage.js';
import { CodeTemplatePage } from '../CodeTemplatePage.js';
import { CollectionRecordsPage } from '../CollectionRecordsPage.js';
import { CollectionsPage } from '../CollectionsPage.js';
import { GlobalScriptsPage } from '../GlobalScriptsPage.js';
import { storedChannel } from './support/stored-channel.js';

vi.mock('../../lib/socket.js', () => ({ getSocket: () => ({ emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));
vi.mock('../../components/editors/ScriptEditor.js', () => ({
  ScriptEditor: ({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) => (
    <textarea aria-label={label} value={value} onChange={(e) => { onChange(e.target.value); }} />
  ),
}));

type Json = Record<string, unknown>;
type Answer = (body: Json) => Response | Promise<Response>;

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const AT = '2026-11-25T12:00:00Z';
const ok = (data: unknown): Response => Response.json({ success: true, data });
const refused = (status: number, message: string): Response => Response.json({ success: false, error: { code: 'X', message } }, { status });

/** `GET /path` to what the server answers. A test replaces one to change what is stored. */
let answers: Record<string, Answer>;
let sent: Json[];
let client: QueryClient;

function open(path: string, address: string, element: ReactElement): void {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={lightTheme}>
        <RouterProvider router={createMemoryRouter([{ path, element }], { initialEntries: [address] })} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

/** As when the browser comes back online. The query client tells the page in a later task. */
const readAgain = async (): Promise<void> => {
  await act(async () => {
    await client.invalidateQueries();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  });
};

/** A save that runs until the test ends it. */
function heldSave(route: string, answer: Answer): () => Promise<void> {
  let end = (): void => undefined;
  const held = new Promise<void>((resolve) => { end = resolve; });
  answers[route] = async (body) => { await held; return answer(body); };
  return async () => { await act(async () => { end(); await held; }); };
}

const field = (label: string | RegExp): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(label);
const type = (label: string | RegExp, value: string): void => { fireEvent.change(field(label), { target: { value } }); };
const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
const takesInput = (label: string | RegExp): boolean => field(label).closest('[inert]') === null;
const sends = async (count: number): Promise<Json> => {
  await waitFor(() => { expect(sent).toHaveLength(count); });
  return sent[count - 1]!;
};

beforeEach(() => {
  sent = [];
  answers = {
    'GET /channels/statistics': () => ok([]),
    'GET /channels/status': () => ok([]),
    'GET /channel-groups': () => ok([]),
    'GET /channel-groups/memberships': () => ok([]),
    'GET /channels': () => ok({ data: [], pagination: { page: 1, pageSize: 100, total: 0, totalPages: 0 } }),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Json : {};
    const answer = answers[`${method} ${input.replace('/api/v1', '').split('?')[0] ?? ''}`];
    if (answer && method !== 'GET') sent.push(body);
    return answer ? answer(body) : refused(404, `No ${method} ${input}`);
  }));
  useAuthStore.setState({
    user: { id: 'u1', username: 'admin', email: 'admin@example.org', role: 'admin', permissions: Object.values(PERMISSIONS) },
    accessToken: 'token', isAuthenticated: true,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
});

describe('the channel editor', () => {
  const NAME = /^Channel Name/;
  const READ = `GET /channels/${A}`;
  const SAVE = `PUT /channels/${A}`;
  const store = (changes: Json): void => { answers[READ] = () => ok({ ...storedChannel(A, 'ADT in'), ...changes }); };

  async function openChannel(changes: Json = {}): Promise<void> {
    store(changes);
    open('/channels/:id', `/channels/${A}`, <ChannelEditorPage />);
    await screen.findByLabelText(NAME);
    await waitFor(() => { expect(field(NAME).value).toBe('ADT in'); });
  }

  it("keeps what was typed when someone else's version is read, and the save then gets the conflict", async () => {
    await openChannel();
    answers[SAVE] = (body) => (body['revision'] === 9 ? ok({ ...storedChannel(A, 'x'), revision: 10 }) : refused(409, 'Channel has been modified by another user'));
    type(NAME, 'ADT from the lab');
    store({ name: 'ADT renamed', revision: 9 });

    await readAgain();

    expect([field(NAME).value, field('Revision').value]).toEqual(['ADT from the lab', '3']);
    press('Save');
    expect(await screen.findByText('Channel has been modified by another user')).toBeTruthy();
    expect(await sends(1)).toMatchObject({ name: 'ADT from the lab', revision: 3 });
    expect(field(NAME).value).toBe('ADT from the lab');
  });

  it("keeps a script that was typed when someone else's version is read", async () => {
    await openChannel();
    fireEvent.click(screen.getByRole('tab', { name: 'Scripts' }));
    type('Preprocessor', 'typed();');
    store({ revision: 9 });

    await readAgain();

    expect(field('Preprocessor').value).toBe('typed();');
  });

  it('shows the newest version while nothing is unsaved, and saves on it', async () => {
    await openChannel();
    store({ name: 'ADT renamed', revision: 9 });

    await readAgain();

    expect([field(NAME).value, field('Revision').value]).toEqual(['ADT renamed', '9']);
    answers[SAVE] = () => ok({ ...storedChannel(A, 'x'), revision: 10 });
    type(NAME, 'ADT 2');
    press('Save');
    expect(await sends(1)).toMatchObject({ name: 'ADT 2', revision: 9 });
  });

  it('takes no input while a save runs', async () => {
    await openChannel();
    const end = heldSave(SAVE, () => { store({ name: 'ADT 2', revision: 4 }); return ok({ ...storedChannel(A, 'ADT 2'), revision: 4 }); });
    type(NAME, 'ADT 2');
    press('Save');
    await sends(1);
    await waitFor(() => { expect(takesInput(NAME)).toBe(false); });

    await end();

    await waitFor(() => { expect(takesInput(NAME)).toBe(true); });
    expect(field(NAME).value).toBe('ADT 2');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
  });

  it('saves again after a save: on its revision, with the ids the server gave and not the masked secrets of its answer', async () => {
    const destination = (storedChannel(A, '')['destinations'] as Json[])[0]!;
    const saved = { name: 'ADT 2', revision: 4, destinations: [{ ...destination, id: 'given', properties: { password: 'hunter2' } }] };
    await openChannel();
    answers[SAVE] = () => {
      store(saved);
      return ok({ ...storedChannel(A, 'ADT 2'), ...saved, destinations: [{ ...destination, id: 'given', properties: { password: '********' } }] });
    };
    type(NAME, 'ADT 2');
    press('Save');
    await screen.findByText('Channel saved successfully.');

    type(NAME, 'ADT 3');
    press('Save');

    expect(await sends(2)).toMatchObject({ name: 'ADT 3', revision: 4, destinations: [{ id: 'given', properties: { password: 'hunter2' } }] });
  });

  it('keeps the form with what was typed when the channel cannot be read again', async () => {
    await openChannel();
    type(NAME, 'ADT 2');
    answers[READ] = () => refused(503, 'Server is starting');

    await readAgain();

    expect(field(NAME).value).toBe('ADT 2');
  });

  it('does not go back to the old version when the channel cannot be read after a save', async () => {
    await openChannel();
    answers[SAVE] = () => {
      answers[READ] = () => refused(503, 'Server is starting');
      return ok({ ...storedChannel(A, 'ADT 2'), revision: 4 });
    };
    type(NAME, 'ADT 2');
    press('Save');
    expect(await screen.findByText('Failed to load channel: Server is starting')).toBeTruthy();
    expect(screen.queryByDisplayValue('ADT in')).toBeNull();

    store({ name: 'ADT 2', revision: 4 });
    await readAgain();

    expect([field(NAME).value, field('Revision').value]).toEqual(['ADT 2', '4']);
  });

  it('starts a source of another type without the settings of the one before', async () => {
    await openChannel({ sourceConnectorType: 'TCP_MLLP', sourceConnectorProperties: { host: '0.0.0.0', port: 6661 } });
    answers[SAVE] = () => ok({ ...storedChannel(A, 'ADT in'), revision: 4 });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Source Connector Type' }));
    fireEvent.click(screen.getByRole('option', { name: 'CHANNEL' }));
    press('Save');

    expect(await sends(1)).toMatchObject({ sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {} });
    expect(sent[0]!['sourceConnectorProperties']).toEqual({});
  });
});

describe('the global scripts', () => {
  const DEPLOY = 'Global deploy script';
  const UNDEPLOY = 'Global undeploy script';
  const LANGUAGES = { deploy: 'JAVASCRIPT', undeploy: 'JAVASCRIPT', preprocessor: 'JAVASCRIPT', postprocessor: 'JAVASCRIPT' };
  const SCRIPTS = { deploy: 'a();', undeploy: 'b();', preprocessor: '', postprocessor: '', languages: LANGUAGES };
  const store = (changes: Json): void => { answers['GET /global-scripts'] = () => ok({ ...SCRIPTS, ...changes }); };

  async function openScripts(): Promise<void> {
    store({});
    open('/global-scripts', '/global-scripts', <GlobalScriptsPage />);
    await screen.findByDisplayValue('a();');
  }

  it("keeps a script that was typed when someone else's are read, and sends no other script", async () => {
    await openScripts();
    type(DEPLOY, 'typed();');
    store({ undeploy: 'theirs();' });

    await readAgain();

    expect(field(DEPLOY).value).toBe('typed();');
    answers['PUT /global-scripts'] = (body) => { store({ ...body, undeploy: 'theirs();' }); return ok({ ...SCRIPTS, ...body, undeploy: 'theirs();' }); };
    press('Save');
    expect(await sends(1)).toEqual({ deploy: 'typed();', languages: { deploy: 'JAVASCRIPT' } });

    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true); });
    fireEvent.click(screen.getByRole('tab', { name: 'Undeploy' }));
    expect(field(UNDEPLOY).value).toBe('theirs();');
  });

  it('shows the newest scripts while nothing is unsaved', async () => {
    await openScripts();
    store({ deploy: 'theirs();' });

    await readAgain();

    expect(field(DEPLOY).value).toBe('theirs();');
  });

  it('takes no input while a save runs, and shows what was saved even when it cannot be read again', async () => {
    await openScripts();
    const end = heldSave('PUT /global-scripts', () => {
      answers['GET /global-scripts'] = () => refused(503, 'Server is starting');
      return ok({ ...SCRIPTS, deploy: 'typed();' });
    });
    type(DEPLOY, 'typed();');
    press('Save');
    await sends(1);
    await waitFor(() => { expect(takesInput(DEPLOY)).toBe(false); });

    await end();

    await waitFor(() => { expect(takesInput(DEPLOY)).toBe(true); });
    expect(field(DEPLOY).value).toBe('typed();');
  });
});

describe('the code templates', () => {
  const template = (id: string, changes: Json = {}): Json => ({
    id, libraryId: 'lib', name: id, description: '', type: 'FUNCTION', language: 'JAVASCRIPT', code: `${id}();`, contexts: [], revision: 1, createdAt: AT, updatedAt: AT, ...changes,
  });

  async function openTemplates(): Promise<void> {
    answers['GET /code-templates'] = () => ok([template('first'), template('second')]);
    answers['GET /code-templates/libraries'] = () => ok([{ id: 'lib', name: 'Lib', description: '', channelIds: null, revision: 1, createdAt: AT, updatedAt: AT }]);
    open('/code-templates', '/code-templates', <CodeTemplatePage />);
    await screen.findByRole('button', { name: 'first' });
  }

  it('asks before a new template takes the place of one with unsaved edits', async () => {
    await openTemplates();
    press('first');
    answers['POST /code-templates'] = () => ok(template('third'));
    type('Template code', 'typed();');

    press('Template');

    expect(await screen.findByText('You have unsaved template changes. Discard them?')).toBeTruthy();
    press('Keep Editing');
    expect(field('Template code').value).toBe('typed();');
  });

  it('takes no input while a save runs, and stays on the template that was opened since', async () => {
    await openTemplates();
    press('first');
    const end = heldSave('PUT /code-templates/first', () => ok(template('first', { code: 'typed();', revision: 2 })));
    type('Template code', 'typed();');
    press('Save');
    await sends(1);
    await waitFor(() => { expect(takesInput('Template code')).toBe(false); });
    press('second');
    press('Discard');
    await waitFor(() => { expect(field('Template code').value).toBe('second();'); });

    await end();

    await waitFor(() => { expect(takesInput('Template code')).toBe(true); });
    expect(field('Template code').value).toBe('second();');
  });

  it("keeps a library's dialog open and closed to input while its save runs", async () => {
    await openTemplates();
    const end = heldSave('POST /code-templates/libraries', () => ok({ id: 'lib2', name: 'New', revision: 1 }));
    press('Library');
    type(/^Name/, 'New');
    press('Create');
    await sends(1);
    await waitFor(() => { expect(takesInput(/^Name/)).toBe(false); });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();

    await end();

    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });
});

describe('the collections', () => {
  const COLLECTION = { id: A, name: 'orders', description: '', indexedFields: ['accession'], defaultTtlSeconds: null, createdAt: AT, updatedAt: AT };

  it.each([
    ['a collection', '/collections', <CollectionsPage key="c" />, `PUT /collections/${A}`, 'Edit collection', 'Description', 'Update'],
    ['a record', `/collections/${A}/records`, <CollectionRecordsPage key="r" />, `PUT /collections/${A}/records/r1`, 'Edit record', 'Payload', 'Save'],
  ])('keeps the dialog of %s open and closed to input while its save runs', async (_what, address, element, route, edit, label, save) => {
    answers['GET /collections'] = () => ok([COLLECTION]);
    answers[`GET /collections/${A}`] = () => ok(COLLECTION);
    answers[`GET /collections/${A}/records`] = () => ok({ items: [{ id: 'r1', fields: { accession: 'A1' }, payload: 'p', expireAt: null, createdAt: AT }], total: 1 });
    open(address.replace(A, ':id'), address, element);
    fireEvent.click(await screen.findByRole('button', { name: edit }));
    const end = heldSave(route, () => ok({}));
    type(label, 'typed');
    press(save);
    await sends(1);
    await waitFor(() => { expect(takesInput(label)).toBe(false); });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();

    await end();

    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });
});
