// #228: the Global Scripts page with the script editor itself, on a fake
// Monaco (fake-monaco.tsx). Loading the scripts or switching tabs puts text
// into the editor, and that is not an edit.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { darkTheme } from '../../styles/theme.js';
import { fakeEditor } from '../../components/editors/__tests__/fake-monaco.js';

vi.mock('../../components/editors/monaco.js', async () => (await import('../../components/editors/__tests__/fake-monaco.js')).fakeMonacoModule());
vi.mock('@monaco-editor/react', async () => (await import('../../components/editors/__tests__/fake-monaco.js')).fakeMonacoReact);

vi.mock('../../stores/notification.store.js', () => ({ useNotification: () => ({ notify: vi.fn() }) }));
// One object for every render, as TanStack Query returns: the page reloads its form when data changes.
const scriptsData = { deploy: 'deploy-src', undeploy: 'undeploy-src', preprocessor: '', postprocessor: '', revisions: { deploy: 1, undeploy: 1, preprocessor: 0, postprocessor: 0 } };
vi.mock('../../hooks/use-global-scripts.js', () => ({
  useGlobalScripts: () => ({
    data: scriptsData,
    isLoading: false, isFetching: false, error: null, refetch: vi.fn(),
  }),
  useUpdateGlobalScripts: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

const { GlobalScriptsPage } = await import('../GlobalScriptsPage.js');

afterEach(() => { cleanup(); });

let router: ReturnType<typeof createMemoryRouter>;

function renderPage(): void {
  router = createMemoryRouter([{ path: '/', element: <GlobalScriptsPage /> }, { path: '/elsewhere', element: <p>Another page</p> }]);
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={darkTheme}><RouterProvider router={router} /></ThemeProvider>
    </QueryClientProvider>,
  );
}

const leave = async (): Promise<void> => { await act(async () => { await router.navigate('/elsewhere'); }); };
const save = (): HTMLButtonElement => screen.getByRole('button', { name: 'Save' });

describe('GlobalScriptsPage editor', () => {
  it('stays clean when the scripts load and when switching tabs: no Save, no unsaved-changes prompt', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Undeploy' }));
    expect(fakeEditor('Global undeploy script').getValue()).toBe('undeploy-src');
    fireEvent.click(screen.getByRole('tab', { name: 'Postprocessor' }));
    expect(save().disabled).toBe(true);
    await leave();
    expect(screen.getByText('Another page')).toBeTruthy();
  });

  it('turns Save on, and asks before the page is left, when the user edits the script', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Undeploy' }));
    act(() => { fakeEditor('Global undeploy script').type('undeploy-src // edited'); });
    expect(save().disabled).toBe(false);
    await leave();
    expect(screen.getByText('You have unsaved changes. Leave anyway?')).toBeTruthy();
  });

  // Two empty scripts: the editor's text did not change going between them, so
  // it kept the first tab's undo history and Ctrl+Z wrote it into the second.
  it('gives each tab its own undo history, even when two scripts are the same', () => {
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: 'Preprocessor' }));
    const pre = fakeEditor('Global preprocessor script');
    act(() => { pre.type('logger.info(1);'); });
    act(() => { pre.type(''); });
    fireEvent.click(screen.getByRole('tab', { name: 'Postprocessor' }));
    const post = fakeEditor('Global postprocessor script');
    act(() => { post.undo(); });
    expect(post.getValue()).toBe('');
  });
});
