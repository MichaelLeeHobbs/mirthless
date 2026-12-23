import { describe, it, expect } from 'vitest';
import { scriptTestRunSchema } from '../script-test-run.schema.js';

describe('scriptTestRunSchema', () => {
  it('accepts a filter test with a channel and defaults destinationSet to false', () => {
    const parsed = scriptTestRunSchema.parse({
      script: 'return true;', kind: 'filter', sample: 'MSH|^~\\&|', dataType: 'HL7V2',
      templateContext: 'SOURCE_FILTER_TRANSFORMER', channelId: '3f2b8c1e-4d5a-4b6c-9e7f-1a2b3c4d5e6f',
    });
    expect(parsed.destinationSet).toBe(false);
  });

  it("carries the channel's data type settings as the editor has them, and refuses them when they are not an object (#474)", () => {
    const base = { script: 'x', kind: 'script', sample: '', dataType: 'DELIMITED' } as const;
    const dataTypeProperties = { delimited: { columnDelimiter: '|' } };
    expect(scriptTestRunSchema.parse({ ...base, dataTypeProperties }).dataTypeProperties).toEqual(dataTypeProperties);
    expect(scriptTestRunSchema.safeParse({ ...base, dataTypeProperties: 'delimited' }).success).toBe(false);
  });

  it('takes the destinations as the editor has them, one that is not saved without a number', () => {
    const base = { script: 'x', kind: 'filter', sample: '' } as const;
    const destinations = [{ name: 'Lab', metaDataId: 1, enabled: true }, { name: 'New', metaDataId: null, enabled: false }];
    expect(scriptTestRunSchema.parse({ ...base, destinations }).destinations).toEqual(destinations);
    expect(scriptTestRunSchema.safeParse({ ...base, destinations: [{ name: 'Lab', metaDataId: '1', enabled: true }] }).success).toBe(false);
  });

  it('allows a script with no message: no data type', () => {
    expect(scriptTestRunSchema.safeParse({ script: 'x', kind: 'script', sample: '' }).success).toBe(true);
  });

  it('refuses an unknown kind, data type or template context', () => {
    expect(scriptTestRunSchema.safeParse({ script: 'x', kind: 'mapper', sample: '' }).success).toBe(false);
    expect(scriptTestRunSchema.safeParse({ script: 'x', kind: 'script', sample: '', dataType: 'CSV' }).success).toBe(false);
    expect(scriptTestRunSchema.safeParse({ script: 'x', kind: 'script', sample: '', templateContext: 'NOPE' }).success).toBe(false);
  });

  it('refuses a script, sample or template that would not fit, together, in the 1 MB request body', () => {
    expect(scriptTestRunSchema.safeParse({ script: 'x', kind: 'script', sample: 'x'.repeat(512 * 1024 + 1) }).success).toBe(false);
    expect(scriptTestRunSchema.safeParse({ script: 'x'.repeat(256 * 1024 + 1), kind: 'script', sample: '' }).success).toBe(false);
    const template = (length: number): object => ({ content: 'x'.repeat(length), dataType: 'RAW' });
    expect(scriptTestRunSchema.safeParse({ script: 'x', kind: 'script', sample: '', outboundTemplate: template(128 * 1024 + 1) }).success).toBe(false);
    const largest = JSON.stringify({ script: 'x'.repeat(256 * 1024), kind: 'script', sample: 'x'.repeat(512 * 1024), outboundTemplate: template(128 * 1024) });
    expect(largest.length).toBeLessThan(1024 * 1024);
  });
});
