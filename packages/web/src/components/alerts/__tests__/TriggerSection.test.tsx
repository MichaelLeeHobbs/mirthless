import { useState, type ReactNode } from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../../styles/theme.js';
import { TriggerSection } from '../TriggerSection.js';
import { DEFAULT_TRIGGER, type TriggerFormValues } from '../trigger-form.js';

const channel = vi.fn<(id: string | null) => { data?: unknown; error: Error | null }>();
vi.mock('../../../hooks/use-channels.js', () => ({ useChannel: (id: string | null) => channel(id) }));

beforeEach(() => {
  channel.mockImplementation((id) => ({ error: null, ...(id === null ? {} : { data: { destinations: [{ metaDataId: 1, name: 'Lab' }, { metaDataId: 2, name: 'Archive' }] } }) }));
});
afterEach(() => { cleanup(); });

/** With what the form now holds. */
function open(values: Partial<TriggerFormValues>, channelIds: readonly string[] | null = null): () => TriggerFormValues {
  let now: TriggerFormValues = { ...DEFAULT_TRIGGER, ...values };
  function Form(): ReactNode {
    const [held, setHeld] = useState(now);
    now = held;
    return <TriggerSection values={held} onChange={setHeld} channelIds={channelIds} />;
  }
  render(<ThemeProvider theme={darkTheme}><Form /></ThemeProvider>);
  return () => now;
}

const type = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const tick = (label: string): void => { fireEvent.click(screen.getByRole('checkbox', { name: label })); };
const isInvalid = (label: string): boolean => screen.getByLabelText(label).getAttribute('aria-invalid') === 'true';

describe('TriggerSection', () => {
  it.each([
    ['A channel reports an error', 'Regex Filter (optional)'],
    ['A started channel receives no messages', 'Minutes without a message'],
    ['Messages pile up in a queue', 'More than this many messages'],
    ['Too many messages fail', 'More than this percentage'],
  ])('shows the fields of "%s" and no others', (option, field) => {
    const fields = ['Regex Filter (optional)', 'Minutes without a message', 'More than this many messages', 'More than this percentage'];
    open({ type: option === 'A channel reports an error' ? 'NO_MESSAGES' : 'CHANNEL_ERROR' });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Trigger when' }));
    fireEvent.click(screen.getByRole('option', { name: option }));

    expect(fields.filter((f) => screen.queryByLabelText(f) !== null)).toEqual([field]);
  });

  it('marks a regex that does not compile, saying why', () => {
    open({ regex: '[unclosed' });
    expect(isInvalid('Regex Filter (optional)')).toBe(true);
    expect(screen.getByText(/Unterminated character class/)).toBeTruthy();
  });

  it('does not mark a regex that compiles', () => {
    open({ regex: 'timeout|refused' });
    expect(isInvalid('Regex Filter (optional)')).toBe(false);
    expect(screen.getByText('Only trigger when the error message matches this regular expression')).toBeTruthy();
  });

  it('marks a number that cannot be saved, and keeps it as typed', () => {
    const form = open({ type: 'NO_MESSAGES' });
    type('Minutes without a message', '0');
    expect(form().silentMinutes).toBe('0');
    expect(isInvalid('Minutes without a message')).toBe(true);
    expect(screen.getByText('Enter a whole number, from 1 to 10,080.')).toBeTruthy();
  });

  describe('active hours', () => {
    it('are set with the days, the times and the zone, and dropped when unticked', () => {
      const form = open({ type: 'NO_MESSAGES' });
      tick('Only during active hours');
      expect(form().activeHours).toEqual({ days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '08:00', end: '18:00', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

      tick('Sun');
      tick('Tue');
      type('From', '22:00');
      expect(screen.getByText('On the next day.')).toBeTruthy();
      fireEvent.focus(screen.getByRole('combobox', { name: 'Time zone' }));
      fireEvent.change(screen.getByRole('combobox', { name: 'Time zone' }), { target: { value: 'America/Chic' } });
      fireEvent.click(screen.getByRole('option', { name: 'America/Chicago' }));
      expect(form().activeHours).toEqual({ days: ['MON', 'WED', 'THU', 'FRI', 'SUN'], start: '22:00', end: '18:00', timeZone: 'America/Chicago' });

      tick('Only during active hours');
      expect(form().activeHours).toBeNull();
    });

    it('say what is missing', () => {
      open({ type: 'NO_MESSAGES', activeHours: { days: [], start: '', end: '', timeZone: 'UTC' } });
      expect(screen.getByText('Choose at least one day.')).toBeTruthy();
      expect(screen.getAllByText('Enter a time.')).toHaveLength(2);
    });

    it('keep a stored zone that the browser does not list', () => {
      open({ type: 'NO_MESSAGES', activeHours: { days: ['MON'], start: '08:00', end: '08:00', timeZone: 'US/Central' } });
      expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Time zone' }).value).toBe('US/Central');
      expect(screen.getByText('The whole day.')).toBeTruthy();
    });
  });

  describe('a queue', () => {
    const queue = (): HTMLElement => screen.getByRole('combobox', { name: 'Queue' });

    it('is of one destination only when the alert is for one channel', () => {
      const form = open({ type: 'QUEUE_DEPTH' }, ['c1']);
      fireEvent.mouseDown(queue());
      fireEvent.click(screen.getByRole('option', { name: 'Archive' }));
      expect(form().queue.destination).toBe(2);

      cleanup();
      open({ type: 'QUEUE_DEPTH' }, ['c1', 'c2']);
      expect(queue().getAttribute('aria-disabled')).toBe('true');
      expect(screen.getByText('Choose one channel below to watch the queue of one destination.')).toBeTruthy();
    });

    it('says that a destination the channel no longer has never alerts', () => {
      open({ type: 'QUEUE_DEPTH', queue: { ...DEFAULT_TRIGGER.queue, destination: 7 } }, ['c1']);
      expect(queue().textContent).toBe('Destination 7');
      expect(screen.getByText(/^The channel no longer has this destination/)).toBeTruthy();
    });

    it('does not say so when the channel could not be read', () => {
      channel.mockReturnValue({ error: new Error('Server is starting') });
      open({ type: 'QUEUE_DEPTH', queue: { ...DEFAULT_TRIGGER.queue, destination: 7 } }, ['c1']);
      expect(screen.getByText("Couldn't load the destinations: Server is starting")).toBeTruthy();
    });

    it('takes a depth, an age or both', () => {
      const form = open({ type: 'QUEUE_DEPTH' });
      type('More than this many messages', '20');
      type('For this many minutes', '3');
      tick('A message is queued for too long');
      type('Longer than this many minutes', '45');
      tick('Too many messages are queued');
      expect(screen.queryByLabelText('For this many minutes')).toBeNull();
      expect(form().queue).toEqual({ destination: null, byDepth: false, moreThan: '20', forMinutes: '3', byAge: true, oldestMinutes: '45' });
    });
  });

  it('takes an error rate as a share, a number or both', () => {
    const form = open({ type: 'ERROR_RATE' });
    type('Over the last (minutes)', '30');
    type('More than this percentage', '2.5');
    type('Of at least this many messages', '50');
    tick('Too many messages fail');
    type('More than this many failures', '4');
    expect(form().errorRate).toEqual({ windowMinutes: '30', byCount: true, moreThan: '4', byPercent: true, percent: '2.5', ofAtLeast: '50' });
    tick('Too large a share of the messages fails');
    expect(screen.queryByLabelText('More than this percentage')).toBeNull();
  });
});
