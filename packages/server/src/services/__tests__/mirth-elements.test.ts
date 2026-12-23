import { describe, expect, it } from 'vitest';
import { isOpenMirthDraft } from '@galvanigraph/core-models';
import { ruleType, stepType } from '../mirth-elements.js';
import { transformerSteps } from '../mirth-steps.js';

const OLD_FORM = { className: null, node: { name: 'Old', enabled: 'true', type: 'XSLT Step', script: "channelMap.put('a', 1);" } };

describe('the type of a step or rule that GalvaniGraph does not have', () => {
  it.each(['XSLT Step', 'External Script', 'Something'])('is a script when it has one: %s', (type) => {
    const element = { className: null, node: { ...OLD_FORM.node, type } };
    expect(stepType(element)).toBe('JAVASCRIPT');
    expect(ruleType(element)).toBe('JAVASCRIPT');
  });

  it('is a script for one of a plugin too', () => {
    expect(stepType({ className: 'AcmeStep', node: { script: 'return;' } })).toBe('JAVASCRIPT');
  });

  it('stays what it is without a script, and for a rule of the Rule Builder', () => {
    expect(stepType({ className: null, node: { type: 'XSLT Step', script: ' ' } })).toBe('XSLT_STEP');
    expect(stepType({ className: 'XsltStep', node: {} })).toBe('XSLTSTEP');
    expect(ruleType({ className: null, node: { type: 'Rule Builder', script: 'return true;' } })).toBe('RULE_BUILDER');
  });

  it('makes a draft of its script', () => {
    const { steps } = transformerSteps({ steps: { step: OLD_FORM.node }, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2' }, { dataType: 'HL7V2', rows: false, of: 'source' });
    expect(steps).toMatchObject([{ type: 'JAVASCRIPT' }]);
    expect(isOpenMirthDraft(steps[0]!.script!)).toBe(true);
  });
});
