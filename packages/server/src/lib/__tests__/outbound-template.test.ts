import { describe, it, expect } from 'vitest';
import type { ChannelDetail } from '../../services/channel.service.js';
import { builtDataType } from '@galvanigraph/core-models';
import { outboundTemplatesOf, routedDataType } from '../outbound-template.js';

const DEST = '00000000-0000-4000-8000-0000000000d1';

type Template = Partial<ChannelDetail['transformers'][number]>;

function channel(...transformers: Template[]): ChannelDetail {
  return {
    name: 'Orders', inboundDataType: 'HL7V2', destinations: [{ id: DEST, name: 'To EHR' }],
    transformers: transformers.map((t) => ({ connectorId: null, outboundDataType: 'JSON', outboundProperties: {}, outboundTemplate: null, ...t })),
  } as unknown as ChannelDetail;
}

describe('outboundTemplatesOf', () => {
  it('has the template of each connector with its data type and the settings of that type', () => {
    const templates = outboundTemplatesOf(channel(
      { outboundTemplate: '{"id":""}' },
      { connectorId: DEST, outboundDataType: 'DELIMITED', outboundProperties: { delimited: { columnDelimiter: '|' } }, outboundTemplate: 'a|b' },
    ));
    expect(templates.get(null)).toEqual({ content: '{"id":""}', dataType: 'JSON', options: {} });
    expect(templates.get(DEST)).toMatchObject({ content: 'a|b', dataType: 'DELIMITED', options: { delimited: { columnDelimiter: '|' } } });
  });

  it.each([null, '', ' \r\n '])('has none for a transformer whose template is %j', (outboundTemplate) => {
    expect(outboundTemplatesOf(channel({ outboundTemplate })).size).toBe(0);
    expect(builtDataType({ outboundTemplate, outboundDataType: 'JSON' })).toBeNull();
  });

  it('refuses a template that is not of its data type, and says whose it is without quoting it', () => {
    expect(() => outboundTemplatesOf(channel({ connectorId: DEST, outboundTemplate: '{"name": DOE}' })))
      .toThrow(/^Channel Orders: the outbound template of destination "To EHR" cannot be used: it is not valid JSON: (?!.*DOE)/);
    expect(() => outboundTemplatesOf(channel({ outboundDataType: 'HL7V2', outboundTemplate: 'PID|1' })))
      .toThrow(/^Channel Orders: the outbound template of the source cannot be used: it is not valid HL7V2: /);
  });

  it('refuses settings of its data type that do not validate', () => {
    expect(() => outboundTemplatesOf(channel({ outboundDataType: 'DELIMITED', outboundProperties: { delimited: { columnDelimiter: '\n' } }, outboundTemplate: 'a' })))
      .toThrow(/the outbound template of the source cannot be used: Delimited settings are invalid/);
  });
});

describe('routedDataType', () => {
  it('is that of the source template, or that of the channel without one', () => {
    expect(routedDataType(channel({ outboundTemplate: '{}' }))).toBe('JSON');
    expect(routedDataType(channel({}, { connectorId: DEST, outboundTemplate: '{}' }))).toBe('HL7V2');
    expect(routedDataType(channel())).toBe('HL7V2');
  });
});
