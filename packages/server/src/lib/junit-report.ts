// A run of a channel's test cases as JUnit XML, which CI servers read (D-606).

import type { TestCaseRun, TestCasesRun } from '@galvanigraph/core-models';
import { escapeXmlAttribute, escapeXmlText, plural } from '@galvanigraph/core-util';

/** What XML 1.0 takes. A reader refuses the whole report for one character of another kind, and a name or an error can hold any. */
const NOT_XML = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

const readable = (text: string): string => text.replace(NOT_XML, '\uFFFD');

function attributes(values: Readonly<Record<string, string | number>>): string {
  return Object.entries(values).map(([name, value]) => ` ${name}="${escapeXmlAttribute(readable(String(value)))}"`).join('');
}

const seconds = (ms: number): string => (ms / 1_000).toFixed(3);

function whyNotPassed({ differences, missing, error }: TestCaseRun): string {
  const places = differences.map(({ metaDataId, what }) => (metaDataId === null ? what : `destination ${String(metaDataId)} ${what}`));
  return [
    places.length === 0 ? '' : `Differs: ${places.join(', ')}`,
    missing === 0 ? '' : `The case lacks ${plural(missing, 'thing')} that the channel asks for`,
    error ?? '',
  ].filter((part) => part !== '').join('. ');
}

function testCase(suite: string, run: TestCaseRun): string {
  const open = `    <testcase${attributes({ classname: suite, name: run.name, time: seconds(run.durationMs) })}`;
  if (run.verdict === 'PASSED') return `${open}/>`;
  // An error and not `skipped`, which CI servers count as passed.
  const element = run.verdict === 'NOT_RUN' ? 'error' : 'failure';
  const why = whyNotPassed(run);
  // Twice: GitLab shows the text of the element, and Jenkins its message.
  return `${open}>\n      <${element}${attributes({ type: run.verdict, message: why })}>${escapeXmlText(readable(why))}</${element}>\n    </testcase>`;
}

/** A report without a test reads as passed. */
const NO_CASES: TestCaseRun = { id: '', revision: 0, name: 'Test cases of the channel', verdict: 'NOT_RUN', error: 'The channel has no test cases', differences: [], missing: 0, durationMs: 0 };

export function junitReport({ channelName, cases }: TestCasesRun): string {
  const shown = cases.length === 0 ? [NO_CASES] : cases;
  const errors = shown.filter((run) => run.verdict === 'NOT_RUN').length;
  const passed = shown.filter((run) => run.verdict === 'PASSED').length;
  const totals = { name: channelName, tests: shown.length, failures: shown.length - errors - passed, errors, skipped: 0, time: seconds(shown.reduce((sum, run) => sum + run.durationMs, 0)) };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites${attributes(totals)}>`, `  <testsuite${attributes(totals)}>`,
    ...shown.map((run) => testCase(channelName, run)),
    '  </testsuite>', '</testsuites>', '',
  ].join('\n');
}
