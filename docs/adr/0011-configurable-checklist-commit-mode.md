# ADR-0011: Configurable checklist commit mode

- Status: Accepted
- Date: 2026-12-01
- Deciders: OpenCode

## Context

The stage execution ledger makes Current checklist work explicit, but a shared
worktree needs an equally explicit policy for when that work may be published.
Inferring commit permission from completion would couple durable checklist state
to Git side effects and could accidentally include unrelated changes.

## Decision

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
Current and must not include unrelated work. The existing user-commit
acknowledgement contract remains independent from this policy.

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

## Alternatives considered

### Run Git from `complete_current`

Rejected because ledger mutation cannot safely infer a patch boundary, commit
message, verification result, or inclusion of concurrent unrelated work.

### Add a coherent mode

Rejected because the approved policy needs only a conservative manual default
and per-item authorization. Additional modes would create unsupported semantics.
