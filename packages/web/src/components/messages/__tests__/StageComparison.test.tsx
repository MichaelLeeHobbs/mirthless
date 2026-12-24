import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { cleanup, fireEvent, render, screen, within, type RenderResult } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';

type Content = Readonly<Record<string, string>>;
let stored: readonly Content[] = [];
let isLoading = false;
const NAMES = ['Source', 'Lab', 'Ward'];
vi.mock('../../../hooks/use-messages.js', () => ({
  useMessageDetail: () => ({
    data: {
      messageId: 7, receivedAt: '2026-11-25T10:00:00Z', processedAt: null, processed: true, lineage: { original: null, later: [], moreLater: false },
      connectors: stored.map((content, i) => ({ metaDataId: i, connectorName: NAMES[i], status: 'SENT', sendAttempts: 0, content })),
    },
    isLoading, error: null,
  }),
  useDeleteMessage: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('../../../hooks/use-message-actions.js', () => ({ useResendDestination: () => ({ mutate: vi.fn(), isPending: false }) }));
vi.mock('../../../hooks/use-permissions.js', () => ({ usePermissions: () => ({ has: () => true, hasEverywhere: () => true, hasOnGroups: () => true }) }));
vi.mock('../../../api/client.js', () => ({ api: { get: () => Promise.resolve({ success: true, data: [] }) } }));
vi.mock('../../editors/CodeDiffEditor.js', () => ({
  CodeDiffEditor: ({ original, modified, originalLabel, modifiedLabel }: Record<string, string>) => <pre data-testid="diff">{[originalLabel, original, modifiedLabel, modified].join('\n')}</pre>,
}));

const { MessageDetailPanel } = await import('../MessageDetail.js');

const client = new QueryClient();
let view: RenderResult;
const panel = (messageId = 7): ReactElement => (
  <QueryClientProvider client={client}>
    <ThemeProvider theme={lightTheme}><MessageDetailPanel channelId="c1" messageId={messageId} channelDeleted={false} onOpenMessage={() => undefined} /></ThemeProvider>
  </QueryClientProvider>
);

function open(...connectors: readonly Content[]): void {
  stored = connectors;
  view = render(panel());
}

const tab = (name: string): void => { fireEvent.click(screen.getByRole('tab', { name })); };
const menu = (): HTMLElement => screen.getByRole('combobox', { name: 'Compare with' });
function compareWith(name: string): void {
  fireEvent.mouseDown(menu());
  fireEvent.click(screen.getByRole('option', { name }));
}
const rows = (): (string | null)[][] => screen.getAllByRole('row').map((row) => [...row.children].map((cell) => cell.textContent));
const marked = (): (string | null)[] => [...document.querySelectorAll('mark')].map((m) => m.textContent);

const MSH = 'MSH|^~\\&|LAB|NORTH|EHR|HOSP|20260228140000||ORU^R01|MSG1|P|2.5';
const RAW = `${MSH}\rPID|1||4711||DOE^JANE\rNTE|1||old`;
const SENT = `${MSH}\rPID|1||4711||DOE^JOAN`;

afterEach(cleanup);

describe('MSG-SRCH-12: two stored stages of a message', () => {
  it('of the source and a destination are compared by field, the earlier one first whichever was opened', () => {
    open({ raw: RAW }, { sent: SENT });
    const expected = [
      ['Field', 'Source: Raw', 'Lab: Sent'],
      ['PID.5.2Given Name', 'Source: RawJANE', 'Lab: SentJOAN'],
      ['NTENote', 'Source: RawNTE|1||old', 'Lab: Sentnot there'],
    ];

    compareWith('Lab: Sent');
    expect(rows()).toEqual(expected);
    expect(marked()).toEqual(['ANE', 'OAN']);
    expect(screen.getByText('2 differences')).toBeTruthy();

    compareWith('Nothing');
    expect(screen.getByRole('group', { name: 'HL7 fields' })).toBeTruthy();

    tab('Lab');
    compareWith('Source: Raw');
    expect(rows()).toEqual(expected);
  });

  it('keep what they are compared with from one destination to the next, and on its own tab show it alone', () => {
    open({ raw: RAW, transformed: SENT }, { sent: SENT }, { sent: SENT.replace('JOAN', 'JO') });
    tab('Lab');
    compareWith('Source: Raw');

    tab('Ward');
    expect(rows()[1]).toEqual(['PID.5.2Given Name', 'Source: RawJANE', 'Ward: SentJO']);

    tab('Source');
    expect(menu().textContent).not.toContain('Raw');
    expect(screen.getByRole('group', { name: 'HL7 fields' })).toBeTruthy();
  });

  it('stay chosen while another message loads', () => {
    open({ raw: RAW, transformed: SENT });
    tab('Transformed');
    compareWith('Source: Raw');

    isLoading = true;
    view.rerender(panel(8));
    expect(screen.queryByRole('tab', { name: 'Transformed' })).toBeNull();
    isLoading = false;
    stored = [{ raw: RAW, transformed: SENT.replace('JOAN', 'JO') }];
    view.rerender(panel(8));

    expect(screen.getByRole('tab', { name: 'Transformed' }).getAttribute('aria-selected')).toBe('true');
    expect(menu().textContent).toContain('Source: Raw');
    expect(marked()).toEqual(['ANE', 'O']);
  });

  it('are offered only when there are two, and never the text of an error', () => {
    open({ raw: RAW, error: 'refused', processingError: 'late' });
    expect(screen.queryByRole('combobox', { name: 'Compare with' })).toBeNull();
    cleanup();

    open({ raw: RAW, error: 'refused' }, { sent: SENT });
    fireEvent.mouseDown(menu());
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Nothing', 'Lab: Sent']);
    fireEvent.click(screen.getByRole('option', { name: 'Lab: Sent' }));
    tab('Error');
    expect(screen.queryByRole('combobox', { name: 'Compare with' })).toBeNull();
    expect(screen.getByText('refused')).toBeTruthy();
  });

  it('show what differs in a long value, and how much around it is the same', () => {
    const value = (middle: string): string => `${MSH}\rOBX|1|TX|N||${'a'.repeat(5_000)}${middle}${'b'.repeat(5_000)}`;
    open({ raw: value('1 '), sent: value('2') });
    compareWith('Source: Sent');

    expect(marked()).toEqual(['1 ', '2']);
    const cell = rows()[1]![1]!;
    expect(cell).toContain('4,880 characters that are the same');
    expect(cell.length).toBeLessThan(500);
  });

  it('never cut a character in half where the same text is left out', () => {
    const many = String.fromCodePoint(0x1F489).repeat(200);
    const value = (middle: string): string => `${MSH}\rOBX|1|TX|N||${many}x${middle}y${many}`;
    open({ raw: value('1'), sent: value('2') });
    compareWith('Source: Sent');
    expect(rows()[1]![1]).not.toMatch(/\p{Cs}/u);
  });

  it('say that fields are the same when only the writing differs, or when nothing does', () => {
    open({ raw: RAW, transformed: RAW, sent: `${RAW.replaceAll('\r', '\r\n')}|` });
    compareWith('Source: Transformed');
    expect(screen.getByRole('status').textContent).toBe('The two are the same, character for character.');

    compareWith('Source: Sent');
    expect(screen.getByRole('status').textContent).toContain('Every field has the same value.');
  });

  it('show a long list of differences in steps', () => {
    const results = (value: string): string => [MSH, ...Array.from({ length: 250 }, (_, i) => `OBX|${String(i + 1)}|NM|C${String(i)}||${value}`)].join('\r');
    open({ raw: results('1'), sent: results('2') });
    compareWith('Source: Sent');

    expect(rows()).toHaveLength(201);
    fireEvent.click(screen.getByRole('button', { name: 'Show more: 50 differences left' }));
    expect(rows()).toHaveLength(251);
  });
});

describe('MSG-SRCH-12: two stages compared as text', () => {
  const diff = async (): Promise<string | null> => (await screen.findByTestId('diff')).textContent;

  it('are HL7 too when asked, with characters that are not seen made visible', async () => {
    open({ raw: RAW, sent: `${SENT}\u200B` });
    compareWith('Source: Sent');
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));

    expect(await diff()).toBe(['Source: Raw', RAW.replaceAll('\r', '\n'), 'Source: Sent', `${SENT.replaceAll('\r', '\n')}[U+200B]`].join('\n'));
    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));
    expect(within(screen.getByRole('table')).getByText('Given Name')).toBeTruthy();
  });

  it('are JSON with a line for each value and every number as stored, and XML with a line for each element', async () => {
    open({ raw: '{"mrn":12345678901234567890}', transformed: '<a><b>1</b></a>' });
    compareWith('Source: Transformed');

    expect(await diff()).toBe('Source: Raw\n{\n  "mrn": 12345678901234567890\n}\nSource: Transformed\n<a>\n<b>1</b>\n</a>');
    expect(screen.queryByRole('button', { name: 'Fields' })).toBeNull();
  });

  it('say so when one has the sign that stands here for the character of the other', () => {
    open({ raw: `a${String.fromCharCode(1)}b`, sent: `a${String.fromCharCode(0x2401)}b` });
    compareWith('Source: Sent');
    expect(screen.getByRole('status').textContent).toContain('differ only in characters that are not seen');
  });

  it('say when a line is too long for the editor', async () => {
    open({ raw: 'x'.repeat(10_001), transformed: 'x'.repeat(10_000), sent: 'y' });
    compareWith('Source: Transformed');
    await diff();
    expect(screen.getByText(/only the start is shown/)).toBeTruthy();
    tab('Transformed');
    compareWith('Source: Sent');
    await diff();
    expect(screen.queryByText(/only the start is shown/)).toBeNull();
  });

  it('are a batch, which says why it is not compared by field', async () => {
    open({ raw: `BHS|^~\\&|LAB\r${RAW}\rBTS|1`, sent: SENT });
    compareWith('Source: Sent');

    expect(await diff()).toContain('BTS|1');
    expect(screen.getByRole('alert').textContent).toContain('Compared as text. A batch');
  });

  it('say so when only the layout differs, or nothing', () => {
    open({ raw: '{"a":1}', transformed: '{ "a": 1 }', sent: '{"a":1}' });
    compareWith('Source: Transformed');
    expect(screen.getByRole('status').textContent).toBe('The two differ only in line ends or in the spacing of their layout.');

    compareWith('Source: Sent');
    expect(screen.getByRole('status').textContent).toBe('The two are the same, character for character.');
  });
});
