import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { MemoryRouter } from 'react-router';
import type { ImportResult, MirthChannelReport, MirthImportAnswer } from '@galvanigraph/core-models';

import { darkTheme } from '../../../styles/theme.js';

const { post, groups } = vi.hoisted(() => ({ post: vi.fn(), groups: { of: null as ReadonlyArray<{ id: string; name: string }> | null } }));
vi.mock('../../../api/client.js', () => ({ api: { post } }));
vi.mock('../../../hooks/use-new-channel-groups.js', () => ({ useNewChannelGroups: () => groups.of }));

const { ImportDialog } = await import('../ImportDialog.js');

afterEach(() => { cleanup(); post.mockReset(); groups.of = null; });

function show(onClose = vi.fn(), onSuccess = vi.fn()): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider theme={darkTheme}>
        <MemoryRouter><ImportDialog open onClose={onClose} onSuccess={onSuccess} /></MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

function pick(name: string, text: string): void {
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File([text], name)] } });
}

async function startImport(onClose = vi.fn(), text = '{"channels":[{}]}'): Promise<void> {
  show(onClose);
  pick('channels.json', text);
  await screen.findByText('channels.json (1 channel)');
  fireEvent.click(screen.getByRole('button', { name: 'Import' }));
}

async function importAnswering(result: ImportResult): Promise<void> {
  post.mockResolvedValue({ success: true, data: result });
  await startImport();
  await screen.findByText(/^Import (complete|partly done)/);
}

const alerts = (): Array<{ text: string | null; severity: string | undefined }> =>
  screen.getAllByRole('alert').map((a) => ({ text: a.textContent, severity: /color(Success|Warning|Info|Error)/.exec(a.className)?.[1] }));

it('takes no other file and stays open while an import runs, so its result is shown beside its own file', async () => {
  let answer: (result: unknown) => void = () => undefined;
  post.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const onClose = vi.fn();
  await startImport(onClose);
  await screen.findByRole('button', { name: 'Importing...' });

  expect(screen.getByText('Select File').closest('[inert]')).not.toBeNull();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);

  answer({ success: true, data: { created: 1, updated: 0, skipped: 0, errors: [], notices: [] } });
  fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalledOnce();
});

it('says to look first when the answer was lost, because the channels may be in', async () => {
  const onSuccess = vi.fn();
  show(vi.fn(), onSuccess);
  pick('channels.json', '{"channels":[{}]}');
  await screen.findByText('channels.json (1 channel)');
  post.mockResolvedValue({ success: false, error: { code: 'PARSE_ERROR', message: 'Failed to parse server response' } });
  fireEvent.click(screen.getByRole('button', { name: 'Import' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/^Failed to parse server response\. The channels may have been imported all the same/);
  expect(onSuccess).toHaveBeenCalledOnce();
});

it('sends only the channels of a file that holds more, such as a server backup or one with dryRun', async () => {
  post.mockResolvedValue({ success: true, data: { created: 1, updated: 0, skipped: 0, errors: [], notices: [] } });
  const file = { version: 1, exportedAt: '2026-01-01T00:00:00Z', channels: [{}] };
  await startImport(vi.fn(), JSON.stringify({ ...file, dryRun: true, alerts: [] }));
  await screen.findByText(/^Import complete/);
  expect(post).toHaveBeenCalledExactlyOnceWith('/channels/import', { ...file, collisionMode: 'SKIP' });
});

describe('ImportDialog result', () => {
  it('says that a deleted channel is back, and how many sends wait on its queues', async () => {
    const notice = 'Channel "ADT" was deleted here and is back under its ID. Messages not delivered yet: 2';
    await importAnswering({ created: 1, updated: 0, skipped: 0, errors: [], notices: [notice] });
    expect(alerts()).toEqual([{ text: 'Import complete: 1 created, 0 updated, 0 skipped', severity: 'Success' }, { text: notice, severity: 'Info' }]);
  });

  it('says why a channel was not imported, as a warning', async () => {
    await importAnswering({ created: 1, updated: 0, skipped: 0, errors: ['Channel "ORU": not imported; no reason'], notices: [] });
    expect(alerts()).toEqual([{ text: 'Import partly done: 1 created, 0 updated, 0 skipped, 1 errorChannel "ORU": not imported; no reason', severity: 'Warning' }]);
  });
});

it.each(['hello', 'null', '[]'])('takes only a file that is a JSON object or XML, not %s', async (text) => {
  show();
  pick('notes.txt', text);
  expect((await screen.findByRole('alert')).textContent).toBe('notes.txt is neither a channel export (JSON) nor a Mirth Connect export (XML)');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Import' }).disabled).toBe(true);
});

describe('a Mirth export', () => {
  const XML = '<channel version="4.5.0"/>';
  const PREVIEW = 'Preview: nothing is imported yet';

  const channel = (name: string, more: Partial<MirthChannelReport> = {}): MirthChannelReport =>
    ({ id: `id-${name}`, name, isHere: false, disabledInMirth: false, holds: [], warnings: [], drafts: [], outcome: null, ...more });

  function answers(reports: readonly MirthChannelReport[], more: Partial<MirthImportAnswer> = {}): { success: true; data: MirthImportAnswer } {
    return {
      success: true,
      data: {
        convertResult: { reports, general: [] },
        importResult: { created: 0, updated: 0, skipped: 0, errors: [], notices: [] },
        codeTemplates: { created: 0, updated: 0, skipped: 0 },
        ...more,
      },
    };
  }

  const row = (name: string): HTMLElement => screen.getByText(name).closest('li')!;
  const chips = (name: string): Array<string | null> => within(row(name)).queryAllByRole('status').map((chip) => chip.textContent);

  async function preview(reports: readonly MirthChannelReport[], more: Partial<MirthImportAnswer> = {}): Promise<void> {
    post.mockResolvedValueOnce(answers(reports, more));
    show();
    pick('mirth.xml', XML);
    await screen.findByText(PREVIEW);
  }

  it('is read by the server before it can be imported', async () => {
    let answer: (result: unknown) => void = () => undefined;
    post.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    show();
    pick('mirth.xml', `\uFEFF\n${XML}`);
    await screen.findByText('Reading the Mirth export');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Import' }).disabled).toBe(true);
    expect(post.mock.calls).toEqual([['/channels/import/mirth', { xml: expect.stringContaining(XML), collisionMode: 'SKIP', dryRun: true }]]);

    answer(answers([channel('ADT')]));
    await screen.findByText(PREVIEW);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Import' }).disabled).toBe(false);
  });

  it('says for each channel why it stays disabled, what to write and what differs', async () => {
    await preview([
      channel('Plain'),
      channel('Held', { holds: ['the attachment handler is not carried over'], warnings: ['its source reads text as UTF-8'], drafts: [{ name: 'Send, transformer step 2', left: 2 }, { name: 'Preprocessor', left: 0 }] }),
      channel('Off', { disabledInMirth: true }),
    ]);
    expect(screen.getByText(/channels in the file/).textContent).toBe('3 channels in the file, 1 disabled until you decide, 1 with scripts to check');
    expect(chips('Plain')).toEqual([]);
    expect(chips('Held')).toEqual(['Disabled until you decide', '2 scripts to check']);
    expect(chips('Off')).toEqual(['Disabled in Mirth']);
    within(row('Held')).getByText('1 difference from Mirth');
    expect(screen.queryByRole('button', { name: 'Details of Plain' })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();

    expect(screen.queryByText('The attachment handler is not carried over')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Details of Held' }));
    expect(within(row('Held')).getAllByRole('heading').map((h) => [h.textContent, ...within(h.parentElement!).getAllByRole('listitem').map((li) => li.textContent)])).toEqual([
      ['Why it is disabled until you decide', 'The attachment handler is not carried over'],
      ['Scripts to check and accept in the channel', 'Send, transformer step 2: 2 pieces left to write', 'Preprocessor: converted, to be checked'],
      ['What differs from Mirth', 'Its source reads text as UTF-8'],
    ]);
  });

  it('shows the details of a single channel at once, and what belongs to none', async () => {
    await preview([], { convertResult: { reports: [channel('ADT', { warnings: ['an odd setting'] })], general: ['the backup has alerts'] } });
    screen.getByText('An odd setting');
    screen.getByText('The backup has alerts');
  });

  async function choose(mode: RegExp): Promise<void> {
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Collision Mode' }));
    fireEvent.click(screen.getByRole('option', { name: mode }));
    await screen.findByText(PREVIEW);
  }

  it('says what would happen to a channel that is here already, by the choice', async () => {
    const reports = [channel('ADT', { isHere: true, holds: ['a hold'] }), channel('New')];
    await preview(reports);
    expect(chips('ADT')).toEqual(['Already here, stays as it is']);
    expect(chips('New')).toEqual([]);
    expect(screen.getByText(/channels in the file/).textContent).toBe('2 channels in the file');
    expect(screen.queryByRole('button', { name: 'Details of ADT' })).toBeNull();

    post.mockResolvedValueOnce(answers(reports));
    await choose(/^Overwrite/);
    expect(chips('ADT')).toEqual(['Replaces the one here', 'Disabled until you decide']);
    expect(screen.getByText(/channels in the file/).textContent).toBe('2 channels in the file, 1 disabled until you decide');

    post.mockResolvedValueOnce(answers(reports));
    await choose(/^Create New/);
    expect(chips('ADT')).toEqual(['Already here, comes in as a copy', 'Disabled until you decide']);
    expect(post.mock.calls.map(([, body]) => body as unknown)).toEqual(['SKIP', 'OVERWRITE', 'RENAME'].map((collisionMode) => ({ xml: XML, collisionMode, dryRun: true })));
  });

  it('waits for the group its channels join, when there is a choice', async () => {
    groups.of = [{ id: 'g1', name: 'Lab' }, { id: 'g2', name: 'Imaging' }];
    await preview([channel('ADT')]);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Import' });
    expect(button.disabled).toBe(true);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /^Group/ }));
    fireEvent.click(screen.getByRole('option', { name: 'Imaging' }));
    post.mockResolvedValueOnce(answers([channel('ADT', { outcome: 'created' })]));
    fireEvent.click(button);
    await screen.findByText(/^Import complete/);
    expect(post.mock.lastCall?.[1]).toEqual({ xml: XML, collisionMode: 'SKIP', dryRun: false, groupId: 'g2' });
  });

  it('that cannot be read is not imported, and can be tried again', async () => {
    post.mockResolvedValueOnce({ success: false, error: { code: 'INVALID_INPUT', message: 'No channels found in XML' } });
    show();
    pick('other.xml', '<html/>');
    await screen.findByText('No channels found in XML');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Import' }).disabled).toBe(true);

    post.mockResolvedValueOnce(answers([channel('ADT')]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText(PREVIEW);
  });

  it('leads to the channels it made, and says what became of the others', async () => {
    await preview(['New', 'Old', 'Kept', 'Bad'].map((name) => channel(name)));
    const details = { holds: ['a hold'], warnings: ['a warning'] };
    post.mockResolvedValueOnce(answers([
      channel('New', { outcome: 'created', ...details }), channel('Old', { outcome: 'updated' }),
      channel('Kept', { outcome: 'skipped', ...details }), channel('Bad', { outcome: 'failed', ...details }),
    ], {
      importResult: { created: 1, updated: 1, skipped: 1, errors: ['Channel "Bad": not imported'], notices: [] },
      codeTemplates: { created: 3, updated: 0, skipped: 1 },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await screen.findByText(/^Import partly done/);

    expect(post.mock.lastCall).toEqual(['/channels/import/mirth', { xml: XML, collisionMode: 'SKIP', dryRun: false }]);
    expect(screen.getByRole('alert').textContent).toBe('Import partly done: 1 created, 1 updated, 1 skipped, 1 error. Code templates: 3 created, 0 updated, 1 skippedChannel "Bad": not imported');
    expect(screen.getAllByRole('link').map((link) => [link.getAttribute('href'), link.getAttribute('target')])).toEqual(['New', 'Old', 'Kept'].map((name) => [`/channels/id-${name}`, '_blank']));
    expect(['New', 'Old', 'Kept', 'Bad'].map(chips)).toEqual([['Created', 'Disabled until you decide'], ['Updated'], ['Left as it was'], ['Not imported']]);
    expect(screen.getByText(/channels in the file/).textContent).toBe('4 channels in the file, 1 disabled until you decide');
    expect(screen.getAllByRole('button', { name: /^Details of/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Details of New']);
    screen.getByText(/The import deploys nothing/);
    // Only its button closes what is nowhere else to read.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    screen.getByText(/^Import partly done/);
    // The result is on screen, so no preview is asked for again.
    await waitFor(() => { expect(post).toHaveBeenCalledTimes(2); });
  });

  it('that failed to import is still there to try again', async () => {
    await preview([channel('ADT')]);
    post.mockResolvedValueOnce({ success: false, error: { code: 'FORBIDDEN', message: 'You cannot change this group' } });
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect((await screen.findByRole('alert')).textContent).toBe('You cannot change this group');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Import' }).disabled).toBe(false);
  });
});
