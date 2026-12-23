// The script log's tab (#164).

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ReactElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { withScriptLogRun } from '@galvanigraph/core-models';
import { lightTheme } from '../../../styles/theme.js';
import type { MessageLineage } from '../../../hooks/use-messages.js';

const idle = (): Record<string, unknown> => ({ mutate: vi.fn(), isPending: false });
let content: Readonly<Record<string, string>> = {};
let destinations: readonly Record<string, unknown>[] = [];
const FIRST = { original: null, later: [], moreLater: false };
let lineage: MessageLineage = FIRST;
const openMessage = vi.fn();
vi.mock('../../../hooks/use-messages.js', () => ({
  useMessageDetail: () => ({
    data: {
      messageId: 7, receivedAt: '2026-11-25T10:00:00Z', processedAt: null, processed: true, lineage,
      connectors: [{ metaDataId: 0, connectorName: 'Source', status: 'TRANSFORMED', sendAttempts: 0, content }, ...destinations],
    },
    isLoading: false, error: null,
  }),
  useDeleteMessage: idle,
}));
vi.mock('../../../hooks/use-message-actions.js', () => ({ useResendDestination: idle }));
vi.mock('../../../hooks/use-permissions.js', () => ({ usePermissions: () => ({ has: () => true, hasEverywhere: () => true, hasOnGroups: () => true }) }));

vi.mock('../../../api/client.js', () => ({ api: { get: () => Promise.resolve({ success: true, data: [] }) } }));

const { MessageDetailPanel } = await import('../MessageDetail.js');

const client = new QueryClient();
const panel = (channelDeleted: boolean, codePoints = false): ReactElement => (
  <QueryClientProvider client={client}>
    <ThemeProvider theme={lightTheme}><MessageDetailPanel channelId="c1" messageId={7} channelDeleted={channelDeleted} codePoints={codePoints} onOpenMessage={openMessage} /></ThemeProvider>
  </QueryClientProvider>
);

function show(channelDeleted: boolean): ReturnType<typeof render> {
  return render(panel(channelDeleted));
}

function open(stored: Readonly<Record<string, string>>): void {
  content = stored;
  show(false);
}

const LOG = withScriptLogRun(null, { script: 'Source filter', lines: [{ level: 'WARN', time: '2026-11-25T10:00:00.000Z', text: 'no MRN' }], leftOut: 2 });

afterEach(() => { cleanup(); destinations = []; lineage = FIRST; openMessage.mockReset(); });

describe('MSG-REP-02: a message that was reprocessed', () => {
  it('leads to the messages made of it', () => {
    lineage = { original: null, later: [9, 12], moreLater: false };
    open({ raw: 'a' });

    fireEvent.click(screen.getByRole('button', { name: '#12' }));

    expect(screen.getByText(/^Reprocessed as/).textContent).toBe('Reprocessed as #9, #12');
    expect(openMessage).toHaveBeenCalledExactlyOnceWith(12);
  });

  it('leads to the one it was made of, and says that there are more', () => {
    lineage = { original: { messageId: 3, stored: true }, later: [9], moreLater: true };
    open({ raw: 'a' });

    fireEvent.click(screen.getByRole('button', { name: '#3' }));

    expect(openMessage).toHaveBeenCalledExactlyOnceWith(3);
    expect(screen.getByText(/reprocessed again as/).textContent).toBe('The same message was reprocessed again as #9 and more');
  });

  it('names one that is deleted without a link to it', () => {
    lineage = { original: { messageId: 3, stored: false }, later: [], moreLater: false };
    open({ raw: 'a' });

    expect(screen.getByText('Reprocessed from #3, which is deleted')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '#3' })).toBeNull();
  });

  it('says nothing of a message that never was', () => {
    open({ raw: 'a' });
    expect(screen.queryByText(/reprocessed/i)).toBeNull();
  });
});

// A deleted channel's messages cannot be sent again: nothing would deliver them (#202).
describe('the resend of a destination', () => {
  it.each([[false, false], [true, true]])('is offered unless the channel is deleted (deleted: %s)', (channelDeleted, disabled) => {
    destinations = [{ metaDataId: 1, connectorName: 'HL7 out', status: 'ERROR', sendAttempts: 1, content: {} }];
    content = {};
    show(channelDeleted);

    fireEvent.click(screen.getByRole('tab', { name: 'HL7 out' }));

    expect(screen.getByRole('button', { name: 'Resend' })).toHaveProperty('disabled', disabled);
  });
});

describe('MSG-SRCH-09: the stages of an HL7 message', () => {
  const CAFE = 'MSH|^~\\&|A\rNTE|1||caf\\X00E9\\';
  const comment = (): string | null => screen.getByRole('button', { name: 'Copy path NTE.3' }).closest('tr')!.querySelector('.value')!.textContent;

  it('are read with the setting of the sender, but the answer of a partner is not', () => {
    content = { raw: CAFE, sent: CAFE, response: CAFE, responseTransformed: CAFE };
    render(panel(false, true));

    const shown = ['Raw', 'Sent', 'Response', 'Transformed Response'].map((name) => {
      fireEvent.click(screen.getByRole('tab', { name }));
      return comment()?.split('as sent')[0];
    });

    expect(shown).toEqual(['café', 'café', `caf${String.fromCharCode(0)}é`, `caf${String.fromCharCode(0)}é`].map((t) => t.replaceAll(String.fromCharCode(0), String.fromCharCode(0x2400))));
  });

  it('keep what is looked for, and an error is never split into fields', () => {
    open({ raw: CAFE, transformed: CAFE, error: 'MSH-2 names no separators' });
    fireEvent.change(screen.getByLabelText('Find a field'), { target: { value: 'NTE.3' } });

    fireEvent.click(screen.getByRole('tab', { name: 'Transformed' }));
    expect(screen.getByLabelText('Find a field')).toHaveProperty('value', 'NTE.3');

    fireEvent.click(screen.getByRole('tab', { name: 'Error' }));
    expect(screen.getByText('MSH-2 names no separators')).toBeTruthy();
    expect(screen.queryByLabelText('Find a field')).toBeNull();
  });
});

describe('MSG-SRCH-08: a stored JSON message', () => {
  it('has every number and key on screen as they are stored (#838)', () => {
    open({ raw: '{"mrn":12345678901234567890,"dose":1.10,"dose":2.50}' });
    const shown = screen.getByRole('group', { name: 'Stored text' }).textContent;
    expect(shown).toContain('"mrn": 12345678901234567890,');
    expect(shown).toMatch(/"dose": 1\.10,.*"dose": 2\.50/);
  });
});

describe('the maps of a message', () => {
  it('include those a response transformer reads later (#416)', () => {
    open({ raw: 'MSH|^~', destinationMaps: '{"channelMap":{"mrn":"4711"},"connectorMap":{},"responseMap":{}}' });
    fireEvent.click(screen.getByText('Maps'));

    expect(screen.getByText('destinationMaps')).toBeTruthy();
  });
});

describe('an answer that could not be read as it was sent (#722)', () => {
  it('has a tab beside the response that says so', () => {
    open({ sent: 'MSH|^~', response: 'MSA|AA|1|P\ufffd', responseError: 'Payload is not valid UTF-8' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Sent', 'Response', 'Response Error']);

    fireEvent.click(screen.getByRole('tab', { name: 'Response Error' }));

    expect(screen.getByText('Payload is not valid UTF-8')).toBeTruthy();
  });
});

describe('MSG-SRCH-08: what a response transformer made of the answer (#759)', () => {
  it('has a tab of its own beside the answer of the partner', () => {
    open({ sent: 'MSH|^~', response: 'MSA|AE|1', responseTransformed: 'MSA|AA|1' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Sent', 'Response', 'Transformed Response']);

    fireEvent.click(screen.getByRole('tab', { name: 'Transformed Response' }));

    expect(screen.getByText('MSA|AA|1')).toBeTruthy();
    expect(screen.queryByText('MSA|AE|1')).toBeNull();
  });

  it('has no tab when no response transformer ran', () => {
    open({ sent: 'MSH|^~', response: 'MSA|AE|1' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Sent', 'Response']);
  });
});

describe('the content tab that is chosen (#772)', () => {
  const chosen = (): (string | null)[] => screen.getAllByRole('tab', { selected: true }).map((tab) => tab.textContent);

  it('stays when a new delivery stores something before it, and gives way to the first when its content is gone', () => {
    content = { sent: 'MSH|^~', response: 'MSA|AE|1', error: 'refused' };
    const { rerender } = show(false);
    fireEvent.click(screen.getByRole('tab', { name: 'Error' }));

    content = { ...content, responseError: 'not UTF-8' };
    rerender(panel(false));
    expect(chosen()).toEqual(['Error']);
    expect(screen.getByText('refused')).toBeTruthy();

    content = { sent: 'MSH|^~', response: 'MSA|AA|1' };
    rerender(panel(false));
    expect(chosen()).toEqual(['Sent']);
    expect(screen.getByText('MSH|^~')).toBeTruthy();
  });

  it('is the same one for another destination', () => {
    content = {};
    destinations = [
      { metaDataId: 1, connectorName: 'Lab', status: 'ERROR', sendAttempts: 1, content: { sent: 'to the lab', response: 'MSA|AA|1', responseTransformed: 'taken', error: 'late' } },
      { metaDataId: 2, connectorName: 'Ward', status: 'ERROR', sendAttempts: 1, content: { raw: 'raw', sent: 'to the ward', response: 'MSA|AE|2', error: 'refused' } },
    ];
    show(false);
    fireEvent.click(screen.getByRole('tab', { name: 'Lab' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Response' }));

    fireEvent.click(screen.getByRole('tab', { name: 'Ward' }));

    expect(chosen()).toEqual(['Ward', 'Response']);
    expect(screen.getByText('MSA|AE|2')).toBeTruthy();
  });
});

describe('the script log of a message', () => {
  it('has a tab after the contents, which shows its lines', () => {
    open({ raw: 'MSH|^~', scriptLog: LOG });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Raw', 'Script Log']);

    fireEvent.click(screen.getByRole('tab', { name: 'Script Log' }));

    expect(screen.getByLabelText('Log of Source filter').textContent).toContain('WARN  no MRN');
    expect(screen.getByText('2 more lines of this run are not kept')).toBeTruthy();
    expect(screen.queryByText(LOG)).toBeNull();
  });

  it('has none when the scripts logged nothing', () => {
    open({ raw: 'MSH|^~' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Raw']);
  });
});
