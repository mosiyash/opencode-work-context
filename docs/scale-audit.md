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

## Residual hot paths

The operation-local read scope removes repeated safety scans and repeated event
parsing while a snapshot is assembled. The following costs remain:

1. `readWorkContextSnapshot` lists all workspaces and calls `listStages` for
   every workspace, but all of those reads share one safety scan.
2. Standalone `listWorkspaces`, `listStages`, and session reads still verify the
   complete storage tree for symlinks on every operation.
3. `readStagesSnapshot` still loads every canonical stage, validates the complete
   dependency graph, and repeatedly reduces the one scoped session-event
   generation for stage-specific fields. Dependency context rereads and filters
   the handoff ledger for each visible dependent stage; that ledger remains
   bounded to 500 records and 512 KiB.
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

## Implemented optimization boundary

The implemented compatible optimization is an operation-local read scope
for the two snapshot entry points. It is an internal snapshot-assembly boundary,
not a general extension point or a process-wide filesystem capability sandbox:

1. Verify storage symlink safety once at the start of one synchronous snapshot
   and reuse that successful verification for nested reads in the same scope.
2. Parse and validate the session event stream once per scope and reuse the
   immutable in-memory result while that snapshot is assembled.
3. End the scope before returning, including error paths. The next poll, tool
   call, or switcher open starts a fresh scope and re-reads storage.
4. Preserve standalone `listWorkspaces`, `listStages`, and `readEvents`
   behavior outside a scope, including their existing safety checks.

This boundary directly targets the superlinear many-small-workspace result
without changing canonical files, public result shapes, stage identifiers,
workspace-mode semantics, or cross-process freshness between operations. It is
also shared by standard and startup workspaces; startup mode does not acquire a
different persistence contract or a recommendation to split one product.

The scope may use request-local memoization only for data that is immutable
during the synchronous operation. It must not become a process-global cache,
watcher-driven cache, persisted summary index, or time-based freshness policy.
Those alternatives introduce invalidation and recovery contracts that are not
necessary for the measured bottleneck.

The implementation enforces these isolation invariants:

- The scope is private to one `FileStorage` instance and one synchronous,
  read-only snapshot callback. Returning a promise is invalid.
- Nested reads in that callback may reuse the same scope, but nested scope
  creation is rejected and scope state is never shared across instances.
- Scope state is cleared in `finally` after success and every failure.
- Transactions, recovery, snapshots used for rollback, and storage-aware
  mutation paths on that instance remain outside read scopes and always perform
  their existing safety checks.
- A cached event generation is internally immutable or defensively copied so a
  nested consumer cannot alter later session-derived fields.
- The event cache provides internal consistency for one result only. It does
  not turn independently read workspace, stage, candidate, delivery,
  capability, or handoff files into a point-in-time filesystem snapshot.

The supported storage mutation model is also explicit. Work Context writers
use the repository-local lock and atomic replacement and never create
symlinks. Concurrent direct filesystem mutation by an external process is
unsupported; the existing path-based scan/read sequence is already not an
adversarial TOCTOU boundary. Under that same supported model, one scan at scope
entry preserves the symlink policy. A regression test must introduce a symlink
before scope entry and confirm rejection. If protection against hostile
post-scan path substitution becomes a requirement, it needs a race-resistant
descriptor or locking design rather than memoization.

The same restriction applies to callback code: it must not invoke raw
filesystem helpers such as `atomicWrite` or `withLock`, or open another storage
instance to mutate the same root. Those primitives cannot observe private
instance scope state. The same-instance guards are defensive checks for the
structured and storage-aware writers used by Work Context; they do not replace
the read-only callback contract or claim process-wide coordination.

The baseline benchmark strongly indicates that repeated whole-tree scans
dominate the many-small workload. Its many-small fixture has no session events,
so event memoization is selected for deterministic session-field consistency
and to remove obvious duplicate parsing, not claimed as an independently
measured latency bottleneck.

## Post-change behavior and regression thresholds

On the same Linux host used for the baseline, the 100-workspace snapshot warm
median decreased from about 382.3 ms to 18.8 ms with unchanged serialized result
bytes. This comparison is evidence for the selected boundary, not a portable
performance guarantee.

`test/read-scope-scale.test.js` protects the contract and uses deliberately
generous, fixture-specific thresholds to detect algorithmic regressions rather
than small host timing differences. Response thresholds describe these fixed
fixtures, not maximum production snapshot sizes:

| Workload | Assertion |
| --- | --- |
| 100 standard workspaces | Warm snapshot median below 250 ms and at most 35% of the scan-amplified read path; response below 60,000 bytes |
| Canonical 99-stage startup workspace | Warm stages-snapshot median below 250 ms; response below 40,000 bytes |
| Bounded execution ledger | Compatibility read model no larger than twice the canonical record |
| Normalized 1000-stage model | Warm dependency-render median below 100 ms; output below 60,000 bytes |

The regression suite also verifies rejection of a symlink present before scope
entry, synchronous-only and non-nested scope lifetime, cleanup after failures,
mutation exclusion across exported stores and storage-aware primitives,
defensive event ownership, fresh events between scopes, one safety traversal
per scope, mixed canonical status and dependency shapes, and numeric rendering
through stage 1000. The normalized large-stage checks do not expand canonical
storage support beyond 99 stages.

### Deferred by evidence or contract

- Compact execution mutation results and lazy execution details remain useful
  response-size candidates, but the current read model is bounded and its
  measured expansion is secondary to snapshot traversal.
- Handoff-ledger memoization, active-frontier summaries, and readiness indexes
  are deferred until a benchmark demonstrates that they dominate after the
  operation-local scan fix.
- Incremental filesystem invalidation and persisted summary indexes are
  deferred because they add cache-coherency and recovery behavior.
- Physical directory reshaping, archive migration, authoritative storage
  changes, and mode-specific persistence remain ADR-requiring architecture.
- Three-digit and larger canonical stage IDs require a separate compatibility
  and migration decision across every stage-bearing artifact.

## Proposed architectural follow-up

If a product needs more than 99 canonical stages in one workspace, propose an
ADR before implementation. The ADR should decide at least:

- whether canonical identifiers become variable-width numeric strings or use a
  new opaque format;
- how filenames, dependencies, sessions, handoffs, candidates, research,
  publication records, and existing two-digit projections are migrated or read
  compatibly;
- whether mixed old/new repositories are supported and how rollback works;
- which creation, ordering, range-rendering, package, and upgrade checks prove
  compatibility.

This is a proposal trigger and decision outline, not an accepted architecture.
Persistent summary indexes, incremental invalidation, physical archive
reshaping, and mode-specific persistence should remain separate ADR candidates
and require new evidence after the operation-local optimization.

## Residual audit limits

- The benchmark does not assert machine-specific latency thresholds.
- The regression thresholds are broad guards for algorithmic regressions, not
  service-level objectives or promises for every filesystem and host.
- It measures warm reads, not fixture construction or mutation transaction
  snapshots.
- The handoff fixture preserves generation-aware dependency traversal and
  intermediate records but does not fill bounded history to its compaction
  limit.
- Production optimization decisions remain separate from this baseline audit.
