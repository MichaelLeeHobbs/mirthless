import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import type { ServerRestoreResult } from '@galvanigraph/core-models';
import { lightTheme } from '../../../styles/theme.js';
import { BackupRestoreSection } from '../BackupRestoreSection.js';

let answer: () => Response;
beforeEach(() => { vi.stubGlobal('fetch', async () => answer()); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const section = (name: string, updated: number, errors: string[] = []): ServerRestoreResult['sections'][number] =>
  ({ section: name, created: 0, updated, skipped: 0, errors });

function show(): void {
  render(<QueryClientProvider client={new QueryClient()}><ThemeProvider theme={lightTheme}><BackupRestoreSection /></ThemeProvider></QueryClientProvider>);
}

async function restore(answered: () => Response): Promise<void> {
  answer = answered;
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [new File(['{"version":1}'], 'backup.json', { type: 'application/json' })] } });
  fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
  // The page is hidden from assistive tech until the dialog has closed.
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
}

async function restoreWith(result: ServerRestoreResult): Promise<void> {
  show();
  await restore(() => Response.json({ success: true, data: result }));
}

const COMPLETE = { sections: [section('channels', 2)], totalCreated: 0, totalUpdated: 2, totalSkipped: 0, totalErrors: 0 };
const refused = (status: number, code: string, message: string) => () => Response.json({ success: false, error: { code, message } }, { status });
const fromProxy = (status: number) => () => new Response('<html>A proxy</html>', { status });

describe('BackupRestoreSection result', () => {
  it('says a restore with errors was partial (#228), as a warning, and shows each error', async () => {
    const notRestored = 'The global deploy script was not restored: Could not type-check the TypeScript scripts: Type-checking took longer than 30000 ms and was stopped. Try again in a moment.';
    const asJs = 'The global undeploy script was restored as JavaScript because as TypeScript it was refused (type errors): x. Fix it and switch it back to TypeScript.';
    await restoreWith({
      sections: [section('channels', 2), section('globalScripts', 3, [notRestored, asJs])],
      totalCreated: 0, totalUpdated: 5, totalSkipped: 0, totalErrors: 2,
    });
    const alert = screen.getByRole('alert');
    expect(alert.className).toContain('Warning');
    expect(alert.textContent).toContain('Restore partly done');
    expect(screen.queryByText(/Restore complete/)).toBeNull();
    expect(screen.getByText(notRestored)).toBeTruthy();
    expect(screen.getByText(asJs)).toBeTruthy();
  });

  it('says a restore with no errors is complete', async () => {
    await restoreWith(COMPLETE);
    const alert = screen.getByRole('alert');
    expect(alert.className).toContain('Success');
    expect(alert.textContent).toContain('Restore complete');
  });

  it('names a deleted channel that the restore brought back', async () => {
    const notice = 'Channel "ADT" was deleted here and is back under its ID';
    await restoreWith({ sections: [{ ...section('channels', 0), created: 1, notices: [notice] }], totalCreated: 1, totalUpdated: 0, totalSkipped: 0, totalErrors: 0 });
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain(notice);
  });

  it.each([
    ['the connection drops', () => { throw new TypeError('Failed to fetch'); }, 'Failed to fetch'],
    ['a proxy has no server to ask', fromProxy(502), 'status 502'],
    ['a proxy finds the server unavailable', fromProxy(503), 'status 503'],
    ['a proxy gives up waiting', fromProxy(504), 'status 504'],
    ['the answer breaks off', () => new Response('{"success":tr'), 'Failed to parse server response'],
    ['the restore itself breaks off', refused(500, 'INTERNAL', 'Connection terminated'), 'Connection terminated'],
  ])('says that some or all may have been restored when %s (#682)', async (_when, answered, reason) => {
    show();
    await restore(answered);

    const said = screen.getByRole('alert').textContent;
    expect(said).toContain('The server did not say how the restore ended');
    expect(said).toContain('It may have restored some or all of the backup. Check the configuration before you restore again.');
    expect(said).toContain(reason);
    expect(said).not.toContain('Restore failed');
  });

  it.each([
    ['the server refuses it', refused(400, 'VALIDATION_ERROR', 'Invalid backup'), 'Restore failed: Invalid backup'],
    ['the server is still starting', refused(503, 'UNAVAILABLE', 'Server is starting'), 'Restore failed: Server is starting'],
    ['a proxy refuses a file that is too large', fromProxy(413), 'Restore failed: Request failed with status 413'],
  ])('says that it failed, and why, when %s', async (_when, answered, said) => {
    show();
    await restore(answered);

    expect(screen.getByRole('alert').textContent).toBe(said);
  });

  it('no longer shows the result of the restore before', async () => {
    await restoreWith(COMPLETE);
    await restore(fromProxy(504));

    expect(screen.queryByText(/Restore complete/)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
