# What CI runs

`.github/workflows/ci.yml` runs on every pull request to `main` and every push to `main`. On a pull request, its first job, `changes`, looks at which files changed and picks the jobs the change needs. The rules live in one script, [`scripts/ci/classify-changes.mjs`](../../scripts/ci/classify-changes.mjs), with table tests beside it that `pnpm gate` runs (`pnpm test:ci`). Why it works this way: D-288 in [`DECISIONS.md`](../progress/DECISIONS.md), and [D-702](../progress/decisions/D-702.md).

| Job | What it runs |
|---|---|
| `lint` | Build, lint, the tests of the CI scripts and `pnpm audit` |
| `unit (server)`, `unit (web)`, `unit (other)` | Unit tests with each package's coverage minimums. `other` is every package but those two |
| `pg-integration (1)`, `(2)`, `(3)` | The server's integration suite, a third of its files in each, on a Postgres of its own |
| `connector-integration` | The connector suites against real brokers and servers |
| `e2e` | The Playwright specs |
| `docs` | The unit tests that read a changed doc |

All of them start at the same time, and a round takes as long as its slowest job (D-702). Below, "gate" means `lint` and `unit`, which together run what `pnpm gate` does.

A pull request is compared with its merge base on `main`.

| Changed | Jobs |
|---|---|
| `packages/web` | Gate (web tests), e2e |
| `packages/server` | Gate (server tests), Postgres integration, e2e |
| `packages/connectors` | Gate (connectors and server tests), connector integration, Postgres integration, e2e |
| `packages/engine`, `core-util`, `core-models` | Gate (the package and everything that depends on it), both integration lanes, e2e |
| `e2e/**`, `playwright.*` | e2e, which lints and type-checks `e2e/` before it runs the specs, since the gate's lint doesn't run |
| `docs/**`, top-level `*.md`, `.claude/**`, `.github/ISSUE_TEMPLATE/**`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/dependabot.yml`, `LICENSE` | `docs`: the unit tests whose source names a changed file, such as the guards on `docs/user/connector-reference.md`. Nothing else. |
| `.github/workflows/**`, `scripts/ci/**` | Everything, decided in the workflow without running the classifier, so a pull request that breaks the classifier still runs its tests |
| Anything else: root `package.json`, `pnpm-lock.yaml`, `tsconfig*`, `eslint.config.js`, `docker/**`, `scripts/**`, a path with no rule | Everything |

The server's docs guards that read the repository through `readRepoFile` (connector reference, access control, capabilities) run in the `docs` job on every change whose gate doesn't already run the server's tests. The capabilities page cites proof tests across the repo, so deleting a cited web test or e2e spec must still fail CI. Another guard, `backup-commands.test.ts`, also runs the documented backup, check, repair and restore commands against a throwaway Postgres container (#361). That part runs only on GitHub Actions, or with `BACKUP_DOCS_DOCKER=1`.

A package's jobs come from the workspace dependency graph: a job runs when a package it exercises, or one of that package's dependencies, changed. Connector integration exercises connectors; the Postgres lane, server; e2e, server and web.

Inside the gate, build, lint and `pnpm audit` always cover the whole repository. Lint runs ESLint and then `pnpm typecheck:tests`, which type-checks what the build leaves out: each package's tests, Vite and Vitest configs (its `tsconfig.test.json`) and `e2e/` (#242, D-305). Only the unit tests narrow, to the changed packages and the packages that depend on them, and a group with none of those has no job. A package is never split over two jobs, because its coverage minimums are for the whole of it. In `unit (other)` one package runs after the other, because each suite starts about as many workers as the machine has cores (D-540).

The integration suite runs its files one at a time against one database, so it is split by file: `vitest --shard` gives each file to one shard, by a hash of its path. `classify-changes.test.mjs` checks that no shard is missing from the workflow. To run one as CI does: `pnpm test:integration --shard=2/3`.

These run everything, whatever changed:

- every push to `main`: nobody waits on it, it catches what two green pull requests break together, and a force push can't hide the commits it replaced,
- a version tag (`docker-build.yml` calls `ci.yml` before it publishes images),
- an empty diff, or one the classifier cannot compute (no merge base, a script error).

Dependency changes move `pnpm-lock.yaml`, so they run everything, `pnpm audit` included. A docs-only or e2e-only pull request skips `lint` and with it the audit; the next push to `main` runs it.

## What a run costs

Measured on GitHub's runners on 2026-11-16, after #177 (job selection) and #181 (4 Playwright workers). The wall clock runs from `changes` starting to `ci-ok` finishing. Before both, every change ran every job and took 7m21s, with e2e alone at 7m20s.

| Change | Jobs that ran | Wall clock |
|---|---|---|
| Docs only ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43784518184)) | docs 32s | 46s |
| Web only ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43784090750)) | gate with web tests 1m21s, e2e 2m49s, docs 30s | 3m02s |
| Everything: a connectors, engine or core change, CI files, root config, a push to `main` ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43783845444)) | gate 2m22s, e2e 3m06s, connector integration 1m09s | 3m29s |

e2e is the longest job whenever it runs. Since #182 every spec checks its result instead of sleeping, so the Playwright step takes about 2m24s rather than 1m59s ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43798945084/job/133074235512)). Of 480 s of summed test time, about 200 s is each test logging in through the UI.

The specs run with `prefers-reduced-motion`, under which the theme opens menus and dialogs at once, so no step meets one that still moves (D-562). A check of an animation itself has to ask for `reducedMotion: 'no-preference'`.

Playwright is held at 1.65.x, because the Chrome that comes with 1.66 and later now and then stops answering in the script editor (D-566). Dependabot offers no later one; #797 says how to tell when a newer one is safe. After a change of version, run `npx playwright install chromium` once on your own machine.

## When a browser test fails

The `e2e` job uploads `test-results/` as the artifact `e2e-test-results`, kept for 14 days. For each failed test it has `error-context.md`, with the error and what was on the page at the end, and `trace.zip`, every step with the page as it was, the console and the requests. A failed test is not run again (`retries: 0`), so besides the job's log this is all there is to read (#773):

```bash
gh run download <run id> -n e2e-test-results -D tmp/e2e
pnpm exec playwright show-trace tmp/e2e/<test folder>/trace.zip
```

The repository is public, and so is the artifact. A trace holds what the specs type and what the server answers, passwords and tokens included. All of it is made by the job itself on a database that goes with it, so a spec must never use a real secret.

The trace has no screenshots, only the page's own content at each step. Playwright records every test and throws the trace away when it passes, and with screenshots its step took 267 s rather than 179 s on average, over three jobs each ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/51305968794)). Without them there was no measurable cost.

## The required check

`ci-ok` needs every other job and runs even when they fail. It passes when each job that `changes` planned passed and each other one was skipped, and fails for anything else: a job that failed or was cancelled, and one that was skipped although it was planned ([`scripts/ci/check-results.mjs`](../../scripts/ci/check-results.mjs)). A skipped job never reports a status, so branch protection on `main` requires `ci-ok` alone, not the individual jobs. The check must come from the GitHub Actions app. A branch need not be up to date with `main` to merge; the full run on every push to `main` catches what two green pull requests break together. Force pushes to `main` and deleting it are blocked. Admins can still merge past a red `ci-ok`, for an emergency.

A new push to a pull request cancels the round of the push before it, so `ci-ok` is red on that older commit. Rounds on `main` and on a tag are never cancelled.

## Checking a diff locally

```bash
node scripts/ci/classify-changes.mjs origin/main
```

prints the jobs a diff from `origin/main` to `HEAD` would run, with the reason when it chose everything.

## Adding a job

Add it with its `changes` output to `JOB_OUTPUT` in the classifier, add it to `ci-ok`'s `needs`, and give it an `if:` on that output. `classify-changes.test.mjs` fails until all three agree.

The account runs about 20 jobs at once, for all pull requests together, and a round that runs everything takes 9 of them.
