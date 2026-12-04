# ADR-0007: Stage-local execution ledger

- Status: Accepted
- Date: 2026-11-17
- Deciders: OpenCode

## Context

Long-running stages accumulate scope changes, completed work, decisions,
blockers, and verification obligations across context compaction, process
termination, handoff, and resume. The original stage prompt is the durable work
contract, but rewriting it would erase that contract. Session summaries record
historical stopping points, final results describe completed work, and workspace
knowledge is intentionally shared with every stage.

None of those stores is a suitable mutable operational checkpoint for one
stage. Reconstructing such state from conversation history or background LLM
summaries is nondeterministic and cannot provide safe concurrent updates.

## Decision

Store optional canonical JSON at
`.work-context/<workspace>/stages/<stage>.execution.json`. Its bounded schema has
six sections: `scope`, `completed`, `remaining`, `decisions`, `blockers`, and
`verification`. Metadata records the workspace, stage, revision, timestamps, and
last actor. Existing stages without this file remain valid and are never
migrated or rewritten merely by reading or resuming.

Schema 1 records retain those string arrays. Schema 2 records store each section
as stable `{ id, text }` items. Schema 3 adds an optional `details` field to
those structured items. `text` remains the compact checklist label; `details`
holds self-contained intent, constraints, references, and completion guidance.
All schemas present compatible string arrays to existing consumers alongside
structured `items`, `current`, and `queued` read data. Legacy identifiers are
derived deterministically for reads and are persisted as stable schema 2
identifiers only after a mutation. This avoids an eager migration while allowing
agents to identify the Current item without relying on its text.

Schema 2 remains readable and is not rewritten on read. A mutation writes
schema 3 only when an item has details; a schema 3 record remains schema 3 even
if a later edit clears its final detail. This version boundary is required
because canonical record validation rejects unknown item keys. String-only
replacement and update compatibility paths preserve an existing item's details
when they retain that item's identity.

Structured replacements and updates address items by ID. They can retain an ID
while rewording text or editing details and can represent duplicate text safely.
An edit may set `details` to a normalized string or to `null` to clear it.
Compatibility
string updates retain schema 1 normalization and exact-text behavior; they are
rejected when duplicate text makes identity ambiguous. A schema 1 mutation that
cannot fit after adding identity metadata fails with `EXECUTION_LIMIT_EXCEEDED`
without changing the legacy record.

Expose separate structured read, replace, and incremental update operations.
Replace supplies the complete logical state. Incremental update atomically adds
and removes exact text items for compatibility. `complete_current` atomically
moves only the first remaining item to completed and promotes the next queued
item without an intermediate invalid state. Mutations require ownership of the
active stage session and the revision returned by the latest read.
Compare-and-swap failures return a stable conflict instead of discarding newer
state. Existing storage locks, transaction journals, snapshots, and atomic
writes protect the canonical file.

Item text is trimmed. Compatibility strings are deduplicated and cannot overlap
between Completed and Remaining. Structured items may share text but have
globally unique IDs. Each section is limited to 50 items, the complete state to
200 items and 32,768 serialized bytes, each item text to 500 characters, and
each optional details field to 4,000 characters.
These bounds keep resume context concise and prevent append-only growth.
Replacement is the explicit compaction mechanism.

Resume injects an existing ledger only into that stage's presentation and
context and instructs the agent to treat it as the current operational
checkpoint. It explicitly presents Current details when present, while keeping
Queued labels compact. Updates are expected after meaningful scope changes, important
decisions, substantial work units, blocker discovery, verification changes, and
before handoff, not after trivial edits.

The ledger also records an explicitly accepted narrowing without rewriting the
original stage prompt. The accepted current outcome and non-goals belong in
`scope` and `decisions`; a confirmed full-scope choice belongs in `decisions`.
Confirmed outcomes that remain necessary but are deferred are represented as
separate planned stages, not free-form follow-up text. Rejected or speculative
work is not converted into stages.

Scope narrowing is an agent-level semantic decision flow rather than a storage
heuristic or lifecycle gate. Cross-layer work may remain one coherent vertical
slice. When several independently deliverable outcomes make full versus minimal
scope a material product or architecture decision, the agent asks one focused
question before application-code changes. Sequential stage creation is not
batch-atomic; partial persistence must be reported and completed or explicitly
waived before implementation starts.

The first Remaining item is Current and later Remaining items are Queued. Resume
names both categories explicitly. Agents work only on Current by default and do
not combine Queued items into the same change set unless the user explicitly
requests batching. Read-only checklist consumers render those structured fields
and use stable item IDs for option identity, rather than deriving identity from
item text.

For non-Planning working stages in startup mode with effective `per_item` commit
mode, the optional-storage compatibility rule does not make checklist-driven
work optional. A missing or empty ledger is a setup state: the agent must create
Current before implementation begins. Native OpenCode Todos are presentation
state only and cannot substitute for this canonical ledger. Current advancement
is additionally subject to the publication receipt contract in ADR-0011.

Checklist state does not control lifecycle. Stage finish remains explicit and
returns warnings for remaining work, blockers, and pending verification. It
preserves the final ledger as a read-only historical record. Reopening the stage
makes the same record mutable again under a new active session and revisioned
updates.

The read-only TUI presents a concise progress summary and an optional checklist
dialog. The dialog separates Current, Queued, Completed, Blockers, Verification,
Scope, and Decisions without implying that completing a checklist controls the
stage lifecycle. Selecting an item with details opens a read-only detail view;
the sidebar and checklist list retain compact labels. Dialog options keep this
guidance in plugin-private metadata rather than the host's reserved `details`
field, so long guidance cannot consume the label row as a one-character-wide
column.

## Consequences

- Operational progress survives restart, compaction, handoff, and resume.
- Original prompts, workspace knowledge, session summaries, and results retain
  distinct meanings.
- Stale writers cannot silently overwrite newer state.
- Legacy workspaces remain compatible without migration.
- Explicit replacement is required to compact stale completed items.
- The JSON record is canonical state owned by structured operations, not a
  user-editable projection.

## Alternatives considered

### Put execution state in workspace knowledge

Rejected because knowledge is durable cross-stage context and is injected into
every stage.

### Rewrite the stage prompt or result

Rejected because the prompt is the original contract and the result is a
completion record, not mutable work-in-progress state.

### Append execution details to session events

Rejected because session summaries are historical and append-only replay would
grow without a clear bounded current-state representation.

### Infer state from conversation history

Rejected because history may be compacted or unavailable and free-form
summarization cannot provide deterministic validation or concurrency control.
