# Scale audit

This audit covers the read paths used by workspace navigation, the stages TUI,
dependency rendering, and stage execution results. Run the reproducible local
benchmark with:

```sh
npm run benchmark:scale
```

Optional numeric arguments select smaller scales during development, for
example `npm run benchmark:scale -- 10 100`. The benchmark uses fixed metadata,
timestamps, identifiers, status ratios, dependency shapes, sessions, and
execution ledgers. It never reads another project.

## Workload models

- **Many small workspaces:** 10, 100, 500, and 1000 standard workspaces, each
  with Planning and one task-sized working stage. A 99-workspace reference is
  also included so the storage-backed startup ceiling is measured directly.
  This exercises the complete workspace-switcher snapshot.
- **One long-lived startup workspace:** a storage-backed fixture up to the
  current canonical limit of 99 stages. At 99 stages it has 88 archived stages,
  10 in-progress stages, one planned stage, ten active sessions, deterministic
  execution ledgers at revision 60, generation-aware intermediate handoffs,
  dependency depth up to four, and fan-in up to four.
- **Large normalized stage models:** 10, 100, 500, and 1000 stages for numeric
  ordering, range formatting, and dependency-tree rendering independently of
  the current persistence limit.

The benchmark reports warm median and maximum elapsed time plus serialized
result bytes. Timings are informational because filesystem caches and host
hardware vary; fixture shape and response bytes are deterministic audit inputs.

## Baseline measurements

One Linux run with Node.js 26.3.0 produced the following warm medians. These are
audit evidence, not portable pass/fail thresholds.

| Scale | Many-small snapshot | Snapshot bytes | Dependency render |
| ---: | ---: | ---: | ---: |
| 10 | 9.3 ms | 5,194 | 0.055 ms |
| 100 | 382.3 ms | 50,285 | 0.076 ms |
| 500 | 9,262.6 ms | 251,085 | 0.410 ms |
| 1000 | 74,676.2 ms | 502,086 | 0.483 ms |

The many-small snapshot grows much faster than its serialized result. This is
consistent with repeated complete-tree safety scans inside per-workspace stage
loads. In contrast, numeric range formatting and the bounded synthetic
dependency renderer remain sub-millisecond at 1000 stages on this run.

At 10 canonical startup stages, the stages snapshot measured 1.5 ms and 6,374
serialized bytes. The current execution fixture occupied 2,551 canonical bytes
and 4,365 bytes as the compatibility read model, a 1.71x expansion before tool
transport wrapping.

At the 99-stage canonical ceiling, 88 archived stages leave an 11-stage visible
frontier. The generation-aware stages snapshot measured 4.3 ms and 31,676
bytes. Its deliberately
large revision-60 execution ledger occupied 11,418 canonical bytes and 20,079
read-model bytes, a 1.76x expansion.

## Current hot paths

The audit identifies these current costs without changing production behavior:

1. `readWorkContextSnapshot` lists all workspaces and calls `listStages` for
   every workspace.
2. `listWorkspaces`, `listStages`, and session reads recursively verify the
   complete storage tree for symlinks. A workspace snapshot therefore repeats
   whole-tree traversal while loading each workspace.
3. `readStagesSnapshot` loads every canonical stage, validates the complete
   dependency graph, and rereads the complete session event stream. Dependency
   context rereads and filters the handoff ledger for each visible dependent
   stage.
4. TUI polling calls the complete stages snapshot path; generation checks can
   discard stale results only after their filesystem work has happened.
5. Execution reads load the complete bounded JSON record and return compatible
   text arrays, structured `items`, `current`, and `queued`. The benchmark
   reports canonical and read-model bytes to make this duplication visible.
6. Dependency-tree output intentionally repeats join nodes for each path, so
   rendering can grow faster than the number of unique stages for dense DAGs.

## Confirmed compatibility boundary

Canonical stage identifiers are currently exactly two digits. Validation,
filenames, sessions, dependencies, handoffs, candidates, research outcomes,
and publication records all rely on that contract, while stage creation
explicitly rejects a hundredth stage. Consequently, storage-backed startup
benchmarks above 99 stages are reported as unsupported instead of pretending
that an in-memory model exercises canonical reads.

Removing this ceiling is a cross-cutting persistence contract change, not a
benchmark-only fix. It requires an explicit design decision and migration or
compatibility analysis before implementation. The synthetic 100-, 500-, and
1000-stage models verify that renderer ordering and range formatting themselves
handle wider numeric identifiers, but they do not claim persistence support.

## Residual audit limits

- The benchmark does not assert machine-specific latency thresholds.
- It measures warm reads, not fixture construction or mutation transaction
  snapshots.
- The handoff fixture preserves generation-aware dependency traversal and
  intermediate records but does not fill bounded history to its compaction
  limit.
- Production optimization decisions remain separate from this baseline audit.
