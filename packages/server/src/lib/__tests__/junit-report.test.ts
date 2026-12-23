import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';
import type { TestCaseRun } from '@galvanigraph/core-models';
import { xmlDecoder } from '@galvanigraph/core-util';
import { junitReport } from '../junit-report.js';

const ran = (name: string, verdict: TestCaseRun['verdict'], more: Partial<TestCaseRun> = {}): TestCaseRun => (
  { id: name, name, revision: 1, verdict, error: null, differences: [], missing: 0, durationMs: 1_250, ...more }
);
/** One reader shows the message, and another the text. */
const why = (text: string): object => ({ message: text, '#text': text });
const report = (...cases: TestCaseRun[]): string => junitReport({ channelName: 'ADT', passed: false, cases });

interface Suite { readonly testcase: ReadonlyArray<Record<string, unknown>>; readonly [attribute: string]: unknown }
function read(xml: string): Suite {
  expect(XMLValidator.validate(xml)).toBe(true);
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (name) => name === 'testcase', entityDecoder: xmlDecoder() });
  return (parser.parse(xml) as { testsuites: { testsuite: Suite } }).testsuites.testsuite;
}

describe('a run of test cases as JUnit XML', () => {
  it('counts a case that differs or lacks something as a failure, and one that did not run as an error', () => {
    const suite = read(report(
      ran('Good', 'PASSED'),
      ran('Wrong', 'FAILED', { differences: [{ metaDataId: 2, what: 'content' }, { metaDataId: null, what: 'reply.status' }] }),
      ran('Short', 'INCOMPLETE', { missing: 1 }),
      ran('Late', 'NOT_RUN', { error: 'No time left' }),
    ));
    expect(suite).toMatchObject({ name: 'ADT', tests: '4', failures: '2', errors: '1', skipped: '0', time: '5.000' });
    expect(suite.testcase).toEqual([
      { classname: 'ADT', name: 'Good', time: '1.250' },
      { classname: 'ADT', name: 'Wrong', time: '1.250', failure: { type: 'FAILED', ...why('Differs: destination 2 content, reply.status') } },
      { classname: 'ADT', name: 'Short', time: '1.250', failure: { type: 'INCOMPLETE', ...why('The case lacks 1 thing that the channel asks for') } },
      { classname: 'ADT', name: 'Late', time: '1.250', error: { type: 'NOT_RUN', ...why('No time left') } },
    ]);
  });

  it('has an error for a channel without test cases, which would read as passed', () => {
    expect(read(report())).toMatchObject({ tests: '1', errors: '1', testcase: [{ error: { message: 'The channel has no test cases' } }] });
  });

  it('gives a name and an error back as they are, but for a character that no XML can hold', () => {
    const name = `<"A" & 'B'>\u{1F600} é`;
    const [one] = read(report(ran(name, 'NOT_RUN', { error: `MSH|\rPID|\x0B${String.fromCharCode(0xD800)}\x01end` }))).testcase;
    expect(one).toMatchObject({ name, error: why('MSH|\rPID|\uFFFD\uFFFD\uFFFDend') });
  });
});
