import { afterEach, describe, it, expect } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import { HeadersEditor, coerceHeaders } from '../HeadersEditor.js';

afterEach(() => { cleanup(); });

describe('coerceHeaders', () => {
  it('passes through a Record<string,string> unchanged', () => {
    expect(coerceHeaders({ 'X-Api-Key': 'abc', 'Content-Type': 'application/json' })).toEqual({
      'X-Api-Key': 'abc',
      'Content-Type': 'application/json',
    });
  });

  it('drops non-string values from an object', () => {
    expect(coerceHeaders({ a: 'x', b: 3, c: null } as unknown)).toEqual({ a: 'x' });
  });

  it('parses a legacy newline/colon delimited string into an object', () => {
    const raw = 'Authorization: Bearer xyz\nX-Trace: 42';
    expect(coerceHeaders(raw)).toEqual({ Authorization: 'Bearer xyz', 'X-Trace': '42' });
  });

  it('ignores malformed lines without a colon', () => {
    expect(coerceHeaders('garbage\nX-Ok: 1')).toEqual({ 'X-Ok': '1' });
  });

  it('returns an empty object for empty/undefined/array input', () => {
    expect(coerceHeaders('')).toEqual({});
    expect(coerceHeaders(undefined)).toEqual({});
    expect(coerceHeaders(['a', 'b'])).toEqual({});
  });
});

describe('HeadersEditor', () => {
  let saved: Record<string, string> = {};
  let load: (value: Record<string, string>) => void = () => undefined;

  function Harness({ initial }: { readonly initial: Record<string, string> }): ReactElement {
    const [value, setValue] = useState(initial);
    saved = value;
    load = setValue;
    return <HeadersEditor value={coerceHeaders(value)} onChange={setValue} label="Query parameters" noun="Parameter" />;
  }

  const show = (initial: Record<string, string>): void => { render(<Harness initial={initial} />); };
  const type = (label: 'Name' | 'Value', row: number, value: string): void => { fireEvent.change(screen.getAllByLabelText(label)[row]!, { target: { value } }); };
  const add = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Add Parameter' })); };
  const shown = (): ReadonlyArray<readonly [string, string]> => screen.getAllByLabelText<HTMLInputElement>('Name')
    .map((name, row) => [name.value, screen.getAllByLabelText<HTMLInputElement>('Value')[row]!.value]);

  it('keeps a stored value while a name that starts as its own does is typed', () => {
    show({ site: 'north' });
    add();
    type('Value', 1, 'b');
    for (const name of ['s', 'si', 'sit', 'site']) type('Name', 1, name);
    expect([saved, shown()]).toEqual([{ site: 'north' }, [['site', 'north'], ['site', 'b']]]);
    expect(screen.getByText('Another row has this name, so this one is not saved')).toBeDefined();
    type('Name', 1, 'site2');
    expect(saved).toEqual({ site: 'north', site2: 'b' });
    expect(screen.queryByText(/is not saved/)).toBeNull();
  });

  it('keeps a value that is typed before its name, and says that it is not saved yet', () => {
    show({});
    add();
    expect(screen.queryByText(/is not saved/)).toBeNull();
    type('Value', 0, 'x');
    expect([saved, shown()]).toEqual([{}, [['', 'x']]]);
    expect(screen.getByText('Without a name, this one is not saved')).toBeDefined();
    type('Name', 0, 'a');
    expect(saved).toEqual({ a: 'x' });
  });

  it('removes a row, and leaves the others in their order', () => {
    show({ b: '1', a: '2', c: '3' });
    fireEvent.click(screen.getAllByRole('button', { name: 'remove parameter' })[1]!);
    expect([Object.entries(saved), shown()]).toEqual([[['b', '1'], ['c', '3']], [['b', '1'], ['c', '3']]]);
  });

  it('shows what is loaded in place of what it had', () => {
    show({ a: '1' });
    add();
    act(() => { load({ z: '9' }); });
    expect(shown()).toEqual([['z', '9']]);
  });

  it('is one group with its label, for a reader that does not see where it stands', () => {
    show({ a: '1' });
    expect(within(screen.getByRole('group', { name: 'Query parameters' })).getByLabelText('Name')).toHaveProperty('value', 'a');
  });
});
