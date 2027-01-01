// What someone typed stays until they save it or let it go, whatever a save or a new read of the same thing brings (#619, #633, D-441).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { lazy, StrictMode, Suspense, useState, type LazyExoticComponent, type ReactElement, type ReactNode } from 'react';
import { PERMISSIONS } from '@galvanigraph/core-models';
import { lightTheme } from '../../styles/theme.js';
import { getDestDefaultProperties } from '../../components/channels/destinations/connector-defaults.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { AlertEditorPage } from '../AlertEditorPage.js';
import { ChannelEditorPage } from '../ChannelEditorPage.js';
import { CodeTemplatePage } from '../CodeTemplatePage.js';
import { CollectionRecordsPage } from '../CollectionRecordsPage.js';
import { CollectionsPage } from '../CollectionsPage.js';
import { GlobalScriptsPage } from '../GlobalScriptsPage.js';
import { useChannelCrud } from '../../hooks/use-channel-crud.js';
import { ConfigMapPage } from '../ConfigMapPage.js';
import { DataSourcesPage } from '../DataSourcesPage.js';
import { EventsPage } from '../EventsPage.js';
import { GlobalMapPage } from '../GlobalMapPage.js';
import { BackupRestoreSection } from '../../components/system/BackupRestoreSection.js';
import { ResourcesPage } from '../ResourcesPage.js';
import { RoleEditorPage } from '../RoleEditorPage.js';
import { SettingsPage } from '../SettingsPage.js';
import { useNotificationStore } from '../../stores/notification.store.js';
import { REDACTED } from '../../lib/settings-catalog.js';
import { TagsPage } from '../TagsPage.js';
import { UsersPage } from '../UsersPage.js';
import { ChangePasswordDialog } from '../../components/account/ChangePasswordDialog.js';
import { NewChannelDialog } from '../../components/channels/NewChannelDialog.js';
import { CreateGroupDialog } from '../../components/dashboard/CreateGroupDialog.js';
import { EditGroupDialog } from '../../components/dashboard/EditGroupDialog.js';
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
/** A dialog that closes is gone in the next task. */
const THEME = createTheme(lightTheme, { transitions: { duration: { enteringScreen: 0, leavingScreen: 0 } } });
const ok = (data: unknown): Response => Response.json({ success: true, data });
const refused = (status: number, message: string): Response => Response.json({ success: false, error: { code: 'X', message } }, { status });

/** `GET /path` to what the server answers. A test replaces one to change what is stored. */
let answers: Record<string, Answer>;
let sent: Json[];
let client: QueryClient;
let router: ReturnType<typeof createMemoryRouter>;

/** `cached`: what other pages have read already. */
function open(path: string, address: string, element: ReactElement, cached: ReadonlyArray<readonly [readonly string[], unknown]> = []): void {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const [key, data] of cached) client.setQueryData(key, data);
  router = createMemoryRouter([
    // In a boundary, as App.tsx has every page: React keeps the page on screen until the next one's code has arrived.
    { path, element: <Suspense fallback={null}>{element}</Suspense> },
    { path: '/slow', element: <Suspense fallback={null}><SlowPage /></Suspense> },
    { path: '*', element: <p>Another page</p> },
  ], { initialEntries: [address] });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={THEME}>
        <RouterProvider router={router} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

/** A page whose code the test lets arrive, as on a slow connection. */
let SlowPage: LazyExoticComponent<() => ReactNode>;
let slowPageArrives: () => Promise<void>;
function holdSlowPage(): void {
  let arrive = (): void => undefined;
  const held = new Promise<void>((resolve) => { arrive = resolve; });
  SlowPage = lazy(async () => { await held; return { default: () => <p>The slow page</p> }; });
  slowPageArrives = async () => { await act(async () => { arrive(); await held; }); };
}

const nextTask = async (): Promise<void> => { await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); }); };

/** As when the browser comes back online. The query client tells the page in a later task. */
const readAgain = async (): Promise<void> => {
  await act(async () => { await client.invalidateQueries(); });
  await nextTask();
};

/** A save that runs until the test ends it. */
function heldSave(route: string, answer: Answer): () => Promise<void> {
  let end = (): void => undefined;
  const held = new Promise<void>((resolve) => { end = resolve; });
  answers[route] = async (body) => { await held; return answer(body); };
  return async () => { await act(async () => { end(); await held; }); };
}

async function chooseBackup(): Promise<HTMLElement> {
  const file = new File(['{"version":1}'], 'backup.json', { type: 'application/json' });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  return screen.findByRole('combobox', { name: 'Collision Mode' });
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
  holdSlowPage();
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
  onlineManager.setOnline(true);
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

  it('keeps what was saved, with the ids the server gave, when the connection is lost before the channel is read again', async () => {
    const destination = (storedChannel(A, '')['destinations'] as Json[])[0]!;
    await openChannel();
    answers[SAVE] = () => {
      onlineManager.setOnline(false);
      return ok({ ...storedChannel(A, 'ADT 2'), revision: 4, destinations: [{ ...destination, id: 'given' }] });
    };
    type(NAME, 'ADT 2');
    press('Save');
    await screen.findByText('Channel saved successfully.');
    expect([field(NAME).value, field('Revision').value]).toEqual(['ADT 2', '4']);

    onlineManager.setOnline(true);
    store({ name: 'ADT 2', revision: 4 });
    answers[SAVE] = () => ok({ ...storedChannel(A, 'ADT 3'), revision: 5 });
    type(NAME, 'ADT 3');
    press('Save');
    expect(await sends(2)).toMatchObject({ name: 'ADT 3', revision: 4, destinations: [{ id: 'given' }] });
  });

  it('opens a channel that another page has read already with its settings, and nothing to save', async () => {
    const properties = { channelFilter: 'kept' };
    const stored = { ...storedChannel(A, 'ADT in'), sourceConnectorType: 'CHANNEL', sourceConnectorProperties: properties };
    answers[READ] = () => ok(stored);
    answers[SAVE] = () => ok({ ...stored, revision: 4 });
    open('/channels/:id', `/channels/${A}`, <StrictMode><ChannelEditorPage /></StrictMode>, [[['channels', 'detail', A], stored]]);

    await waitFor(() => { expect(field(NAME).value).toBe('ADT in'); });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    type(NAME, 'ADT 2');
    press('Save');

    expect((await sends(1))['sourceConnectorProperties']).toEqual(properties);
  });

  it("shows someone else's settings of a destination whose type they changed", async () => {
    const destination = (storedChannel(A, '')['destinations'] as Json[])[0]!;
    await openChannel();
    fireEvent.click(screen.getByRole('tab', { name: 'Destinations' }));
    const properties = { url: 'http://partner.example/hl7', method: 'POST' };
    store({ revision: 9, destinations: [{ ...destination, connectorType: 'HTTP', properties }] });

    await readAgain();

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    answers[SAVE] = () => ok({ ...storedChannel(A, 'x'), revision: 10 });
    type('Destination Name', 'Renamed');
    press('Save');
    expect(await sends(1)).toMatchObject({ revision: 9, destinations: [{ name: 'Renamed', connectorType: 'HTTP', properties }] });
  });

  it('gives a destination of another type the defaults of that type', async () => {
    await openChannel();
    answers[SAVE] = () => ok({ ...storedChannel(A, 'x'), revision: 4 });
    fireEvent.click(screen.getByRole('tab', { name: 'Destinations' }));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Connector Type' }));
    fireEvent.click(screen.getByRole('option', { name: 'File' }));
    press('Save');

    expect(((await sends(1))['destinations'] as Json[])[0]).toMatchObject({ connectorType: 'FILE', properties: getDestDefaultProperties('FILE') });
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
  const SCRIPTS = { deploy: 'a();', undeploy: 'b();', preprocessor: '', postprocessor: '', languages: LANGUAGES, revisions: { deploy: 3, undeploy: 1, preprocessor: 0, postprocessor: 0 } };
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
    expect(await sends(1)).toEqual({ deploy: 'typed();', languages: { deploy: 'JAVASCRIPT' }, revisions: { deploy: 3 } });

    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true); });
    fireEvent.click(screen.getByRole('tab', { name: 'Undeploy' }));
    expect(field(UNDEPLOY).value).toBe('theirs();');
  });

  it('keeps a script that was typed on the version it was typed on, so that its save gets the conflict, and still has it after that', async () => {
    await openScripts();
    type(DEPLOY, 'typed();');
    store({ deploy: 'theirs();', revisions: { ...SCRIPTS.revisions, deploy: 4 } });
    await readAgain();
    answers['PUT /global-scripts'] = () => {
      store({ deploy: 'newer();' });
      return refused(409, 'The global deploy script has been modified by another user');
    };

    press('Save');

    expect(await sends(1)).toMatchObject({ revisions: { deploy: 3 } });
    await waitFor(() => { expect(takesInput(DEPLOY)).toBe(true); });
    // What the page shows when it is opened again.
    expect(client.getQueryData(['global-scripts'])).toMatchObject({ deploy: 'newer();' });
    expect(field(DEPLOY).value).toBe('typed();');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(false);
  });

  it('saves again after a save, on the version that one made', async () => {
    await openScripts();
    answers['PUT /global-scripts'] = () => {
      const saved = { ...SCRIPTS, deploy: 'one();', revisions: { ...SCRIPTS.revisions, deploy: 4 } };
      store(saved);
      return ok(saved);
    };
    type(DEPLOY, 'one();');
    press('Save');
    await sends(1);
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true); });

    type(DEPLOY, 'two();');
    press('Save');

    expect(await sends(2)).toMatchObject({ revisions: { deploy: 4 } });
  });

  it('offers no editor until the stored scripts are read, so none is replaced unseen', async () => {
    answers['GET /global-scripts'] = () => refused(503, 'Server is starting');
    open('/global-scripts', '/global-scripts', <GlobalScriptsPage />);
    await screen.findByText("Couldn't load global scripts");
    expect(screen.queryByLabelText(DEPLOY)).toBeNull();

    store({});
    press('Retry');

    expect(await screen.findByDisplayValue('a();')).toBeTruthy();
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
    answers['GET /code-templates'] = () => ok([template('first'), template('second', { libraryId: 'lib2' })]);
    answers['GET /code-templates/libraries'] = () => ok(['lib', 'lib2'].map((id) => ({ id, name: id, description: '', channelIds: null, revision: 1, createdAt: AT, updatedAt: AT })));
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

  it.each([
    ['template', 'DELETE /code-templates/first', (): void => { press('Delete'); }],
    ['library', 'DELETE /code-templates/libraries/lib', (): void => { fireEvent.click(screen.getAllByRole('button', { name: 'Delete library' })[0]!); }],
  ])('keeps what was typed in a template that was opened while the delete of another %s ran', async (_what, route, remove) => {
    await openTemplates();
    press('first');
    const end = heldSave(route, () => ok(null));
    remove();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await sends(1);
    await nextTask();
    press('second');
    type('Template code', 'typed();');

    await end();

    await screen.findByRole('button', { name: 'second' });
    await nextTask();
    expect(field('Template code').value).toBe('typed();');
  });

  it('stops asking to open a template once the library it is in has been deleted', async () => {
    await openTemplates();
    press('second');
    const end = heldSave('DELETE /code-templates/libraries/lib', () => ok(null));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete library' })[0]!);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await sends(1);
    await nextTask();
    type('Template code', 'typed();');
    press('first');
    await screen.findByText('You have unsaved template changes. Discard them?');

    await end();

    await waitFor(() => { expect(screen.queryByText('You have unsaved template changes. Discard them?')).toBeNull(); });
    expect(field('Template code').value).toBe('typed();');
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
    await nextTask();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();

    await end();

    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });
});

describe('the alert editor', () => {
  const NAME = 'Name';
  const ALERT = {
    id: A, name: 'Lab down', description: '', enabled: true, revision: 3, channelIds: [], actions: [], subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
    trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null }, createdAt: AT, updatedAt: AT,
  };
  const READ = `GET /alerts/${A}`;
  const SAVE = `PUT /alerts/${A}`;
  const store = (changes: Json): void => { answers[READ] = () => ok({ ...ALERT, ...changes }); };

  async function openAlert(cached: ReadonlyArray<readonly [readonly string[], unknown]> = []): Promise<void> {
    open('/alerts/:id', `/alerts/${A}`, <AlertEditorPage />, cached);
    await waitFor(() => { expect(field(NAME).value).not.toBe(''); });
  }

  it('keeps what was typed, on the version it was typed on, when a newer one is read', async () => {
    store({});
    await openAlert();
    answers[SAVE] = () => refused(409, 'Alert has been modified by another user');
    type(NAME, 'Lab is down');
    store({ name: 'Theirs', revision: 9 });

    await readAgain();

    expect(field(NAME).value).toBe('Lab is down');
    press('Save');
    expect(await sends(1)).toMatchObject({ name: 'Lab is down', revision: 3 });
    expect(await screen.findByText('Alert has been modified by another user')).toBeTruthy();
    expect(field(NAME).value).toBe('Lab is down');
  });

  it('reads the version that came between when a save is refused', async () => {
    store({});
    await openAlert();
    answers[SAVE] = () => { store({ name: 'Theirs', revision: 9 }); return refused(409, 'Alert has been modified by another user'); };
    type(NAME, 'Mine');
    press('Save');

    await waitFor(() => { expect(client.getQueryData(['alerts', 'detail', A])).toMatchObject({ name: 'Theirs', revision: 9 }); });
    expect(field(NAME).value).toBe('Mine');
  });

  it('shows the newest version while nothing is unsaved, and saves on it', async () => {
    store({ name: 'Theirs', revision: 9 });
    await openAlert([[['alerts', 'detail', A], ALERT]]);
    await readAgain();

    expect(field(NAME).value).toBe('Theirs');
    answers[SAVE] = () => ok({ ...ALERT, revision: 10 });
    type(NAME, 'Mine');
    press('Save');
    expect(await sends(1)).toMatchObject({ name: 'Mine', revision: 9 });
  });

  it('keeps the form with what was typed when the alert cannot be read again, and says so', async () => {
    store({});
    await openAlert();
    type(NAME, 'Lab is down');
    answers[READ] = () => refused(503, 'Server is starting');

    await readAgain();

    expect(screen.getByText('Server is starting')).toBeTruthy();
    expect(field(NAME).value).toBe('Lab is down');
  });

  it('takes no input while a save runs, and keeps what was saved when it cannot be read again', async () => {
    store({});
    await openAlert();
    const end = heldSave(SAVE, () => { answers[READ] = () => refused(503, 'Server is starting'); return ok({ ...ALERT, name: 'Lab is down', revision: 4 }); });
    type(NAME, 'Lab is down');
    press('Save');
    await sends(1);
    await waitFor(() => { expect(takesInput(NAME)).toBe(false); });

    await end();

    await waitFor(() => { expect(takesInput(NAME)).toBe(true); });
    expect(field(NAME).value).toBe('Lab is down');
    answers[SAVE] = () => ok({ ...ALERT, revision: 5 });
    type(NAME, 'Lab is up');
    press('Save');
    expect(await sends(2)).toMatchObject({ revision: 4 });
  });
});

describe('the role editor', () => {
  const NAME = /^Name/;
  const ROLE = { id: A, name: 'Night shift', description: 'Reads', permissions: ['channels:read'], admin: false, builtIn: false, holders: 0, revision: 4 };
  const SAVE = `PUT /roles/${A}`;
  const store = (...roles: Json[]): void => { answers['GET /roles'] = () => ok(roles); };

  async function openRole(): Promise<void> {
    store(ROLE);
    open('/roles/:id', `/roles/${A}`, <RoleEditorPage />);
    await waitFor(() => { expect(field(NAME).value).toBe('Night shift'); });
  }

  it('keeps what was typed when the role was changed elsewhere, and sends nothing else', async () => {
    await openRole();
    type(NAME, 'Night team');
    store({ ...ROLE, description: 'Theirs', permissions: [] });

    await readAgain();

    expect(field(NAME).value).toBe('Night team');
    answers[SAVE] = () => ok(ROLE);
    press('Save changes');
    expect(await sends(1)).toEqual({ name: 'Night team', revision: 4 });
  });

  it('says that the role was changed elsewhere when the save is refused, and shows that version once the edits are discarded', async () => {
    await openRole();
    type(NAME, 'Night team');
    answers[SAVE] = () => { store({ ...ROLE, name: 'Theirs', revision: 5 }); return refused(409, 'Role has been modified by another user'); };
    press('Save changes');

    expect(await screen.findByText('Role has been modified by another user')).toBeTruthy();
    expect(field(NAME).value).toBe('Night team');
    press('Discard');
    await waitFor(() => { expect(field(NAME).value).toBe('Theirs'); });
    expect(screen.queryByText('Role has been modified by another user')).toBeNull();
    answers[SAVE] = () => ok(ROLE);
    type(NAME, 'Night team');
    press('Save changes');
    expect(await sends(2)).toEqual({ name: 'Night team', revision: 5 });
  });

  it.each([
    ['cannot be read again, and says so', (): void => { answers['GET /roles'] = () => refused(503, 'Server is starting'); }, 'Server is starting'],
    ['is deleted elsewhere', (): void => { store(); }, null],
  ])('keeps the form with what was typed when the role %s', async (_what, change, says) => {
    await openRole();
    type(NAME, 'Night team');
    change();

    await readAgain();

    expect(field(NAME).value).toBe('Night team');
    if (says !== null) expect(screen.getByText(says)).toBeTruthy();
  });

  it('shows the newest version while nothing is unsaved', async () => {
    await openRole();
    store({ ...ROLE, name: 'Theirs' });

    await readAgain();

    expect(field(NAME).value).toBe('Theirs');
  });

  it('takes no input while a save runs', async () => {
    await openRole();
    const end = heldSave(SAVE, () => refused(503, 'Server is starting'));
    type(NAME, 'Night team');
    press('Save changes');
    await sends(1);
    await waitFor(() => { expect(takesInput(NAME)).toBe(false); });

    await end();

    await waitFor(() => { expect(takesInput(NAME)).toBe(true); });
    expect(field(NAME).value).toBe('Night team');
  });
});

describe('the settings', () => {
  const NAME = 'Server name';
  const setting = (key: string, value: string, type = 'string', revision = 1): Json => ({ id: key, key, value, revision, type, description: null, category: 'general', createdAt: AT, updatedAt: AT });
  const store = (name: string, prunerOn = 'false', cron = '0 3 * * *'): void => {
    answers['GET /settings'] = () => ok([setting('general.server_name', name), setting('pruner.enabled', prunerOn, 'boolean'), setting('pruner.cron_expression', cron)]);
  };
  const schedule = (enabled: unknown, cronExpression: unknown): Json => ({ enabled, cronExpression, revisions: { enabled: 2, cronExpression: 2 }, lastRunAt: null, lastRunResult: null });

  async function openSettings(prunerOn?: string): Promise<void> {
    store('Lab', prunerOn);
    open('/settings', '/settings', <SettingsPage />);
    await screen.findByLabelText(NAME);
  }

  it.each([
    ['the time leaves the pruner off', { enabled: 'true' }, { enabled: false, cronExpression: '0 3 * * *' },
      (): void => { type('Schedule', '30 1 * * *'); }, { cronExpression: '30 1 * * *', revisions: { cronExpression: 1 } }],
    ['whether it is on leaves the time', { enabled: 'false' }, { enabled: false, cronExpression: '0 5 * * *' },
      (): void => { fireEvent.click(screen.getByRole('switch', { name: 'Prune on a schedule' })); }, { enabled: true, revisions: { enabled: 1 } }],
  ])('of the pruner: a save of %s that a colleague set since the page was opened (#668)', async (_what, opened, theirs, change, saved) => {
    await openSettings(opened.enabled);
    const now = { ...theirs, ...saved };
    answers['PUT /admin/prune/schedule'] = () => {
      store('Lab', String(now.enabled), now.cronExpression);
      return ok(schedule(now.enabled, now.cronExpression));
    };
    change();
    press('Save changes');

    expect(await sends(1)).toEqual(saved);
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull(); });
    expect(screen.getByRole<HTMLInputElement>('switch', { name: 'Prune on a schedule' }).checked).toBe(now.enabled);
    expect(field('Schedule').value).toBe(now.cronExpression);
  });

  it('show what was saved when it cannot be read again, and save on it', async () => {
    await openSettings();
    answers['PUT /settings/bulk'] = () => ok([setting('general.server_name', 'Lab 2', 'string', 2)]);
    answers['PUT /admin/prune/schedule'] = (body) => ok(schedule(body['enabled'] ?? false, '30 1 * * *'));
    answers['GET /settings'] = () => refused(503, 'Server is starting');
    type(NAME, 'Lab 2');
    type('Schedule', '30 1 * * *');
    press('Save changes');
    await sends(2);
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull(); });

    expect(field(NAME).value).toBe('Lab 2');
    expect(field('Schedule').value).toBe('30 1 * * *');
    expect(await screen.findByText('Server is starting')).toBeTruthy();

    fireEvent.click(screen.getByRole('switch', { name: 'Prune on a schedule' }));
    press('Save changes');
    await sends(3);
    expect(sent[2]).toEqual({ enabled: true, revisions: { enabled: 2 } });
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull(); });

    type(NAME, 'Lab 3');
    press('Save changes');
    expect(await sends(4)).toMatchObject({ settings: [{ value: 'Lab 3', revision: 2 }] });
  });

  /** Each case has a reason of its own: the store leaves out a notice that comes again at once. */
  const notices = (): readonly string[] => useNotificationStore.getState().notifications.map((n) => n.message);

  it("say that all but the pruner's were saved when only its request failed, and keep only that one unsaved (#669)", async () => {
    const password = setting('smtp.auth_pass', REDACTED);
    await openSettings();
    const stored = (name: string): void => {
      answers['GET /settings'] = () => ok([setting('general.server_name', name), password, setting('pruner.enabled', 'false', 'boolean'), setting('pruner.cron_expression', '0 3 * * *')]);
    };
    stored('Lab');
    await readAgain();
    answers['PUT /settings/bulk'] = () => {
      stored('Lab 2');
      return ok([setting('general.server_name', 'Lab 2'), password]);
    };
    answers['PUT /admin/prune/schedule'] = () => refused(503, 'Server is starting');
    type(NAME, 'Lab 2');
    type('Password', 'typed');
    type('Schedule', '30 1 * * *');

    press('Save changes');

    await waitFor(() => { expect(notices()).toContain("Settings saved, except the pruner's: Server is starting"); });
    expect(screen.getAllByText('Edited')).toHaveLength(1);
    expect(field(NAME).value).toBe('Lab 2');
    expect(field('Schedule').value).toBe('30 1 * * *');
  });

  it.each([
    ['the pruner is all that was changed', 'Schedule', '30 1 * * *', 'Out of memory'],
    ['the first request failed', NAME, 'Lab 2', 'Out of disk'],
  ])('say that nothing was saved when %s', async (_when, label, value, reason) => {
    await openSettings();
    answers['PUT /settings/bulk'] = () => refused(503, reason);
    answers['PUT /admin/prune/schedule'] = () => refused(503, reason);
    type(label, value);

    press('Save changes');

    await waitFor(() => { expect(notices()).toContain(`Not saved: ${reason}`); });
    expect(field(label).value).toBe(value);
  });

  it('keep what was typed over a change made elsewhere, show that change, and save over it only once it was seen (#655)', async () => {
    const message = 'Setting "general.server_name" has been modified by another user';
    const theirs = 'Server name has been modified by another user. Stored now: Theirs';
    await openSettings();
    type(NAME, 'Typed');
    answers['PUT /settings/bulk'] = () => {
      answers['GET /settings'] = () => ok([setting('general.server_name', 'Theirs', 'string', 2)]);
      return refused(409, message);
    };
    press('Save changes');

    expect(await sends(1)).toMatchObject({ settings: [{ value: 'Typed', revision: 1 }] });
    await waitFor(() => { expect(notices()).toContain(`Not saved: ${message}`); });
    expect(await screen.findByText(theirs)).toBeTruthy();
    expect(field(NAME).value).toBe('Typed');
    type(NAME, 'Typed on');
    expect(screen.getByText(theirs)).toBeTruthy();
    press('Save changes');
    expect(await sends(2)).toMatchObject({ settings: [{ value: 'Typed on', revision: 1 }] });
    await waitFor(() => { expect(takesInput(NAME)).toBe(true); });

    press('Use stored value of Server name');
    expect(field(NAME).value).toBe('Theirs');
    expect(screen.queryByText(theirs)).toBeNull();
    type(NAME, 'Typed again');
    press('Save changes');
    expect(await sends(3)).toMatchObject({ settings: [{ value: 'Typed again', revision: 2 }] });
  });

  it.each([
    // Turned off and on again meanwhile: a switch that stands as it was turned is no edit.
    ['a switch', setting('pruner.enabled', 'true', 'boolean', 3), setting('pruner.enabled', 'true', 'boolean', 1), 'Prune on a schedule', 'on'],
    ['a secret', setting('smtp.auth_pass', REDACTED, 'password', 2), setting('smtp.auth_pass', '', 'password', 1), 'Password', 'a value that is never shown'],
    ['a secret that is gone', setting('smtp.auth_pass', '', 'password', 2), setting('smtp.auth_pass', REDACTED, 'password', 1), 'Password', 'nothing'],
    ['a CA', setting('smtp.ca_cert_id', A, 'string', 2), setting('smtp.ca_cert_id', '', 'string', 1), 'Trust CA', 'Hospital CA'],
  ])('show %s that somebody else changed as it is read, not as it is stored, and go to its field once that is used', async (_what, theirs, before, label, shown) => {
    answers['GET /certificates'] = () => ok([{ id: A, name: 'Hospital CA', type: 'CA' }, { id: 'b', name: 'Lab CA', type: 'CA' }]);
    answers['GET /settings'] = () => ok([before]);
    open('/settings', '/settings', <SettingsPage />);
    const input = await screen.findByLabelText(label, { selector: 'input' });
    if (label === 'Trust CA') {
      fireEvent.mouseDown(input);
      fireEvent.click(await screen.findByRole('option', { name: 'Lab CA' }));
    } else if (label === 'Password') type(label, 'typed');
    else fireEvent.click(input);
    answers['GET /settings'] = () => ok([theirs]);

    await readAgain();

    expect(await screen.findByText(`${label} has been modified by another user. Stored now: ${shown}`)).toBeTruthy();
    press(`Use stored value of ${label}`);
    expect(document.activeElement).toBe(screen.getByLabelText(label, { selector: 'input' }));
  });

  it('keep what was typed when a restore has them read again, and show what it stored once that is discarded (#680)', async () => {
    store('Lab');
    open('/settings', '/settings', <><SettingsPage /><BackupRestoreSection /></>);
    await screen.findByLabelText(NAME);
    type(NAME, 'Typed');
    answers['POST /system/backup'] = () => {
      store('Restored');
      return ok({ sections: [], totalCreated: 0, totalUpdated: 1, totalSkipped: 0, totalErrors: 0 });
    };

    await chooseBackup();
    press('Restore');
    await screen.findByText(/^Restore complete/);
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    await nextTask();

    expect(field(NAME).value).toBe('Typed');
    press('Discard');
    expect(field(NAME).value).toBe('Restored');
  });

  it('show the newest value of one that was typed and then put back', async () => {
    await openSettings();
    type(NAME, 'Lab 3');
    type(NAME, 'Lab');
    store('Theirs');

    await readAgain();

    expect(field(NAME).value).toBe('Theirs');
  });

  it('take no input while a save runs', async () => {
    await openSettings();
    const end = heldSave('PUT /settings/bulk', () => { store('Lab 2'); return ok([setting('general.server_name', 'Lab 2')]); });
    type(NAME, 'Lab 2');
    press('Save changes');
    await sends(1);
    await waitFor(() => { expect(takesInput(NAME)).toBe(false); });

    await end();

    await waitFor(() => { expect(takesInput(NAME)).toBe(true); });
    expect(field(NAME).value).toBe('Lab 2');
  });
});

/** A dialog that its page opens and closes. */
function Shown({ dialog }: { readonly dialog: (close: () => void) => ReactNode }): ReactNode {
  const [open, setOpen] = useState(true);
  return open ? dialog(() => { setOpen(false); }) : null;
}

function CloneButton(): ReactNode {
  const { onClone, dialogs } = useChannelCrud();
  return <><button onClick={() => { onClone(A, 'Lab feed'); }}>Clone the lab feed</button>{dialogs}</>;
}

describe('the dialogs', () => {
  const GROUP = { id: A, name: 'Lab', description: '', revision: 1, memberCount: 0, createdAt: AT, updatedAt: AT };
  const SOURCE = {
    id: A, name: 'lis', description: '', driver: 'postgres', host: 'db.example.test', port: 5432, database: 'lis', user: 'reader', readOnly: true, tls: true, serverPublicKey: '',
    maxConnections: 5, statementTimeoutMs: 1000, maxRows: 100, createdAt: AT, updatedAt: AT,
  };
  const USER = { id: A, username: 'kpatel', email: 'kpatel@example.test', firstName: 'K', lastName: 'Patel', role: 'Viewer', enabled: true, lastLoginAt: null, createdAt: AT, updatedAt: AT };
  const COLLECTION = { id: A, name: 'orders', description: '', indexedFields: ['accession'], defaultTtlSeconds: null, revision: 1, createdAt: AT, updatedAt: AT };
  const RECORD = { id: 'r1', fields: { accession: 'A1' }, payload: 'p', expireAt: null, revision: 1, createdAt: AT };
  const RESOURCE = { id: A, name: 'units.txt', description: '', mimeType: 'text/plain', sizeBytes: 2, createdAt: AT, updatedAt: AT };

  it.each([
    ['a collection', '/collections', <CollectionsPage key="c" />, `PUT /collections/${A}`, 'Edit collection', 'Description', 'Update',
      (theirs: string | null): void => { answers['GET /collections'] = () => ok([theirs === null ? COLLECTION : { ...COLLECTION, description: theirs, revision: 2 }]); }],
    ['a record', `/collections/${A}/records`, <CollectionRecordsPage key="r" />, `PUT /collections/${A}/records/r1`, 'Edit record', 'Payload', 'Save',
      (theirs: string | null): void => { answers[`GET /collections/${A}/records`] = () => ok({ items: [theirs === null ? RECORD : { ...RECORD, payload: theirs, revision: 2 }], total: 1 }); }],
  ])('saves %s on the version its dialog was filled from, and after a conflict opens the one that came between', async (_what, address, element, route, edit, label, save, store) => {
    answers[`GET /collections/${A}`] = () => ok(COLLECTION);
    store(null);
    open(address.replace(A, ':id'), address, element);
    fireEvent.click(await screen.findByRole('button', { name: edit }));
    type(label, 'typed');
    answers[route] = () => { store('theirs'); return refused(409, 'It has been modified by another user'); };

    press(save);

    expect(await sends(1)).toMatchObject({ revision: 1 });
    expect(await screen.findByText('It has been modified by another user')).toBeTruthy();
    expect(field(label).value).toBe('typed');

    press('Cancel');
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    fireEvent.click(screen.getByRole('button', { name: edit }));
    expect(field(label).value).toBe('theirs');
    press(save);
    expect(await sends(2)).toMatchObject({ revision: 2 });
  });

  it.each([
    ['a resource', '/resources', <ResourcesPage key="s" />, `PUT /resources/${A}`, 'Edit resource', 'Description', 'Update'],
    ['a collection', '/collections', <CollectionsPage key="c" />, `PUT /collections/${A}`, 'Edit collection', 'Description', 'Update'],
    ['a tag', '/tags', <TagsPage key="t" />, `PUT /tags/${A}`, 'Edit tag', 'Name', 'Update'],
    ['a data source', '/datasources', <DataSourcesPage key="d" />, `PUT /datasources/${A}`, 'Edit data source', 'Name', 'Update'],
    ['a configuration map value', '/config-map', <ConfigMapPage key="m" />, 'PUT /config-map/flags/acks', 'Edit entry', 'Value', 'Save'],
    ['a global map value', '/global-map', <GlobalMapPage key="g" />, 'PUT /global-map/last', 'Edit entry', 'Value', 'Save'],
    ['a user', '/users', <UsersPage key="u" />, `PUT /users/${A}`, 'Edit user', 'First Name', 'Save'],
    ['a new group', '/', <Shown key="ng" dialog={(close) => <CreateGroupDialog open onClose={close} />} />, 'POST /channel-groups', null, /^Name/, 'Create'],
    ['a group', '/', <Shown key="eg" dialog={(close) => <EditGroupDialog group={GROUP} onClose={close} />} />, `PUT /channel-groups/${A}`, null, 'Description', 'Save'],
    ['a new channel', '/', <Shown key="nc" dialog={(close) => <NewChannelDialog open onClose={close} />} />, 'POST /channels', null, /^Channel Name/, 'Create'],
    ['a cloned channel', '/', <CloneButton key="cl" />, `POST /channels/${A}/clone`, 'Clone the lab feed', 'New Channel Name', 'Clone'],
    ['a record', `/collections/${A}/records`, <CollectionRecordsPage key="r" />, `PUT /collections/${A}/records/r1`, 'Edit record', 'Payload', 'Save'],
  ])('keeps the dialog of %s open and closed to input while its save runs', async (_what, address, element, route, edit, label, save) => {
    answers['GET /tags'] = () => ok([{ id: A, name: 'lab', color: '#336699', createdAt: AT }]);
    answers['GET /tags/assignments'] = () => ok([]);
    answers['GET /datasources'] = () => ok([SOURCE]);
    answers['GET /config-map'] = () => ok([{ category: 'flags', name: 'acks', value: 'on' }]);
    answers['GET /global-map'] = () => ok([{ key: 'last', value: '1', updatedAt: AT }]);
    answers['GET /users'] = () => ok([USER]);
    answers['GET /resources'] = () => ok([RESOURCE]);
    answers[`GET /resources/${A}`] = () => ok({ ...RESOURCE, content: 'mg' });
    answers['GET /collections'] = () => ok([COLLECTION]);
    answers[`GET /collections/${A}`] = () => ok(COLLECTION);
    answers[`GET /collections/${A}/records`] = () => ok({ items: [RECORD], total: 1 });
    open(address.replace(A, ':id'), address, element);
    if (edit !== null) fireEvent.click(await screen.findByRole('button', { name: edit }));
    const end = heldSave(route, () => ok({}));
    type(label, 'typed');
    press(save);
    await sends(1);
    await waitFor(() => { expect(takesInput(label)).toBe(false); });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await nextTask();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();

    await end();

    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it.each([
    ['a configuration map value', '/config-map', <ConfigMapPage key="m" />, 'PUT /config-map/flags/acks'],
    ['a global map value', '/global-map', <GlobalMapPage key="g" />, 'PUT /global-map/last'],
  ])('saves %s with the line ends it had, and says so when it cannot', async (_what, address, element, route) => {
    const store = (value: string): void => {
      answers['GET /config-map'] = () => ok([{ category: 'flags', name: 'acks', value }]);
      answers['GET /global-map'] = () => ok([{ key: 'last', value, updatedAt: AT }]);
    };
    store('MSH|1\rPID|1\r');
    answers[route] = () => { store('a\r\nb\nc'); return ok({}); };
    open(address, address, element);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit entry' }));
    expect(screen.queryByText(/mixes line ends/)).toBeNull();
    type('Value', 'MSH|1\nPID|2\n');
    press('Save');
    expect(await sends(1)).toMatchObject({ value: 'MSH|1\rPID|2\r' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    await readAgain();

    press('Edit entry');
    expect(screen.getByText(/mixes line ends/)).toBeTruthy();
    type('Value', 'a\nb\nd');
    press('Save');
    expect(await sends(2)).toMatchObject({ value: 'a\nb\nd' });
  });

  it('keeps the dialog of a user open and closed to input until the last request of its save, the access, is done', async () => {
    const access = { id: 'as1', roleId: 'r1', roleName: 'Viewer', groupIds: null, expiresAt: null, reason: null, live: true, createdAt: AT };
    answers['GET /users'] = () => ok([USER]);
    answers['GET /roles'] = () => ok([{ id: 'r1', name: 'Viewer', description: '', permissions: ['channels:read'], admin: false, builtIn: true, holders: 1, revision: 1 }]);
    answers[`GET /users/${A}/assignments`] = () => ok([access]);
    open('/users', '/users', <UsersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit user' }));
    await screen.findByLabelText('Reason');
    const end = heldSave(`PUT /users/${A}/assignments`, () => ok([{ ...access, reason: 'Night shift' }]));
    type('Reason', 'Night shift');
    press('Save');
    await sends(1);

    await waitFor(() => { expect(takesInput('Reason')).toBe(false); });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);

    await end();
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('keeps the dialog of an event purge open and closed to input while it runs', async () => {
    answers['GET /events'] = () => ok({ data: [], pagination: { page: 1, pageSize: 25, total: 0, totalPages: 0 } });
    open('/events', '/events', <EventsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Purge old events' }));
    const end = heldSave('DELETE /events', () => ok({ deleted: 2 }));
    type('Days', '30');
    press('Purge');
    await sends(1);

    await waitFor(() => { expect(takesInput('Days')).toBe(false); });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await nextTask();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();

    await end();
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it.each([
    ['works', (): Response => ok({ sections: [], totalCreated: 0, totalUpdated: 2, totalSkipped: 0, totalErrors: 0 }), /^Restore complete/],
    ['fails', (): Response => refused(503, 'Server is starting'), 'Restore failed: Server is starting'],
  ])('keeps the dialog of a restore open and closed to input until it %s', async (_how, answer, outcome) => {
    open('/', '/', <BackupRestoreSection />);
    const mode = await chooseBackup();
    const end = heldSave('POST /system/backup', answer);
    press('Restore');
    await sends(1);

    await waitFor(() => { expect(mode.closest('[inert]')).not.toBeNull(); });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await nextTask();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Restoring...' }).disabled).toBe(true);

    await end();
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(screen.getByText(outcome)).toBeTruthy();
  });

  it('keeps the dialog of your own password open and closed to input while its save runs', async () => {
    open('/', '/', <Shown dialog={(close) => <ChangePasswordDialog open onClose={close} />} />);
    const end = heldSave('POST /users/me/password', () => ok({}));
    for (const label of [/^Current Password/, /^New Password/, /^Confirm New Password/]) type(label, 'long enough 1');
    press('Change Password');
    await sends(1);

    await waitFor(() => { expect(takesInput(/^New Password/)).toBe(false); });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await nextTask();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();

    await end();
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });
});

describe('leaving an editor while its save runs (#654)', () => {
  const NAME = /^(Channel )?Name/;
  const EDITORS = {
    channels: { element: <ChannelEditorPage />, save: 'Save' },
    alerts: { element: <AlertEditorPage />, save: 'Save' },
    roles: { element: <RoleEditorPage />, save: 'Save changes' },
  };
  const ALERT = {
    id: A, name: 'Lab errors', description: '', enabled: true, revision: 3, channelIds: [], actions: [], subjectTemplate: null, bodyTemplate: null,
    reAlertIntervalMs: null, maxAlerts: null, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null }, createdAt: AT, updatedAt: AT,
  };
  const ROLE = { id: A, name: 'Night shift', description: 'Reads', permissions: ['channels:read'], admin: false, builtIn: false, holders: 0, revision: 4 };
  const leave = async (to = '/elsewhere'): Promise<void> => { await act(async () => { await router.navigate(to); }); };

  async function saving(what: keyof typeof EDITORS, answer: Answer): Promise<() => Promise<void>> {
    answers[`GET /alerts/${A}`] = () => ok(ALERT);
    answers[`GET /channels/${A}`] = () => ok(storedChannel(A, 'ADT in'));
    answers['GET /roles'] = () => ok([ROLE]);
    open(`/${what}/:id`, `/${what}/${A}`, EDITORS[what].element);
    await screen.findByLabelText(NAME);
    await waitFor(() => { expect(field(NAME).value).not.toBe(''); });
    type(NAME, 'Typed');
    const end = heldSave(`PUT /${what}/${A}`, answer);
    press(EDITORS[what].save);
    await sends(1);
    return end;
  }

  it.each(['channels', 'alerts', 'roles'] as const)('of %s asks first, so a save that fails takes nothing with it', async (what) => {
    const end = await saving(what, () => refused(503, 'Server is starting'));
    await leave();
    expect(await screen.findByRole('button', { name: 'Leave' })).toBeTruthy();

    await end();
    press('Stay');

    expect(await screen.findByText('Server is starting')).toBeTruthy();
    expect(field(NAME).value).toBe('Typed');
  });

  it.each(['channels', 'alerts'] as const)('of %s goes on to the other page once the save has worked', async (what) => {
    const end = await saving(what, () => ok({ ...(what === 'alerts' ? ALERT : storedChannel(A, 'Typed')), name: 'Typed', revision: 4 }));
    await leave();
    expect(await screen.findByRole('button', { name: 'Leave' })).toBeTruthy();

    await end();

    expect(await screen.findByText('Another page')).toBeTruthy();
  });

  it.each(['channels', 'alerts', 'roles'] as const)('of %s and answering with Leave opens the page once, also when the save works before that page has loaded', async (what) => {
    const end = await saving(what, () => ok({ ...ALERT, ...(what === 'channels' ? storedChannel(A, 'Typed') : ROLE), revision: 4 }));
    await leave('/slow');
    press('Leave');
    const name = field(NAME);
    await end();
    await nextTask();
    // An error in a page takes it off the screen, and the router may then put up a new one.
    expect(name.isConnected).toBe(true);

    await slowPageArrives();

    expect(await screen.findByText('The slow page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/slow');
  });

  it.each(['channels', 'alerts', 'roles'] as const)('of %s leaves no question on screen once the save has worked, while the other page still loads', async (what) => {
    const end = await saving(what, () => ok({ ...ALERT, ...(what === 'channels' ? storedChannel(A, 'Typed') : ROLE), revision: 4 }));
    await leave('/slow');
    expect(await screen.findByRole('button', { name: 'Leave' })).toBeTruthy();

    await end();

    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull(); });
    await slowPageArrives();
    expect(await screen.findByText('The slow page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/slow');
  });

  const TEMPLATE = { id: 'first', libraryId: 'lib', name: 'first', description: '', type: 'FUNCTION', language: 'JAVASCRIPT', code: 'a();', contexts: [], revision: 1, createdAt: AT, updatedAt: AT };
  const SCRIPTS = { deploy: 'a();', undeploy: '', preprocessor: '', postprocessor: '', languages: {}, revisions: { deploy: 1, undeploy: 0, preprocessor: 0, postprocessor: 0 } };
  const SERVER_NAME = { id: 'n', key: 'general.server_name', value: 'Lab', type: 'string', description: null, category: 'general', createdAt: AT, updatedAt: AT };
  const PAGES = {
    settings: {
      element: <SettingsPage />, label: 'Server name', save: 'Save changes', route: 'PUT /settings/bulk', leave: 'Leave', stay: 'Stay',
      saved: (): Response => ok([{ ...SERVER_NAME, value: 'typed' }]),
    },
    'global-scripts': {
      element: <GlobalScriptsPage />, label: 'Global deploy script', save: 'Save', route: 'PUT /global-scripts', leave: 'Leave', stay: 'Stay',
      saved: (): Response => ok({ ...SCRIPTS, deploy: 'typed' }),
    },
    'code-templates': {
      element: <CodeTemplatePage />, label: 'Template code', save: 'Save', route: 'PUT /code-templates/first', leave: 'Discard', stay: 'Keep Editing',
      saved: (): Response => ok({ ...TEMPLATE, code: 'typed', revision: 2 }),
    },
  };

  async function savingPage(what: keyof typeof PAGES, answer: Answer): Promise<() => Promise<void>> {
    const page = PAGES[what];
    answers['GET /settings'] = () => ok([SERVER_NAME]);
    answers['GET /global-scripts'] = () => ok(SCRIPTS);
    answers['GET /code-templates'] = () => ok([TEMPLATE, { ...TEMPLATE, id: 'second', name: 'second', code: 'b();' }]);
    answers['GET /code-templates/libraries'] = () => ok([{ id: 'lib', name: 'lib', description: '', channelIds: null, revision: 1, createdAt: AT, updatedAt: AT }]);
    open(`/${what}`, `/${what}`, page.element);
    if (what === 'code-templates') fireEvent.click(await screen.findByRole('button', { name: 'first' }));
    await screen.findByLabelText(page.label);
    type(page.label, 'typed');
    const end = heldSave(page.route, answer);
    press(page.save);
    await sends(1);
    return end;
  }

  it.each(['settings', 'global-scripts', 'code-templates'] as const)('of the %s asks, and answers that itself once the save has worked (#665)', async (what) => {
    const end = await savingPage(what, PAGES[what].saved);
    await leave('/slow');
    expect(await screen.findByRole('button', { name: PAGES[what].leave })).toBeTruthy();

    await end();

    await waitFor(() => { expect(screen.queryByRole('button', { name: PAGES[what].leave })).toBeNull(); });
    await slowPageArrives();
    expect(await screen.findByText('The slow page')).toBeTruthy();
  });

  it.each(['settings', 'global-scripts', 'code-templates'] as const)('of the %s keeps asking when the save fails, and what was typed', async (what) => {
    const end = await savingPage(what, () => refused(503, 'Server is starting'));
    await leave();
    await screen.findByRole('button', { name: PAGES[what].leave });

    await end();
    await nextTask();

    press(PAGES[what].stay);
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(field(PAGES[what].label).value).toBe('typed');
    await leave();
    press(PAGES[what].leave);
    expect(await screen.findByText('Another page')).toBeTruthy();
  });

  it('of a code template opens the other template that was asked for once the save has worked', async () => {
    const end = await savingPage('code-templates', PAGES['code-templates'].saved);
    press('second');
    expect(await screen.findByText('You have unsaved template changes. Discard them?')).toBeTruthy();

    await end();

    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(field('Template code').value).toBe('b();');
  });

  it('of a new alert and answering with Leave stays on the other page when the alert is created', async () => {
    open('/alerts/new', '/alerts/new', <AlertEditorPage />);
    type(NAME, 'Typed');
    const end = heldSave('POST /alerts', () => ok({ ...ALERT, name: 'Typed' }));
    press('Create');
    await sends(1);
    await leave();
    press('Leave');
    expect(await screen.findByText('Another page')).toBeTruthy();

    await end();
    await nextTask();

    expect(router.state.location.pathname).toBe('/elsewhere');
  });

  it('of a role goes to the roles without a question once the save has worked', async () => {
    const end = await saving('roles', () => ok(ROLE));

    await end();

    expect(await screen.findByText('Another page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/roles');
  });

  it('opens a new channel without a question once it was saved', async () => {
    answers['POST /channels'] = () => ok(storedChannel(A, 'Typed'));
    answers[`GET /channels/${A}`] = () => ok(storedChannel(A, 'Typed'));
    open('/channels/new', '/channels/new', <ChannelEditorPage />);
    type(NAME, 'Typed');
    press('Create');

    await waitFor(() => { expect(router.state.location.pathname).toBe(`/channels/${A}`); });
  });

  it('opens a new alert without a question once it was saved', async () => {
    answers['POST /alerts'] = () => ok({ ...ALERT, name: 'Typed' });
    answers[`GET /alerts/${A}`] = () => ok({ ...ALERT, name: 'Typed' });
    open('/alerts/new', '/alerts/new', <AlertEditorPage />);
    type(NAME, 'Typed');
    press('Create');

    await waitFor(() => { expect(router.state.location.pathname).toBe(`/alerts/${A}`); });
  });
});
