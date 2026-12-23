import { describe, expect, it } from 'vitest';
import { cutExport } from '../export-cut.js';

describe('cutExport', () => {
  it('says how many of the matches the file holds', () => {
    const headers = new Headers({ 'X-Export-Truncated': 'true', 'X-Export-Count': '10000', 'X-Export-Matched': '23456' });
    expect(cutExport(headers, 'messages', 'Narrow the filters.')).toBe('The exported file is incomplete: it holds the newest 10,000 of the 23,456 messages that matched. Narrow the filters.');
  });

  it('says nothing of a file that holds them all', () => {
    expect(cutExport(new Headers({ 'X-Export-Truncated': 'false', 'X-Export-Count': '3', 'X-Export-Matched': '3' }), 'messages', 'Narrow the filters.')).toBeNull();
  });
});
