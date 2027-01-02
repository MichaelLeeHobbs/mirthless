# What CI runs

`.github/workflows/ci.yml` runs on every pull request to `main` and every push to `main`. On a pull request, its first job, `changes`, looks at which files changed and picks the jobs the change needs. The rules live in one script, [`scripts/ci/classify-changes.mjs`](../../scripts/ci/classify-changes.mjs), with table tests beside it that `pnpm gate` runs (`pnpm test:ci`). Why it works this way: D-288 in [`DECISIONS.md`](../progress/DECISIONS.md), and [D-702](../progress/decisions/D-702.md).

| Job | What it runs |
|---|---|
| `lint` | Build, lint and the tests of the CI scripts |
| `audit` | `pnpm audit` of what production installs |
| `unit (server)`, `unit (web)`, `unit (other)` | Unit tests with each package's coverage minimums. `other` is every package but those two |
| `pg-integration (1/3)`, `(2/3)`, `(3/3)` | The server's integration suite, a third of its files in each, on a Postgres of its own |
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

Inside the gate, build and lint always cover the whole repository. Lint runs ESLint and then `pnpm typecheck:tests`, which type-checks what the build leaves out: each package's tests, Vite and Vitest configs (its `tsconfig.test.json`) and `e2e/` (#242, D-305). Only the unit tests narrow, to the changed packages and the packages that depend on them, and a group with none of those has no job. A package is never split over two jobs, because its coverage minimums are for the whole of it. In `unit (other)` one package runs after the other, because each suite starts about as many workers as the machine has cores (D-540).

The integration suite runs its files one at a time against one database, so it is split by file: `vitest --shard` gives each file to one shard, by a hash of its path. `classify-changes.test.mjs` checks that no shard is missing from the workflow. To run one as CI does: `pnpm test:integration --shard=2/3`.

These run everything, whatever changed:

- every push to `main`: nobody waits on it, it catches what two green pull requests break together, and a force push can't hide the commits it replaced,
- a version tag (`docker-build.yml` calls `ci.yml` before it publishes images),
- an empty diff, or one the classifier cannot compute (no merge base, a script error).

The `audit` job runs beside the gate, whenever that does. Dependency changes move `pnpm-lock.yaml`, so they run everything, the audit included. A docs-only or e2e-only pull request skips both; the next push to `main` runs them.

## What a run costs

The wall clock runs from `changes` starting to `ci-ok` finishing, on GitHub's runners.

| Change | Measured | Jobs that ran | Wall clock |
|---|---|---|---|
| Docs only ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43784518184)) | 2026-11-16, before the split | docs 32s | 46s |
| Web only ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43784090750)) | 2026-11-16, before the split | gate with web tests in one job 1m21s, e2e 2m49s, docs 30s | 3m02s |
| Everything: a connectors, engine or core change, CI files, root config, a push to `main` ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/53215316786/attempts/1), [the same again](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/53215316786/attempts/2)) | 2027-01-01, after the split | e2e 6m37s and 6m28s; pg-integration 6m27s and 5m29s, 6m07s and 5m53s, 3m48s and 4m29s; unit: web 3m38s and 4m47s, other 3m27s and 4m18s, server 2m23s and 2m24s; connector-integration 2m47s and 2m49s; lint 1m57s and 1m41s | 6m53s and 7m03s |
| Everything ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/53212427939)) | 2027-01-01, before the split, the same code | gate with the Postgres suite in one job 22m10s, e2e 6m03s, connector-integration 2m46s | 22m24s |
| Everything ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43783845444)) | 2026-11-16, before the split | gate with the Postgres suite in one job 2m22s, e2e 3m06s, connector-integration 1m09s | 3m29s |

The `audit` job came after these runs. It takes about 10 s.

e2e is the longest job, with the longest `pg-integration` shard close behind. GitHub's runners come in faster and slower ones, so the same tests took up to a third longer in one of these two rounds than in the other. Since #182 every spec checks its result instead of sleeping, which took the Playwright step from 1m59s to about 2m24s in November 2026 ([run](https://github.com/MichaelLeeHobbs/mirthless/actions/runs/43798945084/job/133074235512)). Of its 480 s of summed test time then, about 200 s was each test logging in through the UI.

The specs run with `prefers-reduced-motion`, under which the theme opens menus and dialogs at once, so no step meets one that still moves (D-562). A check of an animation itself has to ask for `reducedMotion: 'no-preference'`.

Playwright is held at 1.65.x, because the Chrome that comes with 1.66 and later now and then stops answering in the script editor (D-566). Dependabot offers no later one; #797 says how to tell when a newer one is safe. After a change of version, run `npx playwright install chromium` once on your own machine.

## When the audit fails

`audit` fails on a high or critical advisory in a package that production installs. An advisory can be published at any time, and from then on the job fails on every branch, whatever the branch changed. On 2027-01-01 four for `ws` failed three Dependabot pull requests for test images, and looked like a fault of the images, because the audit was a step of the gate job then. Fix it once, on a branch of its own, and update the others from `main` after that: a re-run alone tests the old merge.

1. `pnpm audit --prod --audit-level high` names the package, the fixed version and what pulls it in (`pnpm why -r <package>`).
2. Nobody in the workspace depends on it directly: `pnpm update -r <package>` takes the newest version that the ranges allow and that is at least three days old (`minimumReleaseAge` in `pnpm-workspace.yaml`). When an override holds the package, raise its floor to the fixed version in the same change.
3. The ranges do not allow the fix: update the package that pulls it in. Only when no version of that one does, add an override with its reason.
4. The fix is younger than three days: wait for it. One that cannot wait goes in `minimumReleaseAgeExclude`, as D-404 says; the release age stays.

Dependabot often cannot do step 2 itself. It asks for the newest version that is old enough, its own install ignores the release age and takes the newest of all, and it gives up because the two differ: `pnpm resolved minimatch to 11.0.31, above the requested 11.0.28`. So an alert for a package that had a release in the last three days gets no pull request, and its job under Insights, Dependency graph, Dependabot shows that line. Do step 2 by hand.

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

A new push to a pull request cancels the round of the push before it, so `ci-ok` is red on that older commit. Re-running an older round of a pull request does the same the other way round: it joins the same group and cancels the current round, so re-run the newest one only. Rounds on `main` and on a tag are never cancelled.

Each job also has a time limit (`timeout-minutes`): three times what it takes, rounded up to the next five minutes. A job that reaches it ends, and `ci-ok` is red.

## Checking a diff locally

```bash
node scripts/ci/classify-changes.mjs origin/main
```

prints the jobs a diff from `origin/main` to `HEAD` would run, with the reason when it chose everything.

## Adding a job

Add it with its `changes` output to `JOB_OUTPUT` in the classifier, add it to `ci-ok`'s `needs`, and give it an `if:` on that output and a `timeout-minutes`. `classify-changes.test.mjs` fails until all four are there.

The account runs about 20 jobs at once, for all pull requests together, and a round that runs everything takes 10 of them.
