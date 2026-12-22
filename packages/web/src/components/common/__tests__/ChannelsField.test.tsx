import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { useState, type ReactNode } from 'react';

const LISTED = [{ id: 'c1', name: 'ADT In' }, { id: 'c2', name: 'Orders Out' }];
let answer: { data: typeof LISTED | undefined; isLoading: boolean; error: Error | null };

vi.mock('../../../hooks/use-channels.js', () => ({ useChannels: () => answer }));

import { ChannelsField } from '../ChannelsField.js';

const onChange = vi.fn();

function Harness({ initial }: { readonly initial: readonly string[] | null }): ReactNode {
  const [value, setValue] = useState(initial);
  return <ChannelsField value={value} onChange={(next) => { onChange(next); setValue(next); }} helperText="Which channels." chosenLabel="Watched channels" />;
}

function show(initial: readonly string[] | null, state: Partial<typeof answer> = {}): void {
  answer = { data: LISTED, isLoading: false, error: null, ...state };
  onChange.mockReset();
  render(<Harness initial={initial} />);
}

function pick(field: string, option: string): void {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: field }));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

const chips = (): string[] => screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((t) => t !== '');

afterEach(() => { cleanup(); });

describe('ChannelsField (#598)', () => {
  it('keeps a chosen channel that is not listed when another is added, removed or all are cleared, and says it is there', () => {
    show(['hidden', 'c1']);
    expect(chips()).toEqual(['ADT In']);
    expect(screen.getByText('And 1 channel not in your list: deleted, or outside your access. Saving keeps it.')).toBeTruthy();

    pick('Watched channels', 'Orders Out');
    expect(onChange).toHaveBeenLastCalledWith(['hidden', 'c1', 'c2']);
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Watched channels' }), { key: 'Backspace' });
    expect(onChange).toHaveBeenLastCalledWith(['hidden', 'c1']);
    fireEvent.click(screen.getByLabelText('Clear'));
    expect(onChange).toHaveBeenLastCalledWith(['hidden']);
  });

  it('gives back what was chosen, the channel that is not listed too, after a look at "Every channel"', () => {
    show(['hidden', 'c1']);
    pick('Channels', 'Every channel');
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByRole('combobox', { name: 'Watched channels' })).toBeNull();
    pick('Channels', 'Chosen channels');
    expect(onChange).toHaveBeenLastCalledWith(['hidden', 'c1']);
  });

  it('starts with none chosen when every channel was', () => {
    show(null);
    pick('Channels', 'Chosen channels');
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(screen.queryByText(/not in your list/)).toBeNull();
  });

  it('says that the channels could not be loaded, and calls none of the chosen deleted', () => {
    show(['c1'], { data: undefined, error: new Error('Server is starting') });
    expect(screen.getByText("Couldn't load the channels: Server is starting")).toBeTruthy();
    expect(screen.queryByText(/not in your list/)).toBeNull();
  });

  it('calls none of the chosen deleted while the channels load', () => {
    show(['c1'], { data: undefined, isLoading: true });
    expect(screen.queryByText(/not in your list/)).toBeNull();
  });
});
