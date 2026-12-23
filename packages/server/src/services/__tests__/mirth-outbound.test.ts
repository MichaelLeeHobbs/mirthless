// What Mirth 4.5 sends is read from its source: DonkeyEngineController.createFilterTransformerExecutor and
// JavaScriptScopeUtil.getTransformedDataFromScope. A template that is not blank is sent as the steps leave it, without a step as well (D-521).

import { describe, expect, it, vi } from 'vitest';
import type { ChannelExportEntry } from '@galvanigraph/core-models';
import { DEFAULT_EXECUTION_OPTIONS, VmSandboxExecutor, compileScript, createSandboxContext, parseForSandbox } from '@galvanigraph/engine';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import { convertChannel, channelOf } from '../../../test/mirth-channel.js';
import type { MirthConvertResult } from '../mirth-import.service.js';

const ADT = 'MSH|^~\\&|||||||ADT^A08||P|2.5\rPID|1||||';
const ACK = 'MSH|^~\\&|LAB|||||20261223||ACK|9|P|2.5\rMSA|AA|7';

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xd;');

interface Spec {
  readonly types?: readonly [string, string];
  readonly template?: string;
  readonly plain?: boolean;
  readonly steps?: string;
  readonly outboundProperties?: string;
}

function transformer({ types: [inbound, outbound] = ['HL7V2', 'HL7V2'], template = '', plain = false, steps = '', outboundProperties = '' }: Spec): string {
  const text = plain ? `<outboundTemplate>${esc(template)}</outboundTemplate>` : `<outboundTemplate encoding="base64">${Buffer.from(template).toString('base64')}</outboundTemplate>`;
  return `<elements>${steps}</elements><inboundTemplate encoding="base64"></inboundTemplate>${text}<inboundDataType>${inbound}</inboundDataType><outboundDataType>${outbound}</outboundDataType><inboundProperties/><outboundProperties>${outboundProperties}</outboundProperties>`;
}

const reading = (settings: string): string => `<serializationProperties>${settings}</serializationProperties>`;
const writing = (settings: string): string => `<deserializationProperties>${settings}</deserializationProperties>`;
const jsStep = (script: string): string => `<com.mirth.connect.plugins.javascriptstep.JavaScriptStep version="4.5.0"><name>s</name><sequenceNumber>0</sequenceNumber><enabled>true</enabled><script>${esc(script)}</script></com.mirth.connect.plugins.javascriptstep.JavaScriptStep>`;
const mapper = (mapping: string): string => `<com.mirth.connect.plugins.mapper.MapperStep version="4.5.0"><name>m</name><sequenceNumber>0</sequenceNumber><enabled>true</enabled><variable>x</variable><mapping>${esc(mapping)}</mapping><defaultValue></defaultValue><replacements/><scope>CHANNEL</scope></com.mirth.connect.plugins.mapper.MapperStep>`;

interface Channel {
  readonly source?: Spec;
  readonly destination?: Spec;
  readonly response?: Spec;
  readonly content?: string;
  readonly enabled?: boolean;
}

function convert({ source = {}, destination, response, content = '${message.encodedData}', enabled = true }: Channel): MirthConvertResult {
  const outbound = source.types?.[1] ?? 'HL7V2';
  return convertChannel(
    { transport: 'Channel Reader', className: 'vm.VmReceiverProperties', properties: '', transformer: transformer(source) },
    {
      transport: 'Channel Writer', className: 'vm.VmDispatcherProperties',
      properties: `<channelId>5c000801-0000-4000-8000-000000000009</channelId><channelTemplate>${content}</channelTemplate>`,
      transformer: transformer(destination ?? { types: [outbound, outbound] }), enabled,
      ...(response ? { responseTransformer: transformer(response) } : {}),
    },
  );
}

const transformerFor = (result: MirthConvertResult, metaDataId: number | null): ChannelExportEntry['transformers'][number] | undefined =>
  channelOf(result).transformers.find((t) => (t.metaDataId ?? null) === metaDataId);
const reasons = (result: MirthConvertResult): readonly string[] => Object.values(result.holds).flat();

describe('an outbound template of a Mirth transformer', () => {
  it.each([
    ['as its export writes it, in base64', { template: ADT }],
    ['as an older Mirth writes it, as plain text', { template: ADT, plain: true }],
  ])('is imported with its transformer, without a step as well, %s', (_how, spec) => {
    const result = convert({ source: spec, destination: spec });
    expect(reasons(result)).toEqual([]);
    expect(transformerFor(result, null)).toMatchObject({ outboundTemplate: ADT, outboundDataType: 'HL7V2', steps: [] });
    expect(transformerFor(result, 1)).toMatchObject({ outboundTemplate: ADT, outboundDataType: 'HL7V2', steps: [] });
  });

  it('is none when it is blank', () => {
    expect(transformerFor(convert({ source: { template: ' \n' } }), null)).toBeUndefined();
  });

  it('comes with the separators of a Delimited one', () => {
    const outboundProperties = `${reading('<columnDelimiter>|</columnDelimiter><columnNames>id,name</columnNames>')}${writing('<columnDelimiter>|</columnDelimiter>')}`;
    const result = convert({ destination: { types: ['HL7V2', 'DELIMITED'], template: '1|DOE', outboundProperties } });
    expect(transformerFor(result, 1)?.outboundProperties['delimited']).toMatchObject({ columnDelimiter: '|', columnNames: ['id', 'name'] });
  });

  it.each([
    ['of a DICOM or NCPDP message', { types: ['HL7V2', 'DICOM'], template: 'x' }, 'of type DICOM, which GalvaniGraph cannot build'],
    ['that is not of its type', { types: ['HL7V2', 'JSON'], template: '{"a":' }, 'that GalvaniGraph cannot use: it is not valid JSON: '],
    ['whose namespaces Mirth takes out', {
      types: ['HL7V2', 'XML'], template: '<a xmlns="urn:b"/>', outboundProperties: reading('<stripNamespaces>true</stripNamespaces>'),
    }, 'whose namespace definitions Mirth takes out'],
    ['whose namespaces Mirth takes out of HL7 v3', {
      types: ['HL7V2', 'HL7V3'], template: '<ClinicalDocument xmlns="urn:hl7-org:v3"/>', outboundProperties: reading('<stripNamespaces>true</stripNamespaces>'),
    }, 'whose namespace definitions Mirth takes out'],
    ['that is no XML, though the parser reads it', { types: ['HL7V2', 'XML'], template: '<a><b></a>' }, "that GalvaniGraph cannot use: it is not valid XML: Expected closing tag 'b'"],
    // DelimitedSerializer.fromXML writes with the deserialization properties.
    ['that is written with other separators than it is read', {
      types: ['HL7V2', 'DELIMITED'], template: '1,DOE', outboundProperties: `${reading('<columnDelimiter>,</columnDelimiter>')}${writing('<columnDelimiter>|</columnDelimiter><recordDelimiter>\\r</recordDelimiter>')}`,
    }, 'that Mirth reads with other delimiters or quotes than it writes'],
    ['of columns with a fixed width', {
      types: ['HL7V2', 'DELIMITED'], template: '1  DOE', outboundProperties: reading('<columnWidths>3,3</columnWidths>'),
    }, 'with columns of a fixed width'],
  ] as const)('holds the channel for one %s', (_what, spec, why) => {
    expect(reasons(convert({ source: spec }))).toEqual([expect.stringContaining(`its source transformer makes its message from an outbound template ${why}`)]);
    expect(reasons(convert({ destination: spec }))).toEqual([expect.stringContaining(`the transformer of "Out" makes its message from an outbound template ${why}`)]);
    expect(reasons(convert({ destination: spec, enabled: false }))).toEqual([]);
  });

  it('comes with a warning for a step that returns a value, which Mirth ignores and is sent here', () => {
    const warned = (script: string, template = ADT): readonly string[] =>
      convert({ source: { template, steps: jsStep(script) } }).warnings.filter((warning) => warning.includes('returns a value'));
    expect(warned("tmp.set('PID.3', '1'); return msg;")).toEqual([expect.stringContaining('the step "s" returns a value')]);
    expect(warned("if (msg.get('PID.3')) { return } return;")).toEqual([]);
    expect(warned('return msg;', '')).toEqual([]);
  });

  it('is what a Mapper step reads as tmp, and no template is no message to read', () => {
    const steps = mapper("tmp['MSH']['MSH.9']['MSH.9.2'].toString()");
    const [step] = transformerFor(convert({ source: { template: ADT, steps } }), null)!.steps;
    expect(step).toMatchObject({ type: 'JAVASCRIPT', script: expect.stringContaining("tmp.find('MSH.9.2')") });
    expect(reasons(convert({ source: { steps } }))).toEqual([expect.stringContaining('reads tmp, which is empty in Mirth without an outbound template')]);
  });

  it('of the source is what a Mapper step of a destination reads as msg', () => {
    const result = convert({
      source: { types: ['HL7V2', 'JSON'], template: '{"id":""}' },
      destination: { types: ['JSON', 'JSON'], steps: mapper("msg['id']") },
    });
    expect(reasons(result)).toEqual([]);
    expect(transformerFor(result, 1)!.steps[0]).toMatchObject({ type: 'MAPPER', sourceField: 'id' });
  });
});

describe('a message that Mirth converts by itself, because a transformer without a template has two data types,', () => {
  const converts = (type: string): string => `"Out" sends a message that Mirth converts to ${type} by itself, and GalvaniGraph would send it unconverted unless a step makes the ${type}`;

  it('holds the channel when a destination sends it', () => {
    expect(reasons(convert({ destination: { types: ['HL7V2', 'XML'] } }))).toEqual([converts('XML')]);
    expect(reasons(convert({ source: { types: ['HL7V2', 'JSON'] } }))).toEqual([converts('JSON')]);
  });

  it('holds the channel when a destination sends its raw data, which the source has converted', () => {
    const content = '${message.rawData}';
    expect(reasons(convert({ source: { types: ['HL7V2', 'XML'] }, destination: { types: ['XML', 'XML'] }, content }))).toEqual([converts('XML')]);
    expect(reasons(convert({ source: { types: ['HL7V2', 'JSON'], template: '{}' }, content }))).toEqual([]);
  });

  it('does not when nothing sends it', () => {
    expect(reasons(convert({ destination: { types: ['HL7V2', 'XML'] }, content: '${made}' }))).toEqual([]);
    expect(reasons(convert({ destination: { types: ['HL7V2', 'XML'] }, enabled: false }))).toEqual([]);
    expect(reasons(convert({ source: { types: ['HL7V2', 'XML'] }, destination: { types: ['XML', 'HL7V2'], template: ADT } }))).toEqual([]);
  });
});

describe('an outbound template of a response transformer', () => {
  const scriptOf = (result: MirthConvertResult): string => channelOf(result).destinations[0]!.responseTransformer ?? '';

  async function answerOf(script: string): Promise<unknown> {
    const compiled = await compileScript(script, { sourcefile: 'response.ts' });
    if (!compiled.ok) throw compiled.error;
    const msg = parseForSandbox(ACK, 'HL7V2');
    const result = await new VmSandboxExecutor().execute(compiled.value, createSandboxContext(msg, ACK, msg), DEFAULT_EXECUTION_OPTIONS);
    if (!result.ok) throw result.error;
    return String(result.value.returnValue);
  }

  it('is filled by the one script it becomes', async () => {
    const steps = jsStep("tmp.set('PID.3', msg.get('MSA.2'));");
    const result = convert({ response: { template: ADT, steps } });
    expect(reasons(result)).toEqual([]);
    expect(await answerOf(scriptOf(result))).toBe('MSH|^~\\&|||||||ADT^A08||P|2.5\rPID|1||7||');
  });

  it('is the answer without a step as well, and when a step ends them early', async () => {
    expect(await answerOf(scriptOf(convert({ response: { template: ADT } })))).toBe(ADT);
    const steps = jsStep("tmp = 'done'; if (msg.get('MSA.1') === 'AA') return; tmp = 'not reached';");
    expect(await answerOf(scriptOf(convert({ response: { types: ['HL7V2', 'RAW'], template: 'x', steps } })))).toBe('done');
  });

  it.each([
    [['HL7V2', 'XML'], '<a/>', 'of type XML, which a response transformer cannot build in a channel of type HL7V2'],
    [['HL7V2', 'JSON'], '{', 'that GalvaniGraph cannot use: it is not valid JSON: '],
  ] as const)('holds the channel for one of %j that it cannot build', (types, template, why) => {
    expect(reasons(convert({ response: { types, template } }))).toEqual([expect.stringContaining(`the response transformer of "Out" makes its answer from an outbound template ${why}`)]);
  });
});
