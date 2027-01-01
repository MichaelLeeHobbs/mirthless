#!/usr/bin/env node
// The check behind `ci-ok` (D-702): each job ended as the `changes` job planned it. GitHub skips a
// job for a mistyped or missing output as well, so a skipped job passes only when it was planned.

import { pathToFileURL } from 'node:url';
import { JOB_OUTPUT } from './classify-changes.mjs';

/** What is wrong with a round, by GitHub's `needs` context of `ci-ok`. Empty when it passes. */
export function problemsOf(needs) {
  const planned = needs.changes?.outputs ?? {};
  const problems = needs.changes?.result === 'success' ? [] : [`changes ended ${needs.changes?.result ?? 'without a result'}`];
  for (const [job, output] of Object.entries(JOB_OUTPUT)) {
    const expected = { true: 'success', false: 'skipped' }[planned[output]];
    const result = needs[job]?.result ?? 'without a result';
    if (expected === undefined) problems.push(`${job} ended ${result}, and ${output} does not say whether it had to run`);
    else if (result !== expected) problems.push(`${job} ended ${result}, not ${expected}`);
  }
  return problems;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const needs = JSON.parse(process.env.NEEDS ?? '{}');
  for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);
  const problems = problemsOf(needs);
  for (const problem of problems) console.log(`::error::${problem}`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
