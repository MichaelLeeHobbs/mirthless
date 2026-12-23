import { describe, it, expect } from 'vitest';
import type { ChannelDetail } from '../../services/channel.service.js';
import { builtDataType } from '@galvanigraph/core-models';
import { outboundTemplatesOf, routedDataType } from '../outbound-template.js';

const DEST = '00000000-0000-4000-8000-0000000000d1';

type Template = Partial<ChannelDetail['transformers'][number]>;

function channel(...transformers: Template[]): ChannelDetail {
  return {
    name: 'Orders', inboundDataType: 'HL7V2', destinations: [{ id: DEST, name: 'To EHR', enabled: true }],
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

  it.each([
    ['text', 'plain text', "char 'p' is not expected. (line 1)"],
    ['an element that is closed out of order', '<order><id>7</order><dose>5</id></dose>', "Expected closing tag 'id'"],
    ['an element that is not closed', '<order><id></order>', "Expected closing tag 'id'"],
    ['two roots', '<a/><b/>', 'it has something beside its one root element'],
    ['two roots of one name', '<a/><a/>', 'it has something beside its one root element'],
    ['text after the root', '<a/>tail', 'it has something beside its one root element'],
  ])('refuses %s for XML, which the parser would read as another message', (_what, outboundTemplate, why) => {
    for (const outboundDataType of ['XML', 'HL7V3']) {
      expect(() => outboundTemplatesOf(channel({ outboundDataType, outboundTemplate }))).toThrow(`it is not valid ${outboundDataType}: ${why}`);
    }
  });

  it('takes XML with a declaration, comments, namespaces and entities', () => {
    const outboundTemplate = '<?xml version="1.0"?>\r\n<!-- made here --><a xmlns:x="urn:b"><x:b c="1">1 &lt; 2 &amp; 3</x:b><![CDATA[<d>]]></a>\n';
    expect(outboundTemplatesOf(channel({ outboundDataType: 'XML', outboundTemplate })).get(null)?.content).toBe(outboundTemplate);
  });

  it('leaves out that of a disabled destination, which cannot stop the deploy', () => {
    const detail = channel({ connectorId: DEST, outboundTemplate: '{"a":' });
    const off = { ...detail, destinations: detail.destinations.map((d) => ({ ...d, enabled: false })) };
    expect(outboundTemplatesOf(off).size).toBe(0);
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
