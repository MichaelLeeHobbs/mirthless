import { useEffect, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';
import { CodeDiffEditor } from '../CodeDiffEditor.js';

const happened = vi.hoisted((): string[] => []);
vi.mock('@monaco-editor/react', () => {
  const model = (name: string) => ({ dispose: (): void => { happened.push(`${name} disposed`); } });
  const FakeDiffEditor = ({ onMount }: { readonly onMount: (editor: unknown) => void }): ReactNode => {
    useEffect(() => {
      let models: unknown = { original: model('original'), modified: model('modified') };
      onMount({
        getModel: () => models, getLineChanges: () => [], onDidUpdateDiff: () => undefined,
        // As Monaco 0.55.1: a diff that is being computed is cancelled in a later task.
        setModel: (next: unknown) => { models = next; happened.push('let go'); setTimeout(() => { happened.push('cancelled'); }, 0); },
      });
    }, [onMount]);
    return null;
  };
  return { DiffEditor: FakeDiffEditor };
});

afterEach(cleanup);

describe('a diff that is closed', () => {
  it('disposes its texts only after the editor let them go and stopped comparing them', async () => {
    render(<ThemeProvider theme={lightTheme}><CodeDiffEditor label="Diff" original="a" modified="b" originalLabel="Before" modifiedLabel="After" /></ThemeProvider>);
    cleanup();
    await waitFor(() => { expect(happened).toEqual(['let go', 'cancelled', 'original disposed', 'modified disposed']); });
  });
});
