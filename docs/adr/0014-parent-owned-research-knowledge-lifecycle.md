# ADR-0014: Parent-owned research knowledge lifecycle

- Status: Accepted
- Date: 2026-12-06
- Deciders: OpenCode, project owner

## Context

Explore, Scout, and other research subagents return free-form reports to their
parent agent. Those reports remain only in conversation context unless the
parent explicitly copies a finding into durable workspace knowledge. Session
compaction or closure can therefore discard project facts and cause later
agents to repeat the same investigation.

The currently documented OpenCode API does not expose a stable authoritative
hook that identifies a complete subagent report and safely persists it. Idle
and live event hooks are best-effort coordination surfaces, not proof that a
particular research task completed successfully. Persisting their message
content automatically could store partial, unrelated, or unverified text.

The existing knowledge ledger supports explicit add, update, and supersede
operations, but it has no research lifecycle, freshness state, structured code
provenance, deduplication assistance, or auditable no-finding outcome. It also
cannot detect when anchored code changed after a technical fact was verified.
Projects need one package-managed base contract while retaining additive rules
for their own evidence, validation, and blocking requirements.

## Decision

Make the parent agent the authoritative owner of research persistence. A
project-related research task uses a two-step typed protocol:

1. `research prepare` runs before delegation. It retrieves relevant active
   knowledge, checks anchored technical entries for code drift, and creates a
   session-bound one-use receipt.
2. `research close` consumes that receipt after the parent receives the report.
   It records exactly one disposition: create, update, confirm, supersede,
   conflict, or no durable findings.

Package-managed resume and system guidance requires this protocol for
project-related research. Work Context does not own or intercept the native
Task launch boundary, so this is an agent contract rather than a claim that the
plugin can prevent an unprepared delegation. The plugin may remind an active
parent about an open receipt, but it must not infer completion, submit another
agent turn, or persist model output automatically.

### Knowledge metadata

Keep `KNOWLEDGE.md` as the canonical workspace knowledge ledger and preserve
the current record format. Add optional metadata:

- a normalized scope string used with the existing kind and title for exact
  duplicate detection;
- a technical discriminator;
- freshness: `untracked`, `current`, or `needs_review`;
- the Git revision at the latest accepted observation;
- one or more repository-relative code anchors, each carrying the SHA-256
  digest of the file content actually inspected;
- optional invalidation triggers.

Existing records remain valid without migration and are reported as
`untracked`, which means that no code freshness claim is available. A new
technical entry requires a non-empty scope and sources, a full observed
revision reachable from the repository, and at least one normalized code
anchor. At close, Work Context reads each anchored file and computes its digest;
the caller cannot supply or override digests. A successfully read snapshot is
the accepted observation, and later changes are detected by the next prepare.
The digest, not a clean working tree assumption, binds the finding to the bytes
accepted at close.
`needs_review` remains visible during retrieval and resume; it is warning
context, not silently hidden or treated as false.

Create, update, and confirm perform deterministic duplicate checks against
active records. Exact normalized kind, title, and scope matches are returned as
existing candidates rather than creating another entry. Normalization trims,
collapses whitespace, and compares case-insensitively without interpreting
meaning. Potential semantic duplicates and contradictions are reported for
parent review and are never merged automatically. Omitting the technical
discriminator cannot update or confirm an existing technical entry without
re-establishing its required provenance.

Disposition transitions are explicit:

- create adds one active entry; for a technical entry Work Context stores
  current `HEAD`, the normalized anchors, their close-time digests, and
  freshness `current`;
- update replaces the selected entry's accepted claim and evidence; updating a
  technical entry requires complete current provenance and sets freshness to
  `current`, while a non-technical entry remains `untracked`;
- confirm keeps the claim but records a new observation revision, anchors, and
  digests for a technical entry and sets freshness to `current`;
- supersede keeps the existing replacement contract and changes only lifecycle
  status to `superseded`;
- conflict marks every named active entry `needs_review` and records the bounded
  contradiction without choosing a winner;
- no durable findings changes no knowledge entry and requires a reason.

Create and update may affect one knowledge entry per receipt. Confirm,
supersede, and conflict require existing IDs. A later research task resolves a
conflict through update, confirm, or supersede; conflict itself deliberately
does not claim that freshness was restored.

### Research receipts and outcomes

Store open receipts under `.work-context/local/`. A receipt uses a
cryptographically random identifier and is bound to the workspace, stage,
native OpenCode session, normalized task, creation and expiry times, and a
digest of retrieved knowledge. It is one-use and operational: it is not
published and is not a knowledge record.

Task normalization trims leading and trailing space, rejects line breaks in that
trimmed original input, then collapses remaining internal horizontal whitespace
to one space and enforces the 500-character bound. A receipt expires after 30
days. Expired open receipts are removed from local state when next read; they
cannot be closed and create no outcome. The parent must prepare again before
recording a late result.

Store closed outcomes in an append-only canonical
`.work-context/<workspace>/research-outcomes.jsonl` ledger. An outcome records
the receipt, normalized task, disposition, affected knowledge IDs, concise
summary or required no-finding reason, actor, stage, and timestamp. Knowledge
mutation, outcome append, and local receipt consumption occur in one repository
transaction. Reusing a receipt or closing it from another session fails without
mutation. Durable outcomes retain receipt IDs, so replay detection survives
local-state loss. This initial implementation does not compact the ledger;
future compaction must preserve exact consumed-receipt membership.

Outcome fields are bounded: task to 500 characters, summary or reason to 1,000
characters, 20 affected knowledge IDs, and 8 KiB per serialized record. They
must contain normalized conclusions only, never raw prompts, model reports,
tool output, environment values, credentials, or other secrets.

The ledger is limited to 10,000 outcomes and 8 MiB. Preparation reserves
capacity for one closure and fails with a stable maintenance-required error when
neither bound can accommodate another maximum-sized outcome. A valid receipt
that already owns a reservation may still close. Automated compaction and an
explicit maintenance operation are deferred; the implementation must never
strand an issued receipt because unrelated outcomes consumed its reserved
capacity.

Research outcomes are audit records, not a second knowledge source. Resume and
retrieval continue to use `KNOWLEDGE.md`.

### Retrieval and drift

Preparation performs bounded deterministic text retrieval over active titles,
text, kinds, and sources. It returns at most 20 entries, with exact normalized
kind, title, scope, and source matches ranked before token overlap. It does not
introduce an embedding index or global cross-project database.

For each retrieved technical entry, hash the current worktree content of every
anchored path and compare it with the stored observed digest. This detects both
committed and uncommitted drift. If a digest changed, or an anchored path is
confirmed absent, atomically move the entry to `needs_review` and report the
changed paths. The observed revision remains provenance for repository history,
but it is not treated as proof that the worktree was clean. Missing Git history,
unreachable revisions, permission failures, and unreadable content produce
explicit uncertainty warnings; they do not manufacture a drift result.

The package default is warning mode. Preparation always returns drift warnings
and permits research, because new investigation may be necessary to resolve
them. Project configuration may set drift enforcement to blocking. Blocking is
enforced at research close: a receipt whose retrieved knowledge needs review
cannot close as create or no durable findings; it must update, confirm,
supersede, or record a conflict for the affected knowledge. Work Context does
not claim to intercept the native Task call.

Path-level drift is deliberately conservative. This first implementation does
not claim symbol, AST, or semantic impact precision.

### Project policy

Add a validated `knowledge.drift_enforcement` value (`warn` or `block`) to
`.work-context/config.yaml`, defaulting to `warn`. This is the machine-enforced
prepare/close policy override; it does not control native Task dispatch.

Projects may add evidence requirements, exclusions, domain-specific freshness
rules, and research instructions through `.opencode/work-context.md`. That
overlay is additive and cannot weaken receipt binding, structured persistence,
storage safety, provenance validation, or explicit lifecycle requirements.

## Consequences

- Conforming parent agents give project research an observable close condition
  instead of letting it disappear at the native Task boundary.
- Later agents can retrieve verified findings before launching duplicate work.
- Technical knowledge exposes deterministic code drift without claiming that a
  changed file necessarily invalidates the finding.
- Projects can make selected freshness failures blocking while the portable
  default remains warning-only.
- The protocol remains agent-driven because OpenCode provides no stable trusted
  completion event. A parent that violates its package-managed instructions
  cannot be made reliable by guessing from idle events.
- The public tool and knowledge contracts expand. The implementation must
  update command help, generated command projections, tests, and user
  documentation together.

## Alternatives considered

### Persist subagent output from idle or live events

Rejected because those events do not prove that a specific report is complete,
successful, relevant, or verified.

### Require research closure only at stage finish

Rejected because one stage may contain zero, one, or many research tasks, and a
report can disappear long before stage completion.

### Store findings in stage execution or dependency handoffs

Rejected because those stores are stage-local checkpoints and targeted
inter-stage communication. Durable reusable workspace facts have a distinct
lifecycle.

### Use only project prompt guidance

Rejected because prose cannot provide atomic knowledge mutation, one-use
receipts, deterministic drift checks, or project-level blocking.

### Add semantic or language-specific drift analysis

Deferred because it adds false precision and language-specific infrastructure.
Repository-relative path anchors provide a deterministic portable baseline.

### Build a global cross-project knowledge database

Rejected because the required ownership, privacy, retrieval, and invalidation
boundary is the current project workspace.
