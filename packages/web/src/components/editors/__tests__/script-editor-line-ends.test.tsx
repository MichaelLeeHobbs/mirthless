// #626: Monaco gives an empty document the line end of the browser's system, so a script first typed on Windows was saved with \r\n.

import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lightTheme } from '../../../styles/theme.js';
import { fakeEditor } from './fake-monaco.js';

vi.mock('../monaco.js', async () => (await import('./fake-monaco.js')).fakeMonacoModule());
vi.mock('@monaco-editor/react', async () => (await import('./fake-monaco.js')).fakeMonacoReact);

const { ScriptEditor } = await import('../ScriptEditor.js');

afterEach(cleanup);

function renderScript(stored: string): { readonly changes: string[] } {
  const changes: string[] = [];
  function Host(): React.ReactNode {
    const [script, setScript] = useState(stored);
    return <ScriptEditor label="Deploy" value={script} onChange={(next) => { changes.push(next); setScript(next); }} />;
  }
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  render(<QueryClientProvider client={client}><ThemeProvider theme={lightTheme}><Host /></ThemeProvider></QueryClientProvider>);
  return { changes };
}

describe('ScriptEditor line ends', () => {
  it('gives the host \\n when the editor holds \\r\\n', () => {
    const { changes } = renderScript('');
    act(() => { fakeEditor('Deploy').type('\r\n// typed on Windows'); });
    expect(changes).toEqual(['\n// typed on Windows']);
  });

  it('reports no change for a script stored with \\r\\n until someone edits it', () => {
    const { changes } = renderScript('one\r\ntwo');
    expect(changes).toEqual([]);
    act(() => { fakeEditor('Deploy').type('one\r\ntwo\r\nthree'); });
    expect(changes).toEqual(['one\ntwo\nthree']);
  });
});
