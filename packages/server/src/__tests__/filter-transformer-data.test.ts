// ===========================================
// filterTransformerDataOf: a deploy's filters and transformers come from the
// channel it deploys, not the database (#225)
// ===========================================

import { describe, it, expect } from 'vitest';
import { filterTransformerDataOf } from '../lib/channel-program.js';
import type { ChannelDetail, ChannelFilterRuleDetail, ChannelTransformerStepDetail } from '../services/channel.service.js';

const DEST = '00000000-0000-4000-8000-0000000000d1';

function rule(sequenceNumber: number, script: string, extra: Partial<ChannelFilterRuleDetail> = {}): ChannelFilterRuleDetail {
  return {
    id: `r${String(sequenceNumber)}`, key: 'k', sequenceNumber, enabled: true, name: null, operator: 'AND', type: 'JAVASCRIPT',
    script, language: 'JAVASCRIPT', field: null, condition: null, values: null, ...extra,
  };
}

const NO_FIELDS = { sourceField: null, targetField: null, targetMap: null, defaultValue: null, replacements: null } as const;

function step(sequenceNumber: number, script: string, enabled = true): ChannelTransformerStepDetail {
  return {
    id: `s${String(sequenceNumber)}`, key: 'k', sequenceNumber, enabled, name: null, type: 'JAVASCRIPT', script,
    language: 'JAVASCRIPT', ...NO_FIELDS,
  };
}

function transformer(connectorId: string | null, steps: ChannelTransformerStepDetail[]): ChannelDetail['transformers'][number] {
  return {
    id: `t-${connectorId ?? 'src'}`, connectorId, inboundDataType: 'RAW', outboundDataType: 'RAW',
    inboundProperties: {}, outboundProperties: {}, inboundTemplate: null, outboundTemplate: null, steps,
  };
}

function channelWith(parts: Pick<ChannelDetail, 'filters' | 'transformers'>): ChannelDetail {
  return { ...parts, destinations: [] } as unknown as ChannelDetail;
}

describe('filterTransformerDataOf', () => {
  it('puts connector-less filters and transformers on the source, in sequence order', () => {
    const data = filterTransformerDataOf(channelWith({
      filters: [{ id: 'f1', connectorId: null, rules: [rule(2, 'second'), rule(1, 'first', { operator: 'OR' })] }],
      transformers: [transformer(null, [step(5, 'b'), step(3, 'a', false)])],
    }));

    expect(data.sourceFilterRules.map((r) => [r.script, r.operator])).toEqual([['first', 'OR'], ['second', 'AND']]);
    expect(data.sourceTransformerSteps).toEqual([
      { enabled: false, type: 'JAVASCRIPT', script: 'a', ...NO_FIELDS },
      { enabled: true, type: 'JAVASCRIPT', script: 'b', ...NO_FIELDS },
    ]);
    expect(data.destinationFilterRules.size).toBe(0);
    expect(data.destinationTransformerSteps.size).toBe(0);
  });

  it('keys a destination\'s filter and transformer by the destination id, with every rule field the compiler reads', () => {
    const builder = rule(1, '', { type: 'RULE_BUILDER', field: 'PID.3', condition: 'EQUALS', values: ['123'] });
    const data = filterTransformerDataOf(channelWith({
      filters: [{ id: 'f2', connectorId: DEST, rules: [builder] }],
      transformers: [transformer(DEST, [step(1, 'd')])],
    }));

    expect(data.destinationFilterRules.get(DEST)).toEqual([
      { enabled: true, operator: 'AND', type: 'RULE_BUILDER', script: '', field: 'PID.3', condition: 'EQUALS', values: ['123'] },
    ]);
    expect(data.destinationTransformerSteps.get(DEST)).toEqual([{ enabled: true, type: 'JAVASCRIPT', script: 'd', ...NO_FIELDS }]);
    expect(data.sourceFilterRules).toEqual([]);
  });

  it('keeps every field of a Mapper step', () => {
    const fields = { sourceField: 'PID.3.1', targetField: 'mrn', targetMap: 'GLOBAL', defaultValue: 'none', replacements: [{ pattern: '-', replacement: '' }] };
    const data = filterTransformerDataOf(channelWith({
      filters: [], transformers: [transformer(null, [{ ...step(1, ''), type: 'MAPPER', script: null, ...fields }])],
    }));

    expect(data.sourceTransformerSteps).toEqual([{ enabled: true, type: 'MAPPER', script: null, ...fields }]);
  });

  it('has the outbound template of each transformer, and none for a blank one', () => {
    const [source, blank] = [transformer(null, []), transformer(DEST, [])];
    const data = filterTransformerDataOf({
      ...channelWith({ filters: [], transformers: [{ ...source, outboundTemplate: 'to fill' }, { ...blank, outboundTemplate: ' ' }] }),
      destinations: [{ id: DEST, enabled: true }],
    } as unknown as ChannelDetail);

    expect([...data.outboundTemplates]).toEqual([[null, expect.objectContaining({ content: 'to fill', dataType: 'RAW' })]]);
  });

  it('returns nothing for a channel with no filters or transformers', () => {
    const data = filterTransformerDataOf(channelWith({ filters: [], transformers: [] }));

    expect(data.sourceFilterRules).toEqual([]);
    expect(data.sourceTransformerSteps).toEqual([]);
  });
});
