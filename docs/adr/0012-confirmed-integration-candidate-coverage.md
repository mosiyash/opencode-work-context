# ADR-0012: Confirmed integration candidate coverage

- Status: Accepted
- Date: 2026-12-01
- Deciders: OpenCode

## Context

An integration candidate may contain one coherent, verified change that cannot
be safely split among several stages. Ordinary candidate relations are only
traceability: they cannot prove which Current checklist items the combined patch
publishes. Treating every ready integration candidate as per-item completion
would allow stale checklist state or unrelated work to advance without an
explicit, revalidated boundary.

## Decision

Add an explicit startup-only coverage confirmation for a ready `integration`
candidate. The caller selects 2-20 unique stages and supplies the exact
`INTEGRATION_COVERAGE_CONFIRMED` token. Every selected stage must be actionable,
have effective `per_item` commit mode, and have a Current execution item. The
confirmation stores each selected stage's stable Current item ID and execution
revision. Candidate `relatedStages` remains traceability-only and cannot select,
authorize, or prove coverage.

Before candidate publication mutates Git, the implementation revalidates every
coverage entry. Any changed Current item, execution revision, effective mode, or
terminal stage fails with `CANDIDATE_COVERAGE_STALE`; the candidate remains ready
and no commit is made. On success, the committed candidate stores the durable
coverage and commit SHA. Publication never advances execution state or stage
lifecycle. Each covered stage verifies the remaining integration result and
completes its own Current item separately. Under ADR-0015, each mandatory
working-stage completion publishes its own metadata-only execution commit; the
shared integration commit remains the work publication named by that completion.

Committed coverage is projected only while its exact Current item remains
current. An already-active, unambiguous native session receives one bounded
system notice before its next model request. Inactive and new sessions receive
the durable resume/sidebar projection. The feature does not repurpose prompts,
turns, or attention signals.

This exception applies only to confirmed integration coverage. Standard-mode
workspaces, manual commit mode, ordinary unconfirmed integration candidates,
shared-foundation candidates, and repository-local `commit all` retain their
existing behavior. Replacing an exact draft with an integration candidate
requires proof through capture, preview, readiness, and coverage confirmation
when multiple Current items are substituted; relations alone are insufficient
before discarding the exact draft.

## Consequences

- One coherent publication can satisfy explicit, stable Current items across
  several per-item stages without assigning files or hunks to stages.
- Any checklist mutation after confirmation requires a new coverage confirmation
  before publication.
- The durable projection prevents later sessions from republishing the same
  Current work while preserving independent stage verification and completion.
- The contract remains narrow and does not weaken manual, standard, or commit-all
  publication policies.

## Alternatives considered

### Use related stage references as coverage

Rejected because relations are intentionally traceability-only and do not prove
that a candidate includes a selected stage's Current work.

### Complete covered Current items during publication

Rejected because publication cannot replace stage-local verification or infer
that all remaining work for each stage is complete.

### Extend commit all with checklist coverage

Rejected because commit-all is mode-neutral repository integration and must not
silently acquire startup per-item lifecycle semantics.
