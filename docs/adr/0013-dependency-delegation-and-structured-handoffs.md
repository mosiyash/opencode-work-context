# ADR-0013: Dependency delegation and structured handoffs

- Status: Accepted
- Date: 2026-12-01
- Deciders: OpenCode

## Context

Stage `depends_on` metadata originally served only as a lifecycle gate. It could
block start, resume, and finish, but an active stage could not atomically
delegate work, existing stages could not safely change graph edges, and a
dependency result did not reach an already-active dependent session. Agents had
to reconstruct outcomes from stage files or conversation history.

Dependency communication must preserve explicit lifecycle control. A dirty
worktree, commit, checklist entry, comment, or free-text stage reference is not
a formal dependency and does not prove delegated work is ready. Delivery must
also remain targeted: the global attention channel is a user-notification
facility, not an agent-message broadcast bus.

## Decision

Keep the canonical graph direction unchanged: a dependent stage stores source
stage IDs in `depends_on`. `stage delegate` atomically creates one planned
working stage with a bounded delegation contract and adds its ID to the active
delegator's dependencies. Dedicated add and remove operations mutate one edge
under the repository write lock, reject Planning-stage dependencies, missing or
cancelled sources, terminal dependents, duplicates, self-edges, and direct or
indirect cycles, and regenerate projections only after validation succeeds.

The delegator remains active after adding an unsatisfied dependency. The edge
may make it derived-blocked, but Work Context does not suspend or close its
session. Only `completed` and `archived` retain their existing lifecycle meaning
as satisfied dependency states.

Store append-only versioned records in
`.work-context/<workspace>/dependency-handoffs.json`. The ledger is bounded to
500 records and 512 KiB. Before either bound prevents a lifecycle record, the
oldest non-current records are replaced transactionally by a content-digest
summary containing their identity/time range, count, and digest. The latest
handoff for every source is preserved while accepting optional intermediate
data. A required lifecycle record may summarize older current records when that
is necessary to preserve finish and recovery availability. A handoff records an intermediate or final kind,
source, direct targets, a concise outcome, explicitly validated committed
candidate or ancestor-commit evidence, bounded verification and blockers,
actor, source session, timestamp, and deterministic ledger identity. Status
records capture satisfied-boundary changes caused by archive, reopen, and
restore. Existing workspaces without a ledger remain valid.

Publishing an intermediate handoff requires the active source-stage session and
never changes lifecycle. Explicit stage finish writes the final result, closes
the source session, marks it completed, and appends exactly one final handoff in
the same repository transaction. A later result correction does not rewrite the
historical handoff. When a result is longer than the handoff bound, finish must
receive a separate concise handoff outcome.

Every dependency edge has a monotonically increasing generation. Handoffs and
status records capture the target edge generation, so removing and later
re-adding the same source/target pair cannot resurrect stale context or pending
delivery.

Current direct dependency summaries and up to 20 latest handoffs appear in
resume and read-only snapshots. Removing an edge excludes its records from
current context and pending delivery. Its bounded audit trail remains until an
older range is compacted into a digest summary. No global
acknowledgement is required: active-session delivery uses a local per-native-
session cursor, while later sessions consume the durable resume/sidebar
fallback. Handoff text is supplied by another stage in the same trusted
workspace. The system notice JSON-quotes free text and labels it as data, but it
does not establish a security boundary between mutually untrusted agents.

Reuse the existing pre-model-request system-transform transport. It verifies an
unambiguous active native-session association, filters records to current direct
dependencies created during that session, writes the local delivery cursor
before returning text, and fails closed on malformed or split-brain state. The
notice identifies the handoff or status change and explicitly forbids automatic
execution or lifecycle mutation. It does not submit a user prompt or agent turn.

## Consequences

- Active stages can delegate independent work without leaving a partial stage or
  edge after failure.
- Existing stages can adopt or retire formal dependencies without inferring
  relationships from prose.
- Intermediate and final outcomes reach the correct active dependent promptly
  and remain available after restart or later resume.
- Delivery success does not control dependency satisfaction; canonical lifecycle
  remains authoritative.
- Current handoffs are immutable; bounded historical ranges may be compacted
  into content-digest summaries so ledger exhaustion cannot block finish or
  recovery. Local delivery cursors are operational state and are not published.
- Stage relations and handoff evidence remain traceability, never file, hunk,
  candidate, or commit ownership.

## Alternatives considered

### Compose stage creation and dependency addition

Rejected because two public mutations could leave a partial stage or missing
edge after interruption or validation failure.

### Store handoffs in prompts, comments, or execution ledgers

Rejected because those stores have different contracts and would either infer
formal relationships from prose or mutate the dependent stage's local work
checkpoint.

### Broadcast through the attention channel

Rejected because attention is ephemeral user-facing state with a
single-consumer design, not durable targeted agent context.

### Rewrite final handoffs after result correction

Rejected because already-delivered historical facts must not change silently.
Corrections remain visible in the authoritative stage result and can be
published as a new intermediate handoff only after explicitly reopening the
stage.
