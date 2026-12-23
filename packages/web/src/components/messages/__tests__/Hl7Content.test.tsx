import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../../styles/theme.js';
import { useNotificationStore } from '../../../stores/notification.store.js';
import { FIRST_HL7_VIEW, Hl7Content } from '../Hl7Content.js';

const ORU = [
  'MSH|^~\\&|LAB|NORTH|EHR|HOSP|20260228140000||ORU^R01|MSG1|P|2.5',
  'PID|1||4711^^^NORTH||DOE^JANE||19900101',
  'OBX|1|TX|NOTE||first\\.br\\second \\T\\ last',
  'OBX|2|NM|NA^Sodium||140',
];

function Viewer({ content, codePoints }: { readonly content: string; readonly codePoints: boolean }): ReactNode {
  const [view, setView] = useState(FIRST_HL7_VIEW);
  return <Hl7Content content={content} view={view} onViewChange={setView} codePoints={codePoints} />;
}

const show = (content: string, codePoints = false): ReturnType<typeof render> =>
  render(<ThemeProvider theme={lightTheme}><Viewer content={content} codePoints={codePoints} /></ThemeProvider>);

const find = (text: string): void => { fireEvent.change(screen.getByLabelText('Find a field'), { target: { value: text } }); };
const rowOf = (path: string): HTMLElement => screen.getByRole('button', { name: `Copy path ${path}` }).closest('tr')!;
const paths = (): (string | null)[] => screen.queryAllByTitle('Copy path').map((b) => b.textContent);

const writeText = vi.fn<(text: string) => Promise<void>>();
beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('MSG-SRCH-09: a stored HL7 message, field by field', () => {
  it('shows each value with its path and name, and no empty field until asked', () => {
    show(ORU.join('\r'));

    expect(rowOf('PID.5.1').textContent).toContain('PID.5.1Family NameDOE');
    expect(screen.getByRole('region', { name: 'OBX[2] Observation' })).toBeTruthy();
    expect(paths()).not.toContain('PID.2');

    fireEvent.click(screen.getByLabelText('Empty fields'));

    expect(rowOf('PID.2').textContent).toContain('empty');
  });

  it('shows what an escape sequence stands for, with the value as it was sent', () => {
    show(ORU.join('\r'));

    const row = rowOf('OBX[1].5');
    expect(row.textContent).toContain('firstline break\nsecond & last');
    expect(row.textContent).toContain('as sent first\\.br\\second \\T\\ last');
    expect(rowOf('PID.5.1').textContent).not.toContain('as sent');
  });

  it('reads hex escapes as the channel is set to', () => {
    show('MSH|^~\\&|A\rNTE|1||it\\X2019\\s', true);
    expect(rowOf('NTE.3').textContent).toContain('it’s');
  });

  it('copies a path and a value', async () => {
    show(ORU.join('\r'));

    fireEvent.click(screen.getByRole('button', { name: 'Copy path OBX[1].5' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy value of OBX[1].5' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy value of PID.5' }));

    expect(writeText.mock.calls).toEqual([['OBX[1].5'], ['first\\.br\\second & last'], ['DOE^JANE']]);
    await waitFor(() => { expect(useNotificationStore.getState().notifications.map((n) => n.message)).toContain('OBX[1].5 copied'); });
  });

  it('says so when the browser has no clipboard', () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
    show(ORU.join('\r'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy path PID.1' }));
    expect(useNotificationStore.getState().notifications.map((n) => n.message)).toContain('PID.1 could not be copied. Select it and copy it by hand.');
  });
});

describe('finding a field', () => {
  it('leaves what matches by path or name, and says when nothing does', async () => {
    show(ORU.join('\r'));

    find('OBX.5');
    await waitFor(() => { expect(paths()).toEqual(['OBX[1].5', 'OBX[2].5']); });
    find('family name');
    await waitFor(() => { expect(paths()).toEqual(['PID.5', 'PID.5.1']); });
    find('PID.30');
    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('Nothing in this message matches "PID.30".'); });
  });

  it.each([
    ['a line that is no segment', 'MSH|^~\\&|A\rstray text here', 'stray', 'stray text here'],
    ['a line around the messages of a batch', 'BHS|^~\\&|BATCHLAB\rMSH|^~\\&|A\rBTS|1', 'batchlab', 'BHS|^~\\&|BATCHLAB'],
  ])('finds %s', async (_name, content, query, line) => {
    show(content);
    find(query);
    await waitFor(() => { expect(paths()).toEqual([]); });
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('keeps a message that it cannot search on screen, and says that it was not searched', async () => {
    show('BHS|^~\\&|LAB\rMSH|^~\\&|A\rPID|1\rMSH|^^\rPID|2||4711');
    find('4711');
    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe('Nothing in this message matches "4711". What could not be split into fields was not searched.'); });
    expect(screen.getByRole('group', { name: 'Stored text' }).textContent).toContain('PID|2||4711');
    expect(paths()).toEqual([]);
  });

  it('looks past the segments that are shown at first', async () => {
    show(['MSH|^~\\&|A', ...Array.from({ length: 300 }, (_, i) => `OBX|${String(i + 1)}|NM|T${String(i + 1)}||${String(i)}`)].join('\r'));
    expect(screen.getAllByRole('region')).toHaveLength(100);

    find('OBX[250].3');
    await waitFor(() => { expect(paths()).toEqual(['OBX[250].3']); });

    find('');
    fireEvent.click(await screen.findByRole('button', { name: 'Show 100 more segments' }));
    expect(screen.getAllByRole('region')).toHaveLength(200);
  });
});

describe('the stored text', () => {
  it.each([['\r', 'CR'], ['\n', 'LF'], ['\r\n', 'CRLF']])('is one click away, a line for each segment (%j)', (end, mark) => {
    show(ORU.join(end));
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));

    const lines = [...screen.getByRole('group', { name: 'Stored text' }).children].map((l) => l.textContent);
    expect(lines).toEqual(ORU.map((s, i) => `${String(i + 1)}${s}${i < ORU.length - 1 ? mark : ''}`));
  });

  it('is copied as it is stored', () => {
    const stored = `\uFEFF${ORU.join('\r\n')}\r\n\u001C`;
    show(stored);
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    const text = screen.getByRole('group', { name: 'Stored text' }).textContent;
    expect(text).toContain('[U+FEFF]MSH|');
    expect(text).toContain('␜');

    fireEvent.click(screen.getByRole('button', { name: 'Copy content' }));

    expect(writeText).toHaveBeenCalledWith(stored);
  });
});

describe('a message that is hard to show', () => {
  it('opens as text, with the reason, when its header is broken', () => {
    show('MSH|^^\rPID|1||4711');
    expect(screen.getByRole('alert').textContent).toContain('MSH-2');
    expect(screen.getByRole('group', { name: 'Stored text' }).textContent).toContain('PID|1||4711');
  });

  it('keeps a line that is no segment', () => {
    show('MSH|^~\\&|A\rnot a segment|x');
    expect(within(screen.getByRole('region', { name: 'Line that is not a segment' })).getByText('not a segment|x')).toBeTruthy();
  });

  it('keeps a second header that has separators of its own', () => {
    show('MSH|^~\\&|A\rMSH#:*!@#B');
    expect(within(screen.getByRole('region', { name: 'Line that is not a segment' })).getByText('MSH#:*!@#B')).toBeTruthy();
  });

  it('shows a batch as its messages, one by one', () => {
    show('BHS|^~\\&|LAB\rMSH|^~\\&|A\rPID|1\rMSH|^^\rPID|2\rBTS|2');
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Message 1 of 2', 'Message 2 of 2']);
    expect(screen.getByText('BHS|^~\\&|LAB')).toBeTruthy();
    expect(paths()).toContain('PID.1');
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('never takes its text for HTML', () => {
    show('MSH|^~\\&|A\rNTE|1||<img src=x onerror=alert(1)>');
    expect(rowOf('NTE.3').querySelector('img')).toBeNull();
    expect(rowOf('NTE.3').textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('opens within two seconds when one value holds 5 MB, and lays out only the start of it', () => {
    const started = performance.now();
    show(`MSH|^~\\&|A\rOBX|1|ED|PDF||^AP^PDF^Base64^${'QUJD'.repeat(1_310_720)}`);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(document.body.textContent.length).toBeLessThan(20_000);

    fireEvent.click(within(rowOf('OBX.5.5')).getByRole('button', { name: 'Show 50,000 more of 5,242,880 characters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));

    expect(document.body.textContent.length).toBeLessThan(20_000);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('opens a 5 MB report with a formatting command on each line as fast, and never cuts a command in two', () => {
    const line = `${'x'.repeat(66)}\\.br\\`;
    const started = performance.now();
    show(`MSH|^~\\&|A\rOBX|1|TX|REPORT||${line.repeat(74_000)}`);
    expect(performance.now() - started).toBeLessThan(2000);

    const value = rowOf('OBX.5').querySelector('.value')!;
    expect(value.querySelectorAll('.formatting')).toHaveLength(14);
    expect(value.textContent.split('Show')[0]).toBe(`${`${'x'.repeat(66)}line break\n`.repeat(14)}${'x'.repeat(6)}… `);
  });
});
