import { describe, it, expect } from 'vitest';
import { charsetFlag } from '../charset-flag.js';

describe('charsetFlag', () => {
  it('takes only the flag', () => {
    const read = { text: 'P\ufffd', charsetError: 'not valid UTF-8' };
    expect(charsetFlag(read)).toEqual({ charsetError: 'not valid UTF-8' });
  });

  it.each([[{}], [{ charsetError: undefined }]])('leaves no key behind for %j', (read) => {
    expect(Object.keys(charsetFlag(read))).toEqual([]);
  });
});
