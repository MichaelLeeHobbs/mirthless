// #228. Monaco is faked (fake-monaco.tsx); the applied-surface tracking is the real one.

import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lightTheme } from '../../../styles/theme.js';
import { appliedSurfaceKey, topLevelNames } from '../surface-state.js';
import { signIn, signOut } from '../../../pages/__tests__/support/sign-in.js';
import { appliedSurfaces, fakeEditor } from './fake-monaco.js';

vi.mock('../monaco.js', async () => (await import('./fake-monaco.js')).fakeMonacoModule());
vi.mock('@monaco-editor/react', async () => (await import('./fake-monaco.js')).fakeMonacoReact);

const { ScriptEditor } = await import('../ScriptEditor.js');

afterEach(() => { cleanup(); appliedSurfaces.length = 0; signOut(); vi.unstubAllGlobals(); });

function wrap(node: React.ReactNode): void {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  render(<QueryClientProvider client={client}><ThemeProvider theme={lightTheme}>{node}</ThemeProvider></QueryClientProvider>);
}

describe('the code templates in the type check (#658)', () => {
  const UNCHECKED = 'Checked without templates';
  const CONTEXT = 'SOURCE_FILTER_TRANSFORMER';
  const TEMPLATE = { id: 't1', name: 'padMrn', type: 'FUNCTION', language: 'JAVASCRIPT', code: 'function padMrn(mrn) { return mrn; }', contexts: [CONTEXT] };

  function show(answer: () => Promise<Response>, surface: object = { templateContext: CONTEXT }, language: 'TYPESCRIPT' | 'JAVASCRIPT' = 'TYPESCRIPT'): { readonly client: QueryClient; readonly asked: ReturnType<typeof vi.fn> } {
    const asked = vi.fn(answer);
    vi.stubGlobal('fetch', asked);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><ThemeProvider theme={lightTheme}><ScriptEditor value="" onChange={vi.fn()} language={language} surface={surface} /></ThemeProvider></QueryClientProvider>);
    return { client, asked };
  }
  const failed = (): Promise<Response> => Promise.resolve(Response.json({ success: false, error: { code: 'INTERNAL', message: 'The server failed.' } }, { status: 500 }));
  const read = (): Promise<Response> => Promise.resolve(Response.json({ success: true, data: [TEMPLATE] }));
  const why = async (): Promise<string> => {
    fireEvent.mouseOver(await screen.findByText(UNCHECKED));
    return (await screen.findByRole('tooltip')).textContent ?? '';
  };

  it('says that they could not be read, until they are', async () => {
    signIn({ 'code_templates:read': 'all' });
    let answer = failed;
    const { client } = show(() => answer());
    expect(await why()).toBe('The code templates could not be read, so a name nothing here declares is not marked. The deploy checks it.');
    answer = read;
    await act(async () => { await client.refetchQueries({ type: 'active' }); });
    await waitFor(() => { expect(screen.queryByText(UNCHECKED)).toBeNull(); });
    expect(appliedSurfaces.at(-1)?.files.find((f) => f.filePath === 'file:///code-templates.d.ts')?.content).toContain('function padMrn');
  });

  it('asks for none without the permission to read them, and says so', async () => {
    signIn({});
    const { asked } = show(read);
    expect(await why()).toBe('Reading the code templates requires code_templates:read permission, so a name nothing here declares is not marked. The deploy checks it.');
    expect(asked).not.toHaveBeenCalled();
  });

  it.each([
    ['while they are read', { templateContext: CONTEXT }, 'TYPESCRIPT'],
    ['for a script that gets no templates', {}, 'TYPESCRIPT'],
    ['for JavaScript, which is checked for syntax only', { templateContext: CONTEXT }, 'JAVASCRIPT'],
  ] as const)('says nothing %s', async (when, surface, language) => {
    signIn({ 'code_templates:read': 'all' });
    const { asked } = show(when === 'while they are read' ? () => new Promise(() => undefined) : failed, surface, language);
    await waitFor(() => { expect(asked).toHaveBeenCalled(); });
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    expect(screen.queryByText(UNCHECKED)).toBeNull();
  });
});

describe('ScriptEditor surface', () => {
  // A JavaScript destination's script gets connectorMessage, channelId and
  // channelName; the editor dropped the flag, so TypeScript flagged them.
  it('declares connectorMessage, channelId and channelName for a JavaScript destination script', () => {
    wrap(<ScriptEditor value="" onChange={vi.fn()} language="TYPESCRIPT" surface={{ connectorMessage: true, templateContext: 'DESTINATION_FILTER_TRANSFORMER' }} />);
    const sandbox = appliedSurfaces.at(-1)?.files.find((f) => f.filePath === 'file:///sandbox.d.ts')?.content ?? '';
    expect(sandbox).toContain('declare var connectorMessage: ConnectorMessage;');
    expect(sandbox).toContain('declare var channelId: string;');
    expect(sandbox).toContain('declare var channelName: string;');
    expect(appliedSurfaceKey()).toBe(appliedSurfaces.at(-1)?.key);
  });

  function TwoSteps(): React.ReactNode {
    const [first, setFirst] = useState('');
    return (
      <>
        <ScriptEditor label="Step 1" value={first} onChange={setFirst} language="TYPESCRIPT" />
        <ScriptEditor label="Step 2" value="" onChange={vi.fn()} language="TYPESCRIPT" earlierNames={topLevelNames(first)} />
      </>
    );
  }

  const checkedWhenClicked = (label: string): HTMLElement | null =>
    within(screen.getByRole('group', { name: label })).queryByText('Types are checked when you click in');

  // Typing a declaration in step 1 changes step 2's declarations. Step 2 used
  // to apply them on every keystroke, so step 1, still focused, lost its own.
  it('keeps the focused editor\'s surface applied when another editor\'s declarations change', () => {
    wrap(<TwoSteps />);
    act(() => { fakeEditor('Step 1').focus(); });
    const focusedKey = appliedSurfaceKey();
    act(() => { fakeEditor('Step 1').type('const foo = 1;'); });
    expect(appliedSurfaceKey()).toBe(focusedKey);
    expect(checkedWhenClicked('Step 1')).toBeNull();
    expect(checkedWhenClicked('Step 2')).not.toBeNull();
  });

  it('applies an editor\'s surface when it takes focus', () => {
    wrap(<TwoSteps />);
    act(() => { fakeEditor('Step 1').focus(); });
    act(() => { fakeEditor('Step 1').type('const foo = 1;'); });
    act(() => { fakeEditor('Step 2').focus(); });
    expect(appliedSurfaces.at(-1)?.files.find((f) => f.filePath === 'file:///earlier-steps.d.ts')?.content).toBe('declare let foo: any;');
    expect(checkedWhenClicked('Step 2')).toBeNull();
    expect(checkedWhenClicked('Step 1')).not.toBeNull();
  });
});
