import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  classify, everything, findBase, findReaders, outputsOf, readWorkspace, readWorkspaceTestSources, GATE_COMMAND, JOB_OUTPUT,
} from './classify-changes.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// The real workspace graph, so a new package dependency changes these tests'
// expectations the same way it changes CI.
const packages = readWorkspace(ROOT);

const SERVER_DOC_TEST = {
  path: 'packages/server/src/__tests__/docs/connector-reference.test.ts',
  source: "const DOC = 'docs/user/connector-reference.md';",
};
const MODELS_DOC_TEST = {
  path: 'packages/core-models/src/schemas/__tests__/connector-reference-docs.test.ts',
  source: "readFileSync(new URL('../../../../../docs/user/connector-reference.md', import.meta.url))",
};
const PLAIN_TEST = { path: 'packages/web/src/lib/format.test.ts', source: "import { formatTimestamp } from './format.js';" };
const testSources = [SERVER_DOC_TEST, MODELS_DOC_TEST, PLAIN_TEST];

const run = (changed) => classify({ changed, packages, testSources });

function jobs(result) {
  const out = [];
  if (result.gate) out.push('gate');
  if (result.pgIntegration) out.push('pg');
  if (result.connectorIntegration) out.push('connectors');
  if (result.e2e) out.push('e2e');
  if (result.docs) out.push('docs');
  return out.sort();
}

const EVERYTHING = ['connectors', 'e2e', 'gate', 'pg'];

const TABLE = [
  { changed: ['package.json'], jobs: EVERYTHING, full: true },
  { changed: ['pnpm-lock.yaml'], jobs: EVERYTHING, full: true },
  { changed: ['pnpm-workspace.yaml'], jobs: EVERYTHING, full: true },
  { changed: ['tsconfig.json'], jobs: EVERYTHING, full: true },
  { changed: ['tsconfig.build.json'], jobs: EVERYTHING, full: true },
  { changed: ['eslint.config.js'], jobs: EVERYTHING, full: true },
  { changed: ['.github/workflows/ci.yml'], jobs: EVERYTHING, full: true },
  { changed: ['.github/workflows/docker-build.yml'], jobs: EVERYTHING, full: true },
  { changed: ['docker/docker-compose.yml'], jobs: EVERYTHING, full: true },
  { changed: ['scripts/ci/classify-changes.mjs'], jobs: EVERYTHING, full: true },
  { changed: ['.npmrc'], jobs: EVERYTHING, full: true },
  { changed: ['some-new-top-level-file.json'], jobs: EVERYTHING, full: true },
  { changed: ['packages/brand-new/src/index.ts'], jobs: EVERYTHING, full: true },
  { changed: ['packages/web/src/App.tsx'], jobs: ['e2e', 'gate'], test: ['@galvanigraph/web'] },
  { changed: ['packages/server/src/app.ts'], jobs: ['e2e', 'gate', 'pg'], test: ['@galvanigraph/server'] },
  { changed: ['packages/connectors/src/registry.ts'], jobs: EVERYTHING, test: ['@galvanigraph/connectors', '@galvanigraph/server'] },
  { changed: ['packages/engine/src/index.ts'], jobs: EVERYTHING, test: ['@galvanigraph/connectors', '@galvanigraph/engine', '@galvanigraph/server'] },
  {
    changed: ['packages/core-util/src/index.ts'],
    jobs: EVERYTHING,
    test: ['@galvanigraph/connectors', '@galvanigraph/core-util', '@galvanigraph/engine', '@galvanigraph/server', '@galvanigraph/web'],
  },
  // Every workspace package depends on core-models.
  { changed: ['packages/core-models/src/index.ts'], jobs: EVERYTHING, test: [...packages.values()].map((p) => p.name).sort() },
  { changed: ['e2e/auth.spec.ts'], jobs: ['e2e'] },
  { changed: ['playwright.config.ts'], jobs: ['e2e'] },
  { changed: ['docs/user/connector-reference.md'], jobs: ['docs'] },
  { changed: ['docs/ops/soak-test.md'], jobs: [] },
  { changed: ['AGENTS.md', 'README.md'], jobs: [] },
  { changed: ['.claude/skills/create-ui/SKILL.md'], jobs: [] },
  { changed: ['.github/ISSUE_TEMPLATE/bug_report.md', '.github/PULL_REQUEST_TEMPLATE.md'], jobs: [] },
  // The gate already runs the doc test's package, so the docs job is not needed.
  { changed: ['docs/user/connector-reference.md', 'packages/server/src/app.ts'], jobs: ['docs', 'e2e', 'gate', 'pg'], test: ['@galvanigraph/server'] },
  { changed: ['docs/user/connector-reference.md', 'packages/web/src/App.tsx'], jobs: ['docs', 'e2e', 'gate'], test: ['@galvanigraph/web'] },
  { changed: ['docs/README.md', 'packages/web/src/App.tsx', 'pnpm-lock.yaml'], jobs: EVERYTHING, full: true },
];

for (const row of TABLE) {
  test(`${row.changed.join(' + ')} runs ${row.jobs.join(', ') || 'nothing'}`, () => {
    const result = run(row.changed);
    assert.deepEqual(jobs(result), row.jobs);
    assert.equal(result.full, row.full === true);
    if (row.full) assert.deepEqual(result.unitGroups, everything('').unitGroups);
    if (row.test) assert.deepEqual(result.testPackages, row.test);
  });
}

test('an empty diff runs everything, since the classifier cannot tell what changed', () => {
  const result = run([]);
  assert.equal(result.full, true);
  assert.deepEqual(jobs(result), EVERYTHING);
});

/** The packages a group runs, read from its filter as pnpm reads it. */
function packagesOf({ filter }) {
  const names = filter.split(' ').filter((word) => word !== '--filter');
  const left = new Set(names.filter((n) => n.startsWith('!')).map((n) => n.slice(1)));
  const all = [...packages.values()].map((p) => p.name);
  return left.size > 0 ? all.filter((n) => !left.has(n)) : names;
}

test('the unit groups test each package once, all of them on a full run and the chosen ones otherwise', () => {
  const tested = (result) => result.unitGroups.flatMap(packagesOf).sort();
  assert.deepEqual(tested(everything('')), [...packages.values()].map((p) => p.name).sort());
  for (const dir of packages.keys()) {
    const result = run([`packages/${dir}/src/index.ts`]);
    assert.deepEqual(tested(result), result.testPackages, dir);
  }
});

test('a group is there only when it has a package to test', () => {
  assert.deepEqual(run(['packages/web/src/App.tsx']).unitGroups, [{ name: 'web', filter: '--filter @galvanigraph/web' }]);
  assert.deepEqual(run(['packages/connectors/src/registry.ts']).unitGroups, [
    { name: 'server', filter: '--filter @galvanigraph/server' },
    { name: 'other', filter: '--filter @galvanigraph/connectors' },
  ]);
  assert.deepEqual(run(['docs/ops/soak-test.md']).unitGroups, []);
});

test('docs job runs only the doc tests outside the packages the gate tests', () => {
  const docsOnly = run(['docs/user/connector-reference.md']);
  assert.deepEqual(docsOnly.docTests, [
    { pkg: '@galvanigraph/core-models', dir: 'packages/core-models', files: ['src/schemas/__tests__/connector-reference-docs.test.ts'] },
    { pkg: '@galvanigraph/server', dir: 'packages/server', files: ['src/__tests__/docs/connector-reference.test.ts'] },
  ]);
  const withServer = run(['docs/user/connector-reference.md', 'packages/server/src/app.ts']);
  assert.deepEqual(withServer.docTests, [
    { pkg: '@galvanigraph/core-models', dir: 'packages/core-models', files: ['src/schemas/__tests__/connector-reference-docs.test.ts'] },
  ]);
});

test('a full run leaves doc tests to the gate', () => {
  const result = run(['docs/user/connector-reference.md', 'package.json']);
  assert.equal(result.docs, false);
  assert.deepEqual(result.docTests, []);
});

test('findReaders matches a test by the path it names, a directory it names, or a quoted docs segment', () => {
  const sources = [
    { path: 'packages/a/src/exact.test.ts', source: "read('docs/user/x.md')" },
    { path: 'packages/a/src/dir.test.ts', source: "readdirSync('docs/user/')" },
    { path: 'packages/a/src/joined.test.ts', source: "join(ROOT, 'docs', name)" },
    { path: 'packages/a/src/agents.test.ts', source: "read('AGENTS.md')" },
    { path: 'packages/a/src/other.test.ts', source: "read('docs/ops/y.md')" },
  ];
  const readers = (path) => findReaders([path], sources).map((s) => s.path.split('/').pop()).sort();
  assert.deepEqual(readers('docs/user/x.md'), ['dir.test.ts', 'exact.test.ts', 'joined.test.ts']);
  assert.deepEqual(readers('docs/ops/y.md'), ['joined.test.ts', 'other.test.ts']);
  assert.deepEqual(readers('AGENTS.md'), ['agents.test.ts']);
  assert.deepEqual(readers('README.md'), []);
});

test('a test that reads repo paths through readRepoFile runs whenever the gate does not cover its package', () => {
  // The capabilities guard checks that every proof file the page cites exists,
  // web tests and e2e specs included, so deleting one must still run it.
  const reader = {
    path: 'packages/server/src/__tests__/docs/capabilities.test.ts',
    source: "import { REPO_ROOT, readRepoFile } from '../../../test/markdown.js';",
  };
  const sources = [...testSources, reader];
  const files = (changed) => classify({ changed, packages, testSources: sources }).docTests.flatMap((t) => t.files);
  for (const changed of [['packages/web/src/lib/format.test.ts'], ['e2e/auth.spec.ts'], ['docs/ops/soak-test.md']]) {
    assert.ok(files(changed).includes('src/__tests__/docs/capabilities.test.ts'), `${changed} should run the capabilities guard`);
  }
  assert.ok(!files(['packages/server/src/app.ts']).includes('src/__tests__/docs/capabilities.test.ts'), 'the gate runs it with the server');
  assert.equal(classify({ changed: ['e2e/auth.spec.ts'], packages, testSources: sources }).docs, true);
});

test('the real doc guards are found by what they read', () => {
  // Guards against a refactor that moves the path literal out of the test files.
  const result = classify({
    changed: ['docs/user/connector-reference.md'],
    packages,
    testSources: readWorkspaceTestSources(ROOT),
  });
  const found = result.docTests.flatMap((t) => t.files.map((f) => `${t.pkg} ${f}`));
  assert.ok(found.includes('@galvanigraph/server src/__tests__/docs/connector-reference.test.ts'), found.join('\n'));
  assert.ok(found.includes('@galvanigraph/core-models src/schemas/__tests__/connector-reference-docs.test.ts'), found.join('\n'));
});

// ci.yml must match what the classifier knows, or a new job runs unguarded
// (or never runs) and ci-ok stops meaning "everything passed".
const ciYml = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

function ciJobs() {
  const lines = ciYml.split(/\r?\n/);
  const start = lines.indexOf('jobs:');
  const out = new Map();
  let current = null;
  for (const line of lines.slice(start + 1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      out.set(current, '');
    } else if (current) {
      out.set(current, `${out.get(current)}${line}\n`);
    }
  }
  return out;
}

test('ci.yml has exactly the jobs the classifier knows', () => {
  assert.deepEqual([...ciJobs().keys()].sort(), ['changes', ...Object.keys(JOB_OUTPUT), 'ci-ok'].sort());
});

test('ci-ok needs every other job and runs even when they fail', () => {
  const body = ciJobs().get('ci-ok') ?? '';
  const needs = /needs:\s*\[([^\]]*)\]/.exec(body)?.[1]?.split(',').map((s) => s.trim()) ?? [];
  assert.deepEqual(needs.sort(), ['changes', ...Object.keys(JOB_OUTPUT)].sort());
  assert.match(body, /if: always\(\)/);
});

test('every job but changes and ci-ok is gated on its changes output, and no step is', () => {
  const known = changesOutputs();
  for (const [id, output] of Object.entries(JOB_OUTPUT)) {
    const gates = [...(ciJobs().get(id) ?? '').matchAll(/if: .*needs\..*/g)].map((m) => m[0]);
    assert.deepEqual(gates, [`if: needs.changes.outputs.${output} == 'true'`], id);
    assert.ok(known.includes(output), `changes has no output ${output}`);
  }
});

function stepRun(job, name) {
  const lines = (ciJobs().get(job) ?? '').split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  const run = lines.findIndex((l, i) => i > at && l.trim() === 'run: |');
  assert.ok(at >= 0 && run > at, `${job} has no "${name}" step with a run block`);
  const indent = /^\s*/.exec(lines[run + 1] ?? '')?.[0] ?? '';
  const out = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && !line.startsWith(indent)) break;
    out.push(line.slice(indent.length));
  }
  return out.filter((l) => l.trim() !== '');
}

/** The commands of a job's steps that are one line each. */
const commandsOf = (job) => [...(ciJobs().get(job) ?? '').matchAll(/^ {8}run: (?!\|)(.+)$/gm)].map((m) => m[1]);

test('lint and unit run what pnpm gate runs, with only the test filter added', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.gate, GATE_COMMAND);
  assert.equal(pkg.scripts['test:coverage'], 'pnpm run -r --workspace-concurrency=1 test:coverage');
  for (const command of GATE_COMMAND.split(' && ').filter((c) => c !== 'pnpm test:coverage')) {
    assert.ok(commandsOf('lint').includes(command), `lint does not run ${command}`);
  }
  assert.ok(commandsOf('unit').includes('pnpm --fail-if-no-match $TEST_FILTER --workspace-concurrency=1 run test:coverage'));
});

test('only the audit job audits, so that a new advisory fails no other check', () => {
  const auditing = [...ciJobs()].filter(([, body]) => body.includes('pnpm audit ')).map(([id]) => id);
  assert.deepEqual(auditing, ['audit']);
});

test('the shards of the integration suite are all there', () => {
  const shards = /^ {8}shard: \[(.+)\]$/m.exec(ciJobs().get('pg-integration') ?? '')?.[1]?.split(', ') ?? [];
  assert.ok(shards.length > 0);
  assert.deepEqual(shards, shards.map((_, i) => `${i + 1}/${shards.length}`));
  assert.ok(commandsOf('pg-integration').includes('pnpm test:integration --shard=${{ matrix.shard }}'));
});

test('every job has a time limit', () => {
  for (const [id, body] of ciJobs()) assert.match(body, /^ {4}timeout-minutes: \d+$/m, id);
});

function changesOutputs() {
  const body = ciJobs().get('changes') ?? '';
  const block = /\n {4}outputs:\n((?: {6}.+\n)+)/.exec(`\n${body}`)?.[1] ?? '';
  return [...block.matchAll(/^ {6}([a-z0-9_]+):/gm)].map((m) => m[1]).sort();
}

test('a change to CI itself runs everything without asking the classifier', () => {
  const run = stepRun('changes', 'Classify changed files').join('\n');
  assert.match(run, /-- \.github\/workflows scripts\/ci/);
  const written = Object.fromEntries([...run.matchAll(/^ *echo '?([a-z0-9_]+)=(.*?)'?$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(written, outputsOf(everything('')));
  assert.deepEqual(Object.keys(written).sort(), changesOutputs());
});

test('only a pull request is narrowed: pushes, tags, dispatch and merge queues run everything', () => {
  const at = (env) => findBase('.', env, []);
  assert.equal(at({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }), null);
  assert.equal(at({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.0.0' }), null);
  assert.equal(at({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }), null);
  assert.equal(at({ GITHUB_EVENT_NAME: 'merge_group', GITHUB_REF: 'refs/heads/gh-readonly-queue/main/x' }), null);
  assert.equal(at({}), null);
});
