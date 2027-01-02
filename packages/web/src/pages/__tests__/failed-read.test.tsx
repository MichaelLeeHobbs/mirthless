// A form, a field, a comparison or a search whose read failed must not answer from what it starts with (#631, #636). Lists are in failed-list.test.tsx.

import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../styles/theme.js';
import { RevisionDiffView } from '../../components/channels/RevisionDiffView.js';
import { CertificateSelect } from '../../components/channels/common/CertificateSelect.js';
import { ScriptEditor } from '../../components/editors/ScriptEditor.js';
import { EventDetailPanel } from '../../components/events/EventDetailPanel.js';
import { CommandPalette } from '../../components/layout/CommandPalette.js';
import { PrunerSection } from '../../components/system/PrunerSection.js';

const AT = '2026-10-27T12:00:00Z';
const CONTEXT = 'SOURCE_FILTER_TRANSFORMER';
const ANSWERS: Readonly<Record<string, unknown>> = {
  '/admin/prune/schedule': { enabled: true, cronExpression: '0 5 * * *', revisions: { enabled: 1, cronExpression: 1 }, lastRunAt: null, lastRunResult: null },
  '/events/7': { id: 7, serverId: 'server-1', ipAddress: '192.0.2.7', userId: null, channelId: null, attributes: null },
  '/certificates': [{ id: 'k1', name: 'Partner CA', type: 'CA', notAfter: '2036-10-27T12:00:00Z', hasPrivateKey: false }],
  '/channels/c1/revisions/1': { revision: 1, snapshot: { name: 'before' } },
  '/channels/c1/revisions/2': { revision: 2, snapshot: { name: 'after' } },
  '/channels': { data: [{ id: 'c1', name: 'ADT in' }], pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 } },
  '/collections': [{ id: 'k1', name: 'pending-orders' }],
  '/code-templates': [{ id: 't1', name: 'padMrn', type: 'FUNCTION', language: 'JAVASCRIPT', code: 'function padMrn(mrn) { return mrn; }', contexts: [CONTEXT], createdAt: AT }],
};

let failing: readonly string[] = [];
let denied: string | null = null;
let asked: string[] = [];
/** Set, an answer waits for it. */
let held: Promise<void> | null = null;

vi.mock('../../api/client.js', () => ({
  api: {
    get: async (path: string) => {
      const { pathname } = new URL(path, 'http://server.test');
      asked.push(pathname);
      await held;
      return failing.includes(pathname)
        ? { success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }
        : { success: true, data: ANSWERS[pathname] ?? [] };
    },
  },
}));
vi.mock('../../hooks/use-permissions.js', () => ({
  usePermissions: () => ({ has: (permission: string) => permission !== denied, hasAny: () => true, hasEverywhere: () => true, hasOnGroups: () => true }),
}));
vi.mock('../../components/editors/CodeDiffEditor.js', () => ({
  CodeDiffEditor: ({ original, modified }: { readonly original: string; readonly modified: string }) => <div data-testid="diff">{original} | {modified}</div>,
}));

let client: QueryClient;
beforeEach(() => {
  failing = [];
  denied = null;
  asked = [];
  held = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(cleanup);

function show(element: ReactElement): void {
  render(<ThemeProvider theme={darkTheme}><QueryClientProvider client={client}><MemoryRouter>{element}</MemoryRouter></QueryClientProvider></ThemeProvider>);
}
const failed = (): Promise<HTMLElement> => screen.findByText('The server failed.');
const refetch = (): Promise<void> => act(async () => { await client.refetchQueries({ type: 'active' }); });
async function retry(): Promise<void> {
  failing = [];
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
}

/** Retry, with an answer that comes only when the returned function is called. */
async function retryHeld(): Promise<() => Promise<void>> {
  let release = (): void => undefined;
  held = new Promise((resolve) => { release = resolve; });
  await retry();
  return () => act(async () => { release(); });
}

describe('the data pruner', () => {
  const enabled = (): HTMLInputElement => screen.getByRole('switch', { name: 'Auto-prune enabled' });

  it('shows no form that could be saved until its schedule was read', async () => {
    failing = ['/admin/prune/schedule'];
    show(<PrunerSection />);
    await failed();
    for (const name of ['Save Schedule', 'Run Now']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByText('Disabled')).toBeNull();
    await retry();
    expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Cron Expression' })).value).toBe('0 5 * * *');
    expect(enabled().checked).toBe(true);
  });

  it('keeps the schedule of an earlier read, under the error', async () => {
    show(<PrunerSection />);
    await screen.findByText('Enabled');
    failing = ['/admin/prune/schedule'];
    await refetch();
    await failed();
    expect(enabled().checked).toBe(true);
  });
});

it('an event says that its details could not be read, and shows them on Retry', async () => {
  failing = ['/events/7'];
  show(<EventDetailPanel eventId={7} />);
  await failed();
  await retry();
  expect(await screen.findByText('192.0.2.7')).toBeTruthy();
});

it('the certificate field does not say that there is no certificate, and reads them again when it is opened', async () => {
  failing = ['/certificates'];
  show(<CertificateSelect label="CA" value={undefined} onChange={vi.fn()} helperText="Trusts this CA" />);
  expect(await screen.findByText("Couldn't load the certificates: The server failed.")).toBeTruthy();
  const open = (): void => { fireEvent.mouseDown(screen.getByRole('combobox', { name: 'CA' })); };
  open();
  expect(await screen.findByText("The certificates couldn't be loaded")).toBeTruthy();
  expect(screen.queryByText('No options')).toBeNull();
  fireEvent.blur(screen.getByRole('combobox', { name: 'CA' }));
  failing = [];
  open();
  expect(await screen.findByRole('option', { name: /Partner CA/ })).toBeTruthy();
  expect(screen.getByText('Trusts this CA')).toBeTruthy();
});

it('the certificate field asks for nothing without settings:read, says so, and shows no failure', async () => {
  denied = 'settings:read';
  failing = ['/certificates'];
  show(<CertificateSelect label="CA" value="k9" onChange={vi.fn()} helperText="Trusts this CA" />);
  const field = screen.getByRole<HTMLInputElement>('combobox', { name: 'CA' });
  fireEvent.mouseDown(field);
  expect(await screen.findByText('Seeing the certificates requires settings:read permission')).toBeTruthy();
  expect(asked).toEqual([]);
  expect(field.getAttribute('aria-invalid')).toBe('false');
  expect(field.value).toBe('k9');
  expect(screen.getByText('Trusts this CA')).toBeTruthy();
});

describe('comparing two revisions', () => {
  const view = <RevisionDiffView channelId="c1" leftRev={1} rightRev={2} open onBack={vi.fn()} onClose={vi.fn()} />;

  it.each([
    { which: 'the older one', paths: ['/channels/c1/revisions/1'] },
    { which: 'the newer one', paths: ['/channels/c1/revisions/2'] },
    { which: 'both', paths: ['/channels/c1/revisions/1', '/channels/c1/revisions/2'] },
  ])('shows no comparison when $which could not be read, and does on Retry', async ({ paths }) => {
    failing = paths;
    show(view);
    await failed();
    expect(screen.queryByTestId('diff')).toBeNull();
    await retry();
    expect((await screen.findByTestId('diff')).textContent).toMatch(/before.*\|.*after/s);
  });
});

describe('the command palette', () => {
  const search = (text: string): void => { fireEvent.change(screen.getByRole('combobox', { name: 'Jump to' }), { target: { value: text } }); };
  const palette = <CommandPalette open onClose={vi.fn()} onShowShortcuts={vi.fn()} />;

  it.each([
    { what: 'channels', path: '/channels', name: 'ADT in' },
    { what: 'collections', path: '/collections', name: 'pending-orders' },
  ])('says that the $what could not be read, not that nothing matches', async ({ what, path, name }) => {
    failing = [path];
    show(palette);
    await failed();
    search(name);
    expect(screen.getByText(`Couldn't load the ${what}`)).toBeTruthy();
    expect(screen.queryByText('Nothing matches.')).toBeNull();
    await retry();
    expect((await screen.findAllByRole('option', { name: new RegExp(name) })).length).toBeGreaterThan(0);
    search('zzzz');
    expect(screen.getByText('Nothing matches.')).toBeTruthy();
  });

  it('does not say that nothing matches while it reads again, and leaves the cursor in the search', async () => {
    failing = ['/channels'];
    show(palette);
    await failed();
    search('ADT in');
    const answer = await retryHeld();
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText('Nothing matches.')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Jump to' }));
    await answer();
    expect((await screen.findAllByRole('option', { name: /ADT in/ })).length).toBeGreaterThan(0);
  });

  it('reports no failure to someone who may not read the channels', async () => {
    denied = 'channels:read';
    failing = ['/channels'];
    show(palette);
    await refetch();
    expect(screen.queryByText('The server failed.')).toBeNull();
  });
});

describe('the script reference', () => {
  const openReference = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Reference' })); };
  const search = (text: string): void => { fireEvent.change(screen.getByPlaceholderText('Search functions, variables and code templates'), { target: { value: text } }); };

  it('says that the code templates could not be read, not that nothing matches', async () => {
    failing = ['/code-templates'];
    show(<ScriptEditor value="" onChange={vi.fn()} surface={{ templateContext: CONTEXT }} />);
    openReference();
    await failed();
    search('padMrn');
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    await retry();
    expect(await screen.findByText(/^padMrn\(/)).toBeTruthy();
  });

  it('does not say that nothing matches while it reads again, and leaves the cursor in the search', async () => {
    failing = ['/code-templates'];
    show(<ScriptEditor value="" onChange={vi.fn()} surface={{ templateContext: CONTEXT }} />);
    openReference();
    await failed();
    search('padMrn');
    const answer = await retryHeld();
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Search functions, variables and code templates'));
    await answer();
    expect(await screen.findByText(/^padMrn\(/)).toBeTruthy();
  });

  it('reports no failure for a script that gets no templates', async () => {
    failing = ['/code-templates'];
    show(<ScriptEditor value="" onChange={vi.fn()} />);
    openReference();
    await refetch();
    expect(screen.queryByText('The server failed.')).toBeNull();
  });

  it('reports no failure to someone who may not read them', async () => {
    denied = 'code_templates:read';
    failing = ['/code-templates'];
    show(<ScriptEditor value="" onChange={vi.fn()} surface={{ templateContext: CONTEXT }} />);
    openReference();
    await refetch();
    expect(screen.queryByText('The server failed.')).toBeNull();
  });
});
