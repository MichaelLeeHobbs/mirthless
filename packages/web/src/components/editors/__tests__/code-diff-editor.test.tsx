import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';

const diffEditor = vi.hoisted(() => vi.fn((_props: { readonly options?: Readonly<Record<string, unknown>> }) => null));
vi.mock('@monaco-editor/react', () => ({ default: () => null, DiffEditor: diffEditor, loader: { config: () => undefined } }));

const { CodeDiffEditor } = await import('../CodeDiffEditor.js');

afterEach(cleanup);

describe('the editor that compares two texts', () => {
  it('counts a space at the end of a line, and wraps the lines of both sides', () => {
    render(
      <ThemeProvider theme={lightTheme}>
        <CodeDiffEditor original="a" modified="a " originalLabel="Before" modifiedLabel="After" label="Before compared with After" />
      </ThemeProvider>,
    );
    expect(diffEditor.mock.calls[0]![0].options).toMatchObject({ ignoreTrimWhitespace: false, wordWrap: 'on', wordWrapOverride2: 'on' });
  });
});
