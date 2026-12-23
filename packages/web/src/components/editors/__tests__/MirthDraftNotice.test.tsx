import { useState, type ReactNode } from 'react';
import { acceptMirthDraft, mirthDraftText } from '@galvanigraph/core-models';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';
import { MirthDraftNotice } from '../MirthDraftNotice.js';

vi.mock('../CodeDiffEditor.js', () => ({
  CodeDiffEditor: ({ original, modified }: { readonly original: string; readonly modified: string }) => <div data-testid="diff">{original} | {modified}</div>,
}));

afterEach(() => { cleanup(); });

const ORIGINAL = "channelMap.put('a', 1);";
const DRAFT = mirthDraftText({ script: "$c('a', 1);", notes: ['a number is written as 1'], original: ORIGINAL });
const TO_WRITE = mirthDraftText({ script: "notConverted('new Packages.a.B()', 'a Java class');", notes: [], original: 'new Packages.a.B();' });

function renderNotice(script: string, readOnly = false): { current: string } {
  const latest = { current: script };
  function Host(): ReactNode {
    const [value, setValue] = useState(script);
    latest.current = value;
    return <MirthDraftNotice script={value} label="Map script" readOnly={readOnly} onChange={setValue} />;
  }
  render(<ThemeProvider theme={lightTheme}><Host /></ThemeProvider>);
  return latest;
}

const press = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };

describe('MirthDraftNotice', () => {
  it('shows nothing for a script that no import made', () => {
    renderNotice("$c('a', 1); // MIRTH");
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("shows both scripts and what differs, and takes the mark off once the draft is accepted", () => {
    const latest = renderNotice(DRAFT);
    expect(screen.getByRole('alert').textContent).toContain("can't run until someone has checked this script and accepted it");
    press('Review');
    const dialog = within(screen.getByRole('dialog', { name: 'Map script: converted from Mirth' }));
    expect(dialog.getByTestId('diff').textContent).toContain(`${ORIGINAL} | $c('a', 1);`);
    expect(dialog.getByText('a number is written as 1')).toBeTruthy();
    expect(latest.current).toBe(DRAFT);
    press('Accept');
    expect(latest.current).toBe(acceptMirthDraft(DRAFT));
    expect(screen.getByText('Converted from Mirth and accepted.')).toBeTruthy();
  });

  it("keeps Mirth's script to compare with after that", () => {
    renderNotice(acceptMirthDraft(DRAFT));
    press('Compare');
    expect(screen.getByTestId('diff').textContent).toContain(ORIGINAL);
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  });

  it('accepts none while a piece is left to write', () => {
    renderNotice(TO_WRITE);
    expect(screen.getByRole('alert').textContent).toContain('except 1 piece marked notConverted');
    press('Review');
    expect(screen.getByRole('button', { name: 'Accept' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/write the 1 piece marked notConverted/)).toBeTruthy();
  });

  it('still warns of a piece in a script that was accepted, or that lost its Mirth script', () => {
    renderNotice(acceptMirthDraft(TO_WRITE));
    expect(screen.getByRole('alert').textContent).toContain("can't run until you have written it.");
    cleanup();
    renderNotice("notConverted('x', 'why');");
    expect(screen.getByRole('alert').textContent).toContain('except 1 piece');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it("accepts a draft whose Mirth script someone took out, without a comparison", () => {
    const latest = renderNotice("// MIRTH DRAFT\n$c('a', 1);");
    press('Accept');
    expect(latest.current).toBe("$c('a', 1);");
  });

  it('lets a reader compare, and not accept', () => {
    renderNotice(DRAFT, true);
    press('Compare');
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  });
});
