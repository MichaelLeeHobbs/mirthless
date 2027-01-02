import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { problemsOf } from './check-results.mjs';
import { everything, JOB_OUTPUT, outputsOf } from './classify-changes.mjs';

const ALL_TRUE = { ...outputsOf(everything('')), docs: 'true' };

/** A round in which every job ended as planned, with what a test changes. */
function round(outputs = {}, results = {}) {
  const planned = { ...ALL_TRUE, ...outputs };
  const jobs = Object.entries(JOB_OUTPUT).map(([job, output]) => [job, { result: planned[output] === 'true' ? 'success' : 'skipped', outputs: {} }]);
  const needs = { changes: { result: 'success', outputs: planned }, ...Object.fromEntries(jobs) };
  for (const [job, result] of Object.entries(results)) needs[job] = { ...needs[job], result };
  return needs;
}

test('passes when every job passed', () => {
  assert.deepEqual(problemsOf(round()), []);
});

test('passes when the jobs that were not planned were skipped', () => {
  const none = { full: 'false', gate: 'false', pg_integration: 'false', connector_integration: 'false', e2e: 'false', docs: 'false' };
  assert.deepEqual(problemsOf(round(none)), []);
  assert.deepEqual(problemsOf(round({ ...none, docs: 'true' })), []);
});

for (const job of Object.keys(JOB_OUTPUT)) {
  for (const result of ['failure', 'cancelled', 'skipped']) {
    test(`fails when ${job} had to run and ended ${result}`, () => {
      assert.deepEqual(problemsOf(round({}, { [job]: result })), [`${job} ended ${result}, not success`]);
    });
  }

  test(`fails when ${job} is not in the needs of ci-ok`, () => {
    const needs = round();
    delete needs[job];
    assert.deepEqual(problemsOf(needs), [`${job} ended without a result, not success`]);
  });
}

test('fails for an output that is empty, as one with a mistyped name is', () => {
  assert.deepEqual(problemsOf(round({ e2e: '' })), ['e2e ended skipped, and e2e does not say whether it had to run']);
});

test('fails when changes failed or was cancelled, which skips every other job', () => {
  for (const result of ['failure', 'cancelled']) {
    const skipped = Object.fromEntries(Object.keys(JOB_OUTPUT).map((job) => [job, 'skipped']));
    const needs = { ...round({}, skipped), changes: { result, outputs: {} } };
    assert.equal(problemsOf(needs)[0], `changes ended ${result}`);
  }
});

test('the command exits 0 for a round that passes and 1 for any other, also without the needs', () => {
  const command = fileURLToPath(new URL('./check-results.mjs', import.meta.url));
  const exit = (env) => spawnSync(process.execPath, [command], { env: { ...process.env, NEEDS: undefined, ...env }, encoding: 'utf8' });
  assert.equal(exit({ NEEDS: JSON.stringify(round()) }).status, 0);
  const failed = exit({ NEEDS: JSON.stringify(round({}, { unit: 'failure' })) });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /::error::unit ended failure, not success/);
  assert.equal(exit({}).status, 1);
});
