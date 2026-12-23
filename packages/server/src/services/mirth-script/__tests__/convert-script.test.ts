import { mirthDraftText, readMirthDraft } from '@galvanigraph/core-models';
import { describe, expect, it } from 'vitest';
import { convertScripts, namesLeftBehind, type ConvertedScript, type ScriptContext, type ScriptRole } from '../convert-script.js';

const HL7: ScriptContext['views'] = { msg: { kind: 'hl7', hasSubcomponents: true }, tmp: { kind: 'unreadable', why: 'there is no outbound template' } };

function convert(role: ScriptRole, script: string, more: Partial<ScriptContext> = {}): ConvertedScript {
  return convertScripts([script], { role, views: HL7, elsewhere: new Map(), ...more })[0]!;
}

/** The converted script without the head of the draft and Mirth's script under it. */
function converted(role: ScriptRole, script: string, more: Partial<ScriptContext> = {}): string {
  const result = convert(role, script, more);
  return result.isDraft ? readMirthDraft(result.script)!.script : result.script;
}

function notesOf(role: ScriptRole, script: string): string {
  return readMirthDraft(convert(role, script).script)?.notes.join('\n') ?? '';
}

describe('a script that means the same here', () => {
  it.each<[ScriptRole, string]>([
    ['filter', 'return true;'],
    ['transformer', 'return true;'],
    ['transformer', '// nothing'],
    ['transformer', ''],
    ['transformer', "destinationSet.remove('Lab');"],
    ['transformer', "$c('a', 'b');\nlogger.info('done');"],
    ['postprocessor', "$g('done', true);\nreturn;"],
    ['reader', "return ['a', 'b'];"],
  ])('stays as it is and is no draft: %s, %s', (role, script) => {
    expect(convert(role, script)).toEqual({ script, isDraft: false, marks: 0 });
  });

  it('has the script of Mirth under a converted one', () => {
    const script = "$c('a', msg['MSH']['MSH.9']['MSH.9.1'].toString());";
    expect(convert('transformer', script)).toEqual({
      script: mirthDraftText({ script: "$c('a', (msg.find('MSH.9.1') ?? '').trim());", notes: [], original: script }),
      isDraft: true,
      marks: 0,
    });
  });
});

describe('a filter', () => {
  it('rejects at its end, as Mirth does for a rule that returns nothing', () => {
    expect(converted('filter', "if (msg['PID'].length() > 0) return true;")).toBe("if (msg.segments('PID').length > 0) return true;\nreturn false;");
    expect(converted('filter', 'return;')).toBe('return false;');
  });

  it('makes true or false of what Mirth compares with true', () => {
    expect(converted('filter', 'return 1;')).toBe('return (1) == true;');
    expect(converted('filter', "return $('ok') == 'yes';")).toBe("return $('ok') == 'yes';");
  });

  it('marks a field that is returned, which Mirth never takes for true', () => {
    expect(converted('filter', "return msg['PID']['PID.3'];")).toContain('return notConverted("msg[\'PID\'][\'PID.3\']", ');
  });

  it('marks a change of the message, which is lost here', () => {
    const script = converted('filter', "msg['PID']['PID.8']['PID.8.1'] = 'M'; delete msg['PID']['PID.9']; return true;");
    expect(script.match(/notConverted\(/g)).toHaveLength(2);
    expect(script).toContain('do this in the transformer');
  });

  it('leaves a return inside of a function of its own alone', () => {
    expect(converted('filter', 'function f() { return 1; }\nreturn f() == 1;')).toBe('function f() { return 1; }\nreturn f() == 1;');
  });
});

describe('dates', () => {
  it.each([
    ["DateUtil.getCurrentDate('yyyyMMddHHmmss')", "Dates.now('yyyyMMddHHmmss')"],
    ["DateUtil.formatDate('HH:mm', new Date())", "Dates.format(new Date(), 'HH:mm')"],
    ["DateUtil.convertDate('yyyyMMdd', 'MM/dd/yyyy', '20260101')", "Dates.convert('20260101', 'yyyyMMdd', 'MM/dd/yyyy', { ignoreRest: true })"],
    ["DateUtil.formatDate('HH:mm', DateUtil.getDate('yyyyMMdd', '20260101'))", "Dates.format(Dates.parse('20260101', 'yyyyMMdd', { ignoreRest: true }), 'HH:mm')"],
  ])('%s', (mirth, here) => {
    expect(converted('transformer', `$c('d', ${mirth});`)).toBe(`$c('d', ${here});`);
  });

  it.each([
    ["DateUtil.getCurrentDate('YYYY-MM-dd')", 'Y is the year of the week'],
    ['DateUtil.getCurrentDate(pattern)', 'the date pattern is not written out'],
    ["DateUtil.getDate('yyyy', '2026').toString()", 'use Dates.format(date, pattern)'],
  ])('marks %s, whose result would be another', (mirth, why) => {
    const result = convert('transformer', `var pattern = $('p'); $c('d', ${mirth});`);
    expect(result.marks).toBe(1);
    expect(result.script).toContain(why);
  });
});

describe("what is Mirth's or Java's", () => {
  it.each([
    ["$c('h', Packages.org.apache.commons.codec.digest.DigestUtils.md5Hex('a'));", 'a Java class'],
    ["var f = new java.text.SimpleDateFormat('yyyy');", 'a Java class'],
    ['importPackage(java.util);', 'a Java class'],
    ["router.routeMessage('Other', 'text');", 'use await routeMessage'],
    ["var x = <PID/>;", 'XML in the script'],
    ["var n = msg..OBX;", 'a search through the XML'],
    ["msg = 'text';", 'the whole of msg is replaced'],
    ["createSegment('ZZ1', msg);", 'use msg.insertSegment'],
    ["$c('r', $r('Lab'));", 'has { status, content } here'],
    ["$c('k', $cfg('url'));", 'has its category before it'],
    ["$c('m', connectorMessage.getRawData());", 'use rawData'],
    ["$s('x', 'y');", 'cannot be written to'],
    ["$c('u', sourceMap.get('uri'));", 'means something else by it'],
    ["tmp['PID']['PID.3']['PID.3.1'] = 'x';", 'there is no outbound template'],
    ["eval('1');", 'GalvaniGraph does not run'],
    ["with (msg) { a = 1; }", 'strict mode does not have'],
  ])('is marked where it stands: %s', (script, why) => {
    const result = convert('transformer', script);
    expect(result.marks).toBeGreaterThan(0);
    expect(result.script).toContain(why);
  });

  it('is marked when a response transformer sets the status, of which nothing would come here', () => {
    const script = converted('response', "responseStatus = SENT; responseStatusMessage = 'fine';");
    expect(script).toMatch(/^notConverted\('responseStatus = SENT', .*\); notConverted\("responseStatusMessage = 'fine'", .*\);$/);
  });

  it('is not marked where the script has a variable of that name', () => {
    expect(converted('transformer', "var response = 'x'; $c('a', response);")).toBe("var response = 'x'; $c('a', response);");
  });

  it('names a function that is not of this script, which may be a code template', () => {
    expect(notesOf('transformer', "$c('a', clean($('b')));")).toContain('clean: a code template');
  });
});

describe('variables', () => {
  it('declares one that Mirth made by itself, in the first of the scripts that has it', () => {
    const [first, second] = convertScripts(['total = 1;', "$c('v', total + 1);"], { role: 'transformer', views: HL7, elsewhere: new Map() });
    expect(readMirthDraft(first!.script)!.script).toBe('var total;\ntotal = 1;');
    expect(readMirthDraft(second!.script)!.script).toBe("$c('v', total + 1);");
  });

  it('knows in a later step what an earlier one put in a variable', () => {
    const [, second] = convertScripts(["var pid = msg['PID'];", "$c('v', pid['PID.3']['PID.3.1'].toString());"], { role: 'transformer', views: HL7, elsewhere: new Map() });
    expect(readMirthDraft(second!.script)!.script).toBe("$c('v', (msg.find('PID.3.1') ?? '').trim());");
  });

  it('marks one that another script of the connector sets', () => {
    const elsewhere = new Map([['mrn', 'the filter sets mrn']]);
    expect(converted('transformer', "$c('v', mrn);", { elsewhere })).toBe("$c('v', notConverted('mrn', 'the filter sets mrn'));");
  });

  it.each([
    ['mrn = 5;\n$c("v", mrn);', true],
    ['if (a) { mrn = 5; $c("v", mrn); }', true],
    ['a = mrn = 5; $c("v", mrn);', true],
    ['for (mrn = 0; mrn < 2; mrn++) { logger.info(mrn); }', true],
    ['for (mrn in {}) { logger.info(mrn); }', true],
    ['mrn = 5; [1].forEach(function () { logger.info(mrn); });', true],
    ['var mrn = 1; mrn = 2; logger.info(mrn);', true],
    ['mrn = 5;', true],
    ['if (a) { mrn = 5; }\n$c("v", mrn);', false],
    ['if (a) mrn = 5;\n$c("v", mrn);', false],
    ['mrn = mrn + 1;', false],
    ['mrn += 1;', false],
    ['a && (mrn = 5); $c("v", mrn);', false],
    ['for (mrn in {}) { a = 1; }\nlogger.info(mrn);', false],
    ['f(); mrn = 5; function f() { logger.info(mrn); }', false],
    ['function f() { mrn = 5; }\nlogger.info(mrn);', false],
  ])('knows whether %s has its own value of a name that another script sets too', (script, isOwn) => {
    const text = converted('transformer', script, { elsewhere: new Map([['mrn', 'the filter sets mrn']]) });
    expect(text.includes('the filter sets mrn')).toBe(!isOwn);
  });

  it('knows a name that an earlier step always sets', () => {
    const elsewhere = new Map([['mrn', 'the filter sets mrn']]);
    const text = (first: string): string => convertScripts([first, "$c('v', mrn);"], { role: 'transformer', views: HL7, elsewhere })[1]!.script;
    expect(text('mrn = 5;')).not.toContain('the filter sets mrn');
    expect(text('if (a) { mrn = 5; }')).toContain('the filter sets mrn');
  });

  it('finds those a filter leaves behind for the scripts after it', () => {
    expect(namesLeftBehind('mrn = 1; var own = 2; function f() { c = 3; } msg = 1; for (i in own) {}')).toEqual(['mrn', 'c', 'i']);
    expect(namesLeftBehind('var x = ;')).toEqual([]);
  });

  it('marks one that holds two kinds of segments', () => {
    expect(convert('transformer', "var s = msg['OBX'][0]; s = msg['NTE'][0]; $c('a', s['OBX.1']['OBX.1.1'].toString());").script).toContain('give each a variable of its own');
  });
});

describe('the scripts of a channel', () => {
  it('gives a preprocessor the text Mirth calls message', () => {
    expect(converted('preprocessor', "message = message.replace(/\\n/g, '\\r');\nreturn message;")).toBe("var message = rawData;\nmessage = message.replace(/\\n/g, '\\r');\nreturn message;");
  });

  it('marks what a postprocessor returns, which answers the sender in Mirth', () => {
    expect(converted('postprocessor', "return 'ok';")).toContain('choose the answer in the source settings');
  });

  it('marks msg, which no channel script has', () => {
    expect(converted('postprocessor', "$g('a', msg['PID'].toString());")).toContain('msg is not in this script in Mirth');
  });
});

describe('a script that nobody can read', () => {
  it('is one mark with all of it, above the script of Mirth', () => {
    const result = convert('transformer', 'var x = ;');
    expect(result.marks).toBe(1);
    expect(readMirthDraft(result.script)).toMatchObject({ original: 'var x = ;', notes: [] });
    expect(converted('transformer', 'var x = ;')).toMatch(/^notConverted\('var x = ;', "this.*could not be read/);
  });

  it('does not keep the other scripts of the connector from being converted', () => {
    const [bad, good] = convertScripts(['var x = ;', 'return;'], { role: 'transformer', views: HL7, elsewhere: new Map() });
    expect([bad!.isDraft, good!.isDraft]).toEqual([true, false]);
  });
});

describe('what an HTTP connector of Mirth puts in a map (#342)', () => {
  it.each([
    ["if ($('responseStatusLine').indexOf('409') > -1) { return; }", "$r('<destination>').statusCode"],
    ["$c('where', connectorMap.get('responseHeaders').get('Location').get(0));", "$r('<destination>').statusCode"],
    ["var where = $co('responseHeaders').get('Location');", "$r('<destination>').statusCode"],
    ["var where = $('responseHeaders').get('Location');", "$r('<destination>').statusCode"],
    ["channelMap.where = connectorMap.get('responseHeaders').get('Location').get(0);", "$r('<destination>').statusCode"],
    ['channelMap.line = connectorMap.responseStatusLine;', "$r('<destination>').statusCode"],
    ["channelMap.where = connectorMap.responseHeaders.get('Location');", "$r('<destination>').statusCode"],
    ["var S = 'responseStatusLine'; channelMap.line = connectorMap.get(S);", "$r('<destination>').statusCode"],
    ["var line = connectorMap.getOrDefault('responseStatusLine', '');", "$r('<destination>').statusCode"],
    ["var known = connectorMap.containsKey('responseStatusLine');", "$r('<destination>').statusCode"],
    ["if (connectorMap['responseStatusLine'].indexOf('409') > -1) { return; }", "$r('<destination>').statusCode"],
    ['var line = connectorMap.responseStatusLine;', "$r('<destination>').statusCode"],
    ["var where = connectorMap['responseHeaders'].get('Location');", "$r('<destination>').statusCode"],
    ["var id = sourceMap['parameters'].getParameter('id');", 'sourceMap.queryString'],
    ["if ($s('headers').contains('X-Key')) return 1;", 'sourceMap.queryString'],
    ["var names = sourceMap.get('parameters').getKeys();", 'sourceMap.queryString'],
    ["if ($('parameters').contains('id')) return true;", 'sourceMap.queryString'],
    ["var ids = $s('parameters').getParameterList('id');", 'sourceMap.queryString'],
    ["var key = sourceMap.get('headers').getHeader('X-Key');", 'sourceMap.queryString'],
    ["var host = $('headers').get('Host');", 'sourceMap.queryString'],
  ])('is marked with where it is here: %s', (script, says) => {
    expect(converted('transformer', script)).toMatch(/notConverted\(/);
    expect(converted('transformer', script)).toContain(says);
  });

  it.each(["var to = $('responseHeaders').getHeader('Location');", "var all = connectorMap.get('responseHeaders').getHeaderList('Via');"])('is not marked as the headers of a request when it is of the answer: %s', (script) => {
    expect(converted('transformer', script)).not.toContain('sourceMap.queryString');
  });

  it.each(["channelMap.host = $c('headers');", "channelMap.target = $c('url');", "channelMap['target'] = 'query';"])('is no part of what an assignment is told of a value that is not one: %s', (script) => {
    expect(converted('transformer', script)).toMatch(/^notConverted\(.*use \$c\(key\)["']\)/);
  });

  it.each([
    "var STATUS = 'responseStatusLine'; if (connectorMap.get(STATUS) != null) { $c('seen', connectorMap.get(STATUS).contains('409')); }",
    "var STATUS = 'responseStatusLine'; $c('seen', connectorMap.containsKey(STATUS));",
    "var names = ['responseStatusLine']; $c('seen', $(names[0]));",
  ])('is told when the script looks a map up by a variable: %s', (script) => {
    expect(convert('transformer', script).marks).toBe(0);
    expect(notesOf('transformer', script)).toMatch(/^responseStatusLine: .*nothing is found here/m);
  });

  it('is told when the name is written out in an earlier step', () => {
    const [, second] = convertScripts(["var STATUS = 'responseStatusLine';", "$c('seen', $co(STATUS));"], { role: 'transformer', views: HL7, elsewhere: new Map() });
    expect(readMirthDraft(second!.script)?.notes.join('\n')).toContain('responseStatusLine: ');
  });

  it('is not told of a map that Mirth\'s connectors do not fill, or of another name', () => {
    expect(notesOf('transformer', "var k = 'responseStatusLine'; $c('seen', $g(k));")).not.toContain('nothing is found here');
    expect(notesOf('transformer', "var k = 'mine'; $c('seen', $co(k));")).not.toContain('nothing is found here');
  });

  it('is not what a script put in a map of its own under such a name', () => {
    expect(convert('transformer', "$c('responseHeaders', 'a'); var own = $c('responseHeaders');").marks).toBe(0);
  });
});

describe('a part of a component', () => {
  const script = "$c('a', msg['PID']['PID.3']['PID.3.4']['PID.3.4.1'].toString());";

  it('is read where Mirth takes components apart', () => {
    expect(convert('transformer', script).marks).toBe(0);
  });

  it.each([
    ['read', script],
    ['written', "msg['PID']['PID.3']['PID.3.4']['PID.3.4.1'] = 'HOSP';"],
  ])('is left for a person when it is %s and the channel in Mirth leaves the parts together', (_what, text) => {
    const result = convert('transformer', text, { views: { ...HL7, msg: { kind: 'hl7', hasSubcomponents: false } } });
    expect(result.marks).toBe(1);
    expect(result.script).toContain('which this Mirth channel does not take apart');
  });
});

describe('a message that is not HL7', () => {
  const COLUMN = "String(Object.entries(msg).find(([column]) => column.toLowerCase() === 'accession')?.[1] ?? '').trim()";
  const read = (kind: 'row' | 'rows' | 'object' | 'text', script: string): string => converted('transformer', script, { views: { ...HL7, msg: { kind } } });

  it.each([
    ['row', "$c('a', msg.accession.toString());", `$c('a', ${COLUMN});`],
    ['row', "$c('a', msg['accession'].toString());", `$c('a', ${COLUMN});`],
    ['rows', "$c('a', msg['row'][0]['column1'].toString());", "$c('a', (msg[0]['column1'] ?? '').trim());"],
    ['object', "msg.a.b = msg['c'];", "msg.a.b = msg['c'];"],
    ['object', "msg = { a: msg.b };", 'msg = { a: msg.b };'],
    ['text', "msg = msg.replace('a', 'b');", "msg = msg.replace('a', 'b');"],
  ] as const)('of kind %s has %s as %s', (kind, script, expected) => {
    expect(read(kind, script)).toBe(expected);
  });

  it('is not replaced by text of a map, which Java handles in another way', () => {
    expect(read('text', "msg = $c('x');")).toContain('the whole of msg is replaced');
  });
});
