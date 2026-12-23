import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ImportResult } from '@galvanigraph/core-models';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../../../api/client.js', () => ({ api: { post } }));
vi.mock('../../../hooks/use-new-channel-groups.js', () => ({ useNewChannelGroups: () => null }));

const { ImportDialog } = await import('../ImportDialog.js');

afterEach(() => { cleanup(); post.mockReset(); });

async function startImport(onClose = vi.fn(), text = '{"channels":[{}]}'): Promise<void> {
  render(<ImportDialog open onClose={onClose} onSuccess={vi.fn()} />);
  const file = new File([text], 'channels.json', { type: 'application/json' });
  // jsdom's File has no text().
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(text) });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  fireEvent.click(await screen.findByRole('button', { name: 'Import' }));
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
