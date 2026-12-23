import { describe, expect, it } from 'vitest';
import { mirthOnlyTemplateWarning } from '../mirth-only-constructs.js';

const warningOf = (code: string): string => mirthOnlyTemplateWarning('Code template "f" uses', code) ?? '';

describe('what the import says of a code template', () => {
  it.each([
    ["if ($('responseStatusLine').indexOf('409') > -1) { return; }", true],
    ["channelMap.where = connectorMap.get('responseHeaders').get('Location').get(0);", true],
    ["var where = $co('responseHeaders').get('Location');", true],
    ["var where = $('responseHeaders').get('Location');", true],
    ["$c('responseHeaders', { Location: '/orders/7' });", false],
  ])('says where it finds the status and headers of an HTTP answer: %s (#342)', (code, says) => {
    expect(warningOf(code).includes("$r('<destination>').statusCode")).toBe(says);
  });

  it.each([
    ["var ids = $s('parameters').getParameterList('id');", true],
    ["var key = sourceMap.get('headers').getHeader('X-Key');", true],
    ["var host = $('headers').get('Host');", true],
    ["if ($s('headers').contains('X-Key')) return 1;", true],
    ["var names = sourceMap.get('parameters').getKeys();", true],
    ["var h = $s('headers');", false],
    ["var to = $('responseHeaders').getHeader('Location');", false],
    ["var all = connectorMap.get('responseHeaders').getHeaderList('Via');", false],
    ["if ($('parameters').contains('id')) return true;", true],
    ["$c('parameters', { id: 7 });", false],
  ])('says where it finds the headers and parameters of an HTTP request: %s (#342)', (code, says) => {
    expect(warningOf(code).includes('sourceMap.queryString')).toBe(says);
  });

  it("names Mirth's validate, of which a Message Builder step is made", () => {
    expect(warningOf("return validate(value.toString(), '', new Array());")).toContain("Mirth's validate(value, default, replacements)");
  });
});
