import { describe, it, expect } from 'vitest';
import { transformerStepInputSchema, transformerInputSchema, delimitedOptionsSchema, hl7OptionsSchema } from '../transformer.schema.js';

describe('hl7OptionsSchema', () => {
  it('reads hex escapes as bytes when nothing is set', () => {
    expect(hl7OptionsSchema.parse({})).toEqual({ hexCodePoints: false });
  });

  it('keeps the code-point setting', () => {
    expect(hl7OptionsSchema.parse({ hexCodePoints: true })).toEqual({ hexCodePoints: true });
  });

  it('refuses a setting that is not a boolean, and a key it does not know', () => {
    expect(hl7OptionsSchema.safeParse({ hexCodePoints: 'yes' }).success).toBe(false);
    expect(hl7OptionsSchema.safeParse({ hexCodepoints: true }).success).toBe(false);
  });
});

describe('delimitedOptionsSchema', () => {
  it('fills every setting from {} with comma-separated, double-quoted lines', () => {
    expect(delimitedOptionsSchema.parse({})).toEqual({
      columnDelimiter: ',', recordDelimiter: '\n', quote: '"', escapeWithDoubleQuote: true,
      quoteEscape: '\\', columnNames: [], ignoreCR: true,
    });
  });

  it('refuses the same column and record delimiter, an empty delimiter and an empty column name', () => {
    expect(delimitedOptionsSchema.safeParse({ columnDelimiter: '\n' }).success).toBe(false);
    expect(delimitedOptionsSchema.safeParse({ columnDelimiter: '' }).success).toBe(false);
    expect(delimitedOptionsSchema.safeParse({ columnNames: ['mrn', ''] }).success).toBe(false);
  });

  it('refuses an empty quote or quote escape, a quote that is a delimiter, and a repeated column name', () => {
    expect(delimitedOptionsSchema.safeParse({ quote: '' }).success).toBe(false);
    expect(delimitedOptionsSchema.safeParse({ quoteEscape: '' }).success).toBe(false);
    expect(delimitedOptionsSchema.safeParse({ quote: ',' }).success).toBe(false);
    const repeated = delimitedOptionsSchema.safeParse({ columnNames: ['a', 'b', 'a'] });
    expect(repeated.success).toBe(false);
    expect(repeated.error?.issues[0]?.message).toBe('Column names must be unique');
  });

  // Reading such a row would keep only the later of the two (#372).
  it.each([
    [['column2'], '2'], [['a', 'column3'], '3'], [['column1', 'column9'], '9'], [['column3', 'b'], '3'], [['column10', 'b'], '10'], [['column9007199254740993'], '9007199254740993'],
  ])('refuses a name that a later column without a name has: %j', (columnNames, n) => {
    const { error } = delimitedOptionsSchema.safeParse({ columnNames });
    expect(error?.issues.map((i) => i.message)).toEqual([`"column${n}" is what column ${n} is called without a name, so it cannot name an earlier column`]);
  });

  it.each([[['column1']], [['a', 'column1']], [['column2', 'b']], [['column02']], [['column']], [['mycolumn9']], [['column9x']], [['Column9']], [['2', '1', '__proto__']]])('accepts %j, where no two columns have one name', (columnNames) => {
    expect(delimitedOptionsSchema.safeParse({ columnNames }).success).toBe(true);
  });
});

describe('transformerStepInputSchema', () => {
  it('accepts valid JavaScript step', () => {
    const result = transformerStepInputSchema.safeParse({
      type: 'JAVASCRIPT',
      script: 'msg.setField("PID.5", "DOE^JOHN");',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.type).toBe('JAVASCRIPT');
    expect(result.data.script).toBe('msg.setField("PID.5", "DOE^JOHN");');
    expect(result.data.enabled).toBe(true);
  });

  it('accepts valid Mapper step', () => {
    const step = {
      type: 'MAPPER', sourceField: 'PID.3.1', targetField: 'patientId', targetMap: 'CONNECTOR', defaultValue: 'none',
      replacements: [{ pattern: '-', replacement: '' }],
    };
    expect(transformerStepInputSchema.parse(step)).toMatchObject(step);
  });

  it.each([
    ['a map there is none of', { targetMap: 'OTHER' }],
    ['a replacement without its text', { replacements: [{ pattern: '-' }] }],
    ['a pattern that does not compile', { replacements: [{ pattern: '[', replacement: '' }] }],
  ])('rejects a Mapper step with %s', (_what, fields) => {
    expect(transformerStepInputSchema.safeParse({ type: 'MAPPER', sourceField: 'PID.3.1', targetField: 'x', ...fields }).success).toBe(false);
  });

  it('accepts valid Message Builder step', () => {
    const result = transformerStepInputSchema.safeParse({
      type: 'MESSAGE_BUILDER', sourceField: 'PID.3.1', targetField: 'patient.id', defaultValue: 'none',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ type: 'MESSAGE_BUILDER', sourceField: 'PID.3.1', targetField: 'patient.id', defaultValue: 'none', script: null });
  });

  it('applies defaults for optional fields', () => {
    const result = transformerStepInputSchema.safeParse({ type: 'JAVASCRIPT' });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.enabled).toBe(true);
    expect(result.data.script).toBeNull();
    expect(result.data.sourceField).toBeNull();
    expect(result.data.targetField).toBeNull();
    expect(result.data.defaultValue).toBeNull();
    expect(result.data.targetMap).toBeNull();
    expect(result.data.replacements).toBeNull();
  });

  it('rejects invalid type', () => {
    const result = transformerStepInputSchema.safeParse({ type: 'INVALID' });
    expect(result.success).toBe(false);
  });

  it('rejects missing type', () => {
    const result = transformerStepInputSchema.safeParse({ script: 'return true;' });
    expect(result.success).toBe(false);
  });

  it('rejects name exceeding 255 characters', () => {
    const result = transformerStepInputSchema.safeParse({
      type: 'JAVASCRIPT',
      name: 'A'.repeat(256),
    });
    expect(result.success).toBe(false);
  });
});

describe('transformerInputSchema', () => {
  it('accepts valid transformer with steps', () => {
    const result = transformerInputSchema.safeParse({
      connectorId: null,
      inboundDataType: 'HL7V2',
      outboundDataType: 'JSON',
      steps: [
        { type: 'JAVASCRIPT', script: 'tmp["out"] = "test";' },
        { type: 'MAPPER', sourceField: 'PID.3', targetField: 'id', targetMap: 'CONNECTOR', replacements: [{ pattern: '-', replacement: '' }] },
      ],
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.inboundDataType).toBe('HL7V2');
    expect(result.data.outboundDataType).toBe('JSON');
    expect(result.data.steps).toHaveLength(2);
  });

  it('applies data type defaults', () => {
    const result = transformerInputSchema.safeParse({});

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.inboundDataType).toBe('HL7V2');
    expect(result.data.outboundDataType).toBe('HL7V2');
    expect(result.data.inboundProperties).toEqual({});
    expect(result.data.outboundProperties).toEqual({});
    expect(result.data.inboundTemplate).toBeNull();
    expect(result.data.outboundTemplate).toBeNull();
    expect(result.data.steps).toEqual([]);
    expect(result.data.connectorId).toBeNull();
  });

  it('accepts destination connector UUID', () => {
    const result = transformerInputSchema.safeParse({
      connectorId: '550e8400-e29b-41d4-a716-446655440000',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.connectorId).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it('accepts the id a request gives a destination that is not saved yet', () => {
    expect(transformerInputSchema.parse({ connectorId: 'new-1' }).connectorId).toBe('new-1');
  });

  it('rejects an empty connectorId', () => {
    expect(transformerInputSchema.safeParse({ connectorId: '' }).success).toBe(false);
  });

  it('accepts custom properties', () => {
    const result = transformerInputSchema.safeParse({
      inboundProperties: { segmentDelimiter: '\r' },
      outboundProperties: { prettyPrint: true },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.inboundProperties).toEqual({ segmentDelimiter: '\r' });
    expect(result.data.outboundProperties).toEqual({ prettyPrint: true });
  });

  it('accepts templates', () => {
    const result = transformerInputSchema.safeParse({
      inboundTemplate: 'MSH|^~\\&|...',
      outboundTemplate: '{"patient": {}}',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.inboundTemplate).toBe('MSH|^~\\&|...');
    expect(result.data.outboundTemplate).toBe('{"patient": {}}');
  });
});
