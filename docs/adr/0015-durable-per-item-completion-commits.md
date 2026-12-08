# ADR-0015: Durable per-item completion commits

- Status: Accepted
- Date: 2026-12-08
- Deciders: OpenCode

## Context

ADR-0011 requires a work publication commit before `complete_current`. The
publication is bound to the exact Current item and pre-completion execution
revision. The subsequent ledger-only transition writes revision N+1 with the
item in Completed, but no commit is required to contain that state. Intermediate
transitions may be captured accidentally by later work, and the final transition
may remain only in the worktree. The checklist UI can therefore show complete
runtime state while Git still records the final item as Current.

The work publication cannot simply be amended after completion. Rewriting its
SHA is unsafe for concurrent work and invalidates the publication receipt.
Publishing application work and its post-verification completion state in one
commit would require a larger prepare/finalize protocol.

## Decision

Mandatory startup `per_item` completion uses two commits:

1. The existing direct, exact-candidate, or confirmed-integration work
   publication is validated against the Current item and revision N.
2. `complete_current` writes revision N+1 and creates a second metadata-only
   commit containing only that stage's canonical execution JSON file.

The completion commit has the current branch HEAD as its parent and carries
trailers naming the stable item ID, resulting execution revision, and work
publication commit. It is created with an isolated index and compare-and-swap
branch update. Unrelated staged, unstaged, and untracked work is excluded. After
publication, the implementation synchronizes only the owned execution-file
entry in the ordinary index; a blocked index reports bounded `index_sync`
metadata without invalidating the already durable completion.

The operation acquires the candidate Git lock before the shared storage write
lock. A failure before branch publication restores the execution transaction. A
failure after publication compensates the branch with a guarded ref rollback. If
rollback loses to a reachable descendant, recovery preserves the execution
record already contained in the reachable completion commit.

Manual mode, standard workspaces, and Planning stage 01 retain ledger-only
completion. Work publication remains separate and continues to define the
application patch boundary. The completion commit does not become reusable
publication evidence for the next item.

## Consequences

- A successful mandatory completion always has a reachable Git commit containing
  its Completed ledger state, including the final item.
- Git history distinguishes work publication from checklist completion and links
  them without rewriting either commit.
- Integration publications may be followed by one completion commit per covered
  working stage.
- `complete_current` gains a narrowly bounded Git side effect and completion-
  specific stable failure codes.
- Existing execution and candidate schemas remain readable without migration.

## Alternatives considered

### Amend the work publication commit

Rejected because it rewrites a commit that may already be referenced or shared
and changes the SHA stored in publication evidence.

### Wait for the next item commit

Rejected because it creates a one-item lag, mixes unrelated boundaries, and
cannot persist the final completion.

### Prepare one combined work-and-completion commit

Deferred because it requires a larger two-phase protocol that can represent a
future ledger revision without exposing it as active runtime state before Git
publication succeeds.
