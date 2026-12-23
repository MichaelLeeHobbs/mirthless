import { describe, expect, it } from 'vitest';
import { columnNameProblems, mappingHint } from '../metadata-columns.js';

const named = (...names: readonly string[]): ReadonlyArray<{ name: string; mappingExpression: null }> => names.map((name) => ({ name, mappingExpression: null }));

describe('columnNameProblems', () => {
  it('finds nothing wrong with names that differ, in case too', () => {
    expect(columnNameProblems(named('MRN', 'mrn'))).toEqual([null, null]);
  });

  it('names each column without a name, and the second of two with one name', () => {
    expect(columnNameProblems(named('MRN', ' ', 'MRN'))).toEqual([null, 'Give the column a name.', 'Another column has this name.']);
  });
});

describe('mappingHint', () => {
  it.each([[null], [''], ['  ']])('says that a column with the variable %j stays empty', (mapping) => {
    expect(mappingHint(mapping)).toBe('Without a variable the column stays empty.');
  });

  it('asks for the name alone where a template was typed', () => {
    expect(mappingHint('${mrn}')).toBe('Write the name alone: mrn');
  });

  it('has nothing to say of a name', () => {
    expect(mappingHint('mrn')).toBeNull();
  });
});
