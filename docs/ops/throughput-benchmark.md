# Throughput Benchmark & Baseline

`scripts/bench-throughput.mjs` drives real HL7v2 messages through the **actual engine
pipeline** (`@galvanigraph/engine` `MessageProcessor` + `ProcessSandboxExecutor`) and reports
sustained throughput (messages/sec) and per-message latency percentiles. It is the first
concrete answer to the ROADMAP's long-standing "throughput: untested".

## Running it

Build first (the script imports the built engine dist):

```bash
pnpm build      # or: pnpm --filter @galvanigraph/engine build

# In-memory pipeline (no DB, no network) — runs anywhere:
pnpm bench:throughput                                   # 5000 msgs, sandbox on
node scripts/bench-throughput.mjs --messages 20000 --concurrency 32
node scripts/bench-throughput.mjs --no-sandbox          # pipeline without scripts

# End-to-end against your dev Postgres (persists rows):
node scripts/bench-throughput.mjs --db --messages 2000
```

Flags: `--messages N` (default 5000), `--concurrency C` (default 16), `--warmup W`
(default 250), `--no-sandbox` (skip the per-message filter script), `--db` (use the real
Postgres `MessageService` store; reads `DATABASE_URL` from `.env`; requires
`pnpm --filter @galvanigraph/server build`).

What each message does: create message + source connector + raw/source-map content →
validate inbound HL7v2 → (optional) run a sandbox filter → route to one cheap destination
→ persist SENT content → finalize. `--db` mode performs the real inserts; the default
in-memory mode exercises everything except the DB and network.

## Baseline (initial)

Measured on a developer workstation (Node 24, single process, in-memory store). These are
**relative, machine-dependent** numbers — reproduce on your own hardware for a meaningful
figure; treat them as an order-of-magnitude baseline, not a spec.

| Configuration | Throughput | p50 | p95 | p99 |
|---------------|-----------:|----:|----:|----:|
| Pipeline **without** sandbox scripts (`--no-sandbox`) | **~23,000 msgs/sec** | 0.57 ms | 1.15 ms | 2.3 ms |
| Pipeline **with** one sandbox filter/transformer per message (default) | **~500 msgs/sec** | ~30–55 ms | ~60–85 ms | ~90–120 ms |

Command for the headline numbers:

```bash
node scripts/bench-throughput.mjs --messages 5000 --concurrency 16            # ~500/s
node scripts/bench-throughput.mjs --messages 5000 --concurrency 16 --no-sandbox  # ~23k/s
```

### With scripts in processes of their own (2026-12-23)

Scripts run in child processes of the server since #348. Measured on one GitHub runner with 4 cores, Node 24, in-memory store, one filter script per message, 5,000 messages: five runs of each, in turns with the commit before it. The table has the medians.

| Messages at a time | | Throughput | p50 | p95 | p99 |
|---|---|-----------:|----:|----:|----:|
| 1 | before | 851 msgs/sec | 1.08 ms | 1.29 ms | 1.58 ms |
| 1 | with processes | 695 msgs/sec | 1.30 ms | 1.62 ms | 6.09 ms |
| 16 | before | 865 msgs/sec | 17.0 ms | 29.7 ms | 51.7 ms |
| 16 | with processes | 1,265 msgs/sec | 10.8 ms | 21.6 ms | 27.0 ms |

A script costs about 0.2 ms more for its way to a process and back. Scripts of several messages run at the same time, which gives more than that back.

On the same runner, two soaks of 3 minutes each way at 100 msg/s with Postgres: the acknowledgement p50 was 23 to 24 ms before and 18 to 20 ms with processes.

### What the baseline tells us

The points below are from the initial baseline, when scripts ran one at a time in the server.


- **The `node:vm` sandbox dominates cost.** A single script execution per message drops
  throughput ~40x (from ~23k to ~500 msgs/sec) and adds tens of milliseconds of latency —
  the pipeline itself is not the bottleneck, per-message VM context creation is. Channels
  with **no** filters/transformers are dramatically faster than channels that run scripts.
  This is the primary throughput lever today, and a natural target for optimization
  (context reuse / pooling) — see the ROADMAP.
- **The non-script pipeline is fast** (~23k msgs/sec in-process), so serialization,
  routing, and the store-interface calls are cheap relative to scripting and (in `--db`
  mode) Postgres persistence.
- Add `--db` to fold in real Postgres write cost, which will lower the numbers further and
  is the most realistic end-to-end figure for a given deployment.

Re-run after any pipeline/sandbox change to catch regressions, and record updated numbers
here.
