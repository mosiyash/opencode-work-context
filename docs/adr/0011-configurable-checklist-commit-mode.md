# ADR-0011: Configurable checklist commit mode

- Status: Accepted; completion publication amended by ADR-0015
- Date: 2026-12-01
- Deciders: OpenCode

## Context

The stage execution ledger makes Current checklist work explicit, but a shared
worktree needs an equally explicit policy for when that work may be published.
Inferring commit permission from completion would couple durable checklist state
to Git side effects and could accidentally include unrelated changes.

## Decision

ADR-0015 supersedes the statements below that `complete_current` is always
ledger-only. The original work publication remains explicit and precedes
completion, while mandatory startup `per_item` completion now publishes a
second metadata-only commit for the resulting execution revision.

Workspace metadata may persist `commit_mode` as `manual` or `per_item`. New
workspaces persist `manual`; missing values in existing schema-1 records resolve
to `manual` without migration. Stage metadata may contain an optional
`commit_mode` override. The effective mode is the stage override when present,
otherwise the workspace value.

`per_item` is durable agent authorization, not an automatic Git action.
`complete_current` remains a ledger-only optimistic transaction. Resume context
and instructions expose the effective mode and source. In `per_item` mode, an
agent must define an explicit Current-item patch boundary, perform relevant
verification, and use the read-only effective-mode operation immediately before
each direct commit or candidate fallback. This is an agent-policy preflight, not
atomic Git enforcement. A safe direct commit must be created before completing
Current and must not include unrelated work. Direct commits use the existing
current-HEAD acknowledgement operation to record Current-bound publication;
committed exact candidates related only to the stage record it automatically.

For a non-Planning working stage where the workspace is in `startup` mode and
the effective commit mode is `per_item`, the checklist workflow is mandatory:

1. The stage must have a non-empty execution ledger before implementation work
   starts. Resume without Current directs the agent to create or repair the
   ledger instead of inspecting or modifying application code.
2. The agent works only on Current. Native OpenCode Todos may mirror the ledger
   for presentation, but never replace it or authorize work on Queued items.
3. After implementing Current, the agent records relevant verification, reads
   the effective commit mode again, and publishes one explicit coherent patch.
4. Publication records a durable local receipt bound to the workspace, stage,
   stable Current item ID, execution revision, and resulting commit SHA.
5. `complete_current` revalidates that receipt, commit reachability, effective
   mode, and execution identity before promoting the next item. Completion
   consumes the receipt, so one publication cannot satisfy multiple items.
6. The next Current does not begin until the previous Current is published and
   completed. Once promoted, it continues immediately in the same turn unless a
   blocker, explicit handoff, or completed user request requires stopping;
   `complete_current` is not itself a stop boundary.

The OpenCode system transform repeats a compact version of this policy before
model requests for an associated stage. Resume remains the full durable source
of context, while recurring injection prevents long conversations or compaction
from silently weakening the workflow.

Planning stage 01 remains a coordination surface rather than a publication
gate. It may use an execution ledger, but the mandatory per-item publication
guard applies only to working stages. Manual mode, standard workspaces, and
legacy stages outside this combined mode retain their existing behavior.

In startup mode, the agent assesses direct publication after inspecting related
pending candidates. Only a ready exact candidate explicitly related to the
current stage is acceptable when direct publication is unsafe but the patch is
separable. Shared-foundation and ordinary integration candidates do not satisfy
Current completion. Confirmed integration coverage is a separately constrained
multi-stage exception. The agent reconciles stale related candidate intent after
a direct commit. A true patch or merge conflict, failed verification, or
incoherent boundary is a blocker and prevents completing Current.

## Consequences

- Existing records remain readable and continue manual behavior.
- Commit authorization is visible, deterministic, and can be narrowed for one
  stage without changing the workspace default.
- Structured mode operations provide explicit setting and clearing semantics.
- Git publication remains explicit and separately guarded by its existing
  candidate and commit operations.
- Startup plus effective per-item mode becomes a deterministic item loop rather
  than one-time advisory wording.
- Working stages cannot start implementation without Current or advance Current
  without publication evidence tied to that exact item.
- Native Todos remain non-authoritative UI state.

## Alternatives considered

### Run Git from `complete_current`

Rejected because ledger mutation cannot safely infer a patch boundary, commit
message, verification result, or inclusion of concurrent unrelated work.

### Add a coherent mode

Rejected because the approved policy needs only a conservative manual default
and per-item authorization. Additional modes would create unsupported semantics.

### Rely on stronger prompt wording only

Rejected because the resume instruction can lose salience during a long session
or after compaction, and an agent can avoid the old conditional wording simply
by never calling `complete_current`.

### Treat every new Git commit as publication evidence

Rejected because concurrent startup work may advance HEAD with an unrelated
commit. Publication evidence must name the exact Current identity and revision;
commit reachability alone is necessary but insufficient.
