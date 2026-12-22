import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ImportResult } from '@galvanigraph/core-models';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../../../api/client.js', () => ({ api: { post } }));
vi.mock('../../../hooks/use-new-channel-groups.js', () => ({ useNewChannelGroups: () => null }));

const { ImportDialog } = await import('../ImportDialog.js');

afterEach(() => { cleanup(); post.mockReset(); });

async function importAnswering(result: ImportResult): Promise<void> {
  post.mockResolvedValue({ success: true, data: result });
  render(<ImportDialog open onClose={vi.fn()} onSuccess={vi.fn()} />);
  const file = new File(['{"channels":[{}]}'], 'channels.json', { type: 'application/json' });
  // jsdom's File has no text().
  Object.defineProperty(file, 'text', { value: () => Promise.resolve('{"channels":[{}]}') });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  fireEvent.click(await screen.findByRole('button', { name: 'Import' }));
  await screen.findByText(/^Import (complete|partly done)/);
}

const alerts = (): Array<{ text: string | null; severity: string | undefined }> =>
  screen.getAllByRole('alert').map((a) => ({ text: a.textContent, severity: /color(Success|Warning|Info|Error)/.exec(a.className)?.[1] }));

describe('ImportDialog result', () => {
  it('says that a deleted channel is back, and how many sends wait on its queues', async () => {
    const notice = 'Channel "ADT" was deleted here and is back under its ID. Sends that still wait on its queues: 2';
    await importAnswering({ created: 1, updated: 0, skipped: 0, errors: [], notices: [notice] });
    expect(alerts()).toEqual([{ text: 'Import complete: 1 created, 0 updated, 0 skipped', severity: 'Success' }, { text: notice, severity: 'Info' }]);
  });

  it('says why a channel was not imported, as a warning', async () => {
    await importAnswering({ created: 1, updated: 0, skipped: 0, errors: ['Channel "ORU": not imported; no reason'], notices: [] });
    expect(alerts()).toEqual([{ text: 'Import partly done: 1 created, 0 updated, 0 skipped, 1 errorChannel "ORU": not imported; no reason', severity: 'Warning' }]);
  });
});
