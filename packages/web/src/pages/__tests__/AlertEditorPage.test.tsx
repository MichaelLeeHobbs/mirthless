import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WEBHOOK_PRESETS } from '@galvanigraph/core-models';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { darkTheme } from '../../styles/theme.js';

const navigateMock = vi.fn();
const createMutateAsync = vi.fn();
const updateMutateAsync = vi.fn();
let params: { id?: string } = {}; // no id -> create mode
let stored: Record<string, unknown> | undefined;
let channelsError: Error | null = null;
let saving = false;

vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();
  return {
    ...actual,
    useParams: () => params,
    useNavigate: () => navigateMock,
    useBlocker: () => ({ state: 'unblocked', reset: vi.fn(), proceed: vi.fn() }),
  };
});

vi.mock('../../hooks/use-beforeunload.js', () => ({
  useBeforeUnload: () => undefined,
}));

vi.mock('../../hooks/use-alerts.js', () => ({
  useAlert: () => ({ data: stored, isLoading: false, isError: false, error: null }),
  useCreateAlert: () => ({ mutateAsync: createMutateAsync, isPending: false }),
  useUpdateAlert: () => ({ mutateAsync: updateMutateAsync, isPending: saving }),
}));

vi.mock('../../hooks/use-channels.js', () => ({
  useChannels: () => (channelsError
    ? { data: undefined, isLoading: false, error: channelsError }
    : { data: [{ id: 'c1', name: 'ADT In' }, { id: 'c2', name: 'Orders Out' }], isLoading: false, error: null }),
  useChannel: (id: string | null) => ({ data: id === null ? undefined : { id, destinations: [{ metaDataId: 1, name: 'Lab' }, { metaDataId: 2, name: 'Archive' }] }, error: null }),
}));

import { AlertEditorPage } from '../AlertEditorPage.js';

function renderPage(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node: ReactElement = (
    <QueryClientProvider client={client}>
      <ThemeProvider theme={darkTheme}>
        <MemoryRouter>
          <AlertEditorPage />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>
  );
  render(node);
}

beforeEach(() => {
  navigateMock.mockReset();
  createMutateAsync.mockReset();
  updateMutateAsync.mockReset();
  params = {};
  stored = undefined;
  channelsError = null;
  saving = false;
});
afterEach(() => { cleanup(); });

describe('AlertEditorPage (create mode)', () => {
  it('renders the create header and all editor sections', () => {
    renderPage();

    expect(screen.getByRole('heading', { name: 'New Alert' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create' })).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'General' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Trigger' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Channels' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Actions' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Notification Templates' })).toBeTruthy();
  });

  it('updates the name field on typing', () => {
    renderPage();
    const name = screen.getByLabelText(/Name/) as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Nightly errors' } });
    expect(name.value).toBe('Nightly errors');
  });

  it('updates trigger regex state on typing', () => {
    renderPage();
    const regex = screen.getByLabelText(/Regex Filter/) as HTMLInputElement;
    fireEvent.change(regex, { target: { value: 'ERR.*' } });
    // The parent owns trigger state; a re-render reflecting the value proves
    // the onChange -> setTrigger -> controlled-value round trip works.
    expect(regex.value).toBe('ERR.*');
  });

  it('toggles an error-event-type checkbox in the trigger section', () => {
    renderPage();
    const any = screen.getByRole('checkbox', { name: 'Any' }) as HTMLInputElement;
    const src = screen.getByRole('checkbox', { name: 'Source connector' }) as HTMLInputElement;
    expect(any.checked).toBe(true);
    expect(src.checked).toBe(false);

    fireEvent.click(src);
    expect(src.checked).toBe(true);
  });

  it('adds an action row when Add Action is clicked', () => {
    renderPage();
    expect(screen.getByText(/No actions configured/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Add Action/ }));

    expect(screen.getByText('Action 1')).toBeTruthy();
    const typeField = screen.getByLabelText('Type');
    expect(within(typeField.closest('.MuiFormControl-root') as HTMLElement).getByText('Email')).toBeTruthy();
  });
});

describe('AlertEditorPage: the channels of a stored alert (#598)', () => {
  const ID = 'a0000000-0000-4000-8000-000000000001';

  function open(channelIds: readonly string[], actions: readonly unknown[] = [], trigger: unknown = { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null }, failures: readonly unknown[] = []): void {
    params = { id: ID };
    stored = {
      id: ID, name: 'Lab feed', description: '', enabled: true, revision: 3, channelIds, actions, trigger, failures,
      subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
    };
    updateMutateAsync.mockResolvedValue(stored);
    renderPage();
  }
  function pick(field: string, option: string): void {
    fireEvent.mouseDown(screen.getByRole('combobox', { name: field }));
    fireEvent.click(screen.getByRole('option', { name: option }));
  }
  async function saved(): Promise<unknown> {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => { expect(updateMutateAsync).toHaveBeenCalledTimes(1); });
    return (updateMutateAsync.mock.calls[0]?.[0] as { input: unknown }).input;
  }

  it('keeps one that is not in the list when another is chosen', async () => {
    open(['hidden']);
    pick('Watched channels', 'ADT In');
    expect(await saved()).toMatchObject({ channelIds: ['hidden', 'c1'], revision: 3 });
  });

  it('refuses to save with none chosen, which the server would take as every channel', async () => {
    open(['c1']);
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Watched channels' }), { key: 'Backspace' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Choose the channels this alert watches, or set it to every channel.')).toBeTruthy();
    expect(updateMutateAsync).not.toHaveBeenCalled();

    pick('Channels', 'Every channel');
    expect(await saved()).toMatchObject({ channelIds: [] });
  });

  it('sends the revision its form was filled from, not one that arrived later, and after a save the one the server gave', async () => {
    open(['c1']);
    // Someone else's change arrives. With its revision, this save would undo it unseen.
    stored = { ...stored, revision: 4, channelIds: ['c1', 'c2'] };
    updateMutateAsync.mockResolvedValue({ ...stored, revision: 5 });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lab feed 2' } });
    expect(await saved()).toMatchObject({ channelIds: ['c1'], revision: 3 });

    await screen.findByText('Alert saved successfully.');
    updateMutateAsync.mockClear();
    pick('Watched channels', 'Orders Out');
    expect(await saved()).toMatchObject({ channelIds: ['c1', 'c2'], revision: 5 });
  });

  it('has nothing unsaved after a save, and shows what was saved', async () => {
    open(['c1']);
    updateMutateAsync.mockResolvedValue({ ...stored, revision: 4 });
    const save = (): HTMLButtonElement => screen.getByRole('button', { name: 'Save' });
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lab feed 2' } });
    pick('Watched channels', 'Orders Out');
    await saved();

    await screen.findByText('Alert saved successfully.');
    expect(save().disabled).toBe(true);
    expect(screen.getByRole('heading', { name: 'Lab feed 2' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lab feed' } });
    expect(save().disabled).toBe(false);
  });

  it('takes no change while a save is running, which the save would then undo', () => {
    const takesChanges = (): boolean => screen.getByLabelText(/^Name/).closest('[inert]') === null
      && screen.getByRole('combobox', { name: 'Watched channels', hidden: true }).closest('[inert]') === null;
    saving = true;
    open(['c1']);
    expect(takesChanges()).toBe(false);

    cleanup();
    saving = false;
    open(['c1']);
    expect(takesChanges()).toBe(true);
  });

  const QUEUE = { type: 'QUEUE_DEPTH', depth: { moreThan: 50, forMinutes: 5 }, oldestMinutes: null, destination: 2 };

  it('saves the trigger it was opened with, when only the name changes', async () => {
    open(['c1'], [], QUEUE);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lab queue' } });
    expect(await saved()).toMatchObject({ trigger: QUEUE });
  });

  it('watches every queue once the alert is for another channel, whose destinations are others', async () => {
    open(['c1'], [], QUEUE);
    pick('Watched channels', 'Orders Out');
    expect(await saved()).toMatchObject({ channelIds: ['c1', 'c2'], trigger: { ...QUEUE, destination: null } });
  });

  it('saves nothing while a field of the trigger is wrong, and says so', async () => {
    open(['c1'], [], QUEUE);
    fireEvent.change(screen.getByLabelText('For this many minutes'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Correct the marked fields of the trigger.')).toBeTruthy();
    expect(updateMutateAsync).not.toHaveBeenCalled();
  });

  it('shows an alert that watches every channel as that', () => {
    open([]);
    expect(screen.getByRole('combobox', { name: 'Channels' }).textContent).toBe('Every channel');
  });

  it('keeps and names the lack of an action\'s channel that is not in the list', async () => {
    open([], [{ id: 'x', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'hidden' } }]);
    expect(screen.getByText(/^This action has a channel that is not in your list/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lab feed 2' } });
    expect(await saved()).toMatchObject({ actions: [{ type: 'CHANNEL', channelId: 'hidden' }] });
  });

  it('shows at the action itself that its last alert did not arrive, and sends each action with its id (#336)', async () => {
    open(['c1'], [
      { id: 'x1', actionType: 'EMAIL', recipients: ['oncall@example.test'], properties: null },
      { id: 'x2', actionType: 'EMAIL', recipients: ['lead@example.test'], properties: null },
    ], undefined, [{ actionId: 'x2', at: '2026-12-22T09:00:00.000Z', attempts: 4, error: 'connect ECONNREFUSED' }]);

    expect(screen.getAllByText(/The last alert did not arrive \(.*, after 4 attempts\): connect ECONNREFUSED/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Add Action' }));
    fireEvent.change(screen.getAllByLabelText(/^Recipients/)[2]!, { target: { value: 'night@example.test' } });
    expect((await saved() as { actions: unknown }).actions).toEqual([
      { id: 'x1', type: 'EMAIL', recipients: ['oncall@example.test'] },
      { id: 'x2', type: 'EMAIL', recipients: ['lead@example.test'] },
      { type: 'EMAIL', recipients: ['night@example.test'] },
    ]);
  });

  it('lets a second recipient be typed after the comma', async () => {
    open(['c1'], [{ id: 'x1', actionType: 'EMAIL', recipients: ['oncall@example.test'], properties: null }]);
    const field = screen.getByLabelText<HTMLInputElement>(/^Recipients/);

    fireEvent.change(field, { target: { value: 'oncall@example.test, ' } });
    expect(field.value).toBe('oncall@example.test, ');
    fireEvent.change(field, { target: { value: 'oncall@example.test, lead@example.test,' } });
    fireEvent.blur(field);

    expect(field.value).toBe('oncall@example.test, lead@example.test');
    expect(await saved()).toMatchObject({ actions: [{ recipients: ['oncall@example.test', 'lead@example.test'] }] });
  });

  describe('a webhook (#336)', () => {
    const PROPERTIES = { method: 'POST', host: 'hooks.example.org', headerNames: ['Authorization'], hasKey: true, hasSigningSecret: true, includeErrorText: false, whenCleared: false, body: '{"text":"${summary}"}' };
    const WEBHOOK = { id: 'w1', actionType: 'WEBHOOK', recipients: [], properties: PROPERTIES };
    const UNCHANGED = { id: 'w1', type: 'WEBHOOK', method: 'POST', headers: [{ name: 'Authorization' }], key: undefined, signingSecret: undefined, includeErrorText: false, whenCleared: false, body: PROPERTIES.body };
    const field = (label: string): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(label);
    const type = (label: string, value: string): void => { fireEvent.change(field(label), { target: { value } }); };
    const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
    const sentAction = async (): Promise<unknown> => (await saved() as { actions: unknown[] }).actions[0];
    async function refused(): Promise<string | null> {
      press('Save');
      const [alert] = await screen.findAllByRole('alert');
      expect(updateMutateAsync).not.toHaveBeenCalled();
      return alert!.textContent;
    }

    it('SEC-CRD-02: shows where a stored one goes and that its secrets are saved, and sends none of them back', async () => {
      open(['c1'], [WEBHOOK]);
      expect(['URL', 'Value of Authorization', 'Key', 'Signing secret'].map((label) => `${field(label).value}|${field(label).placeholder}`)).toEqual(Array(4).fill('|Saved. Type to replace.'));
      expect(screen.getByText(/^Goes to hooks\.example\.org\. /)).toBeTruthy();
      type('Body (JSON)', '{"t":"${alertName}"}');
      expect(await sentAction()).toEqual({ ...UNCHANGED, body: '{"t":"${alertName}"}' });
    });

    it('sends what is typed in place of a stored secret, and null for one that is removed', async () => {
      open(['c1'], [WEBHOOK]);
      type('URL', ' https://hooks.example.org/new ');
      type('Value of Authorization', 'Bearer new');
      press('Remove Signing secret');
      expect(field('Signing secret').placeholder).toBe('Not set');
      type('Key', 'R0UT1NG');
      expect(await sentAction()).toEqual({ ...UNCHANGED, url: 'https://hooks.example.org/new', headers: [{ name: 'Authorization', value: 'Bearer new' }], key: 'R0UT1NG', signingSecret: null });
    });

    it('asks for the value of a stored header again once it has another name', async () => {
      open(['c1'], [WEBHOOK]);
      type('Header', 'X-Token');
      expect(await refused()).toBe('Action 1: Enter the value of the header X-Token.');
      type('Value of X-Token', 'abc');
      expect(await sentAction()).toMatchObject({ headers: [{ name: 'X-Token', value: 'abc' }] });
    });

    it('fills in the body for a service, says what else that needs, and saves it once it is there', async () => {
      open(['c1'], [{ id: 'w1', actionType: 'EMAIL', recipients: [], properties: null }]);
      pick('Type', 'Webhook');
      expect(await refused()).toBe('Action 1: Enter the URL of the webhook.');
      pick('Service', 'PagerDuty');
      expect(screen.getByText(/^The URL is https:\/\/events\.pagerduty\.com/)).toBeTruthy();
      expect(screen.getByText('The body uses ${key}: enter the key')).toBeTruthy();

      type('URL', 'https://events.pagerduty.com/v2/enqueue');
      type('Key', 'R0UT1NG');
      press('Add header');
      expect(await sentAction()).toEqual({
        id: 'w1', type: 'WEBHOOK', url: 'https://events.pagerduty.com/v2/enqueue', method: 'POST', headers: [], key: 'R0UT1NG', signingSecret: null,
        includeErrorText: false, whenCleared: false, body: WEBHOOK_PRESETS.find(({ name }) => name === 'PagerDuty')!.body,
      });
    });

    it('MON-DLV-10: can also send when it is over, for a trigger that ends', async () => {
      open(['c1'], [WEBHOOK]);
      expect(screen.queryByRole('switch', { name: 'Also send when it is over' })).toBeNull();
      pick('Trigger when', 'A started channel receives no messages');
      fireEvent.click(screen.getByRole('switch', { name: 'Also send when it is over' }));
      expect(await sentAction()).toEqual({ ...UNCHANGED, whenCleared: true });
    });

    it('SEC-CRT-02: an alert on certificates says when it is sent, and has no end and no limits, also none that was typed before', async () => {
      open(['c1'], [WEBHOOK]);
      fireEvent.change(screen.getByLabelText('Max Alerts'), { target: { value: '0' } });
      pick('Trigger when', 'A certificate expires soon');
      expect(screen.getByText(/^Sent 30 days before a certificate expires, 7 days before, and once it has expired/)).toBeTruthy();
      expect(screen.queryByRole('switch', { name: 'Also send when it is over' })).toBeNull();
      expect(screen.queryByLabelText('Max Alerts')).toBeNull();
      expect(await saved()).toMatchObject({ trigger: { type: 'CERTIFICATE_EXPIRY' }, reAlertIntervalMs: null, maxAlerts: null });
    });

    it('sends that no more once the trigger is one without an end', async () => {
      open(['c1'], [{ ...WEBHOOK, properties: { ...PROPERTIES, whenCleared: true } }]);
      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Lab feed 2' } });
      expect(await sentAction()).toEqual(UNCHANGED);
    });

    it('MON-DLV-09: warns of patient data once the error text is turned on, and refuses ${errorMessage} before', async () => {
      open(['c1'], [WEBHOOK]);
      type('Body (JSON)', '{"t":""}');
      const body = field('Body (JSON)');
      fireEvent.focus(body);
      body.setSelectionRange(6, 6);
      fireEvent.click(within(body.closest('.MuiStack-root') as HTMLElement).getByText('${errorMessage}'));
      expect(body.value).toBe('{"t":"${errorMessage}"}');
      expect(await refused()).toMatch(/^Action 1: The body uses \${errorMessage}: turn on/);

      fireEvent.click(screen.getByRole('switch', { name: 'Include the error text' }));
      expect(screen.getByText(/hold patient data/)).toBeTruthy();
      expect(await sentAction()).toMatchObject({ includeErrorText: true, body: '{"t":"${errorMessage}"}' });
    });

    it('says which action has a field that the server would refuse', async () => {
      open(['c1'], [{ id: 'x1', actionType: 'EMAIL', recipients: ['oncall@example.test'], properties: null }, WEBHOOK]);
      type('Signing secret', 'hunter2');
      expect(await refused()).toBe('Action 2: A signing secret is whsec_ and then 24 to 64 random bytes in base64.');
    });
  });

  it('says under an action that the channels could not be loaded', () => {
    channelsError = new Error('Server is starting');
    open([], [{ id: 'x', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'c1' } }]);
    expect(screen.getByText("Couldn't load the channels: Server is starting")).toBeTruthy();
  });

  it('says nothing under an action whose channel is listed, or not chosen yet', () => {
    open([], [
      { id: 'x', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'c1' } },
      { id: 'y', actionType: 'CHANNEL', recipients: [], properties: null },
    ]);
    expect(screen.getAllByRole('combobox', { name: 'Target Channel' }).map((e) => (e as HTMLInputElement).value)).toEqual(['ADT In', '']);
    expect(screen.queryByText(/not in your list/)).toBeNull();
  });
});
