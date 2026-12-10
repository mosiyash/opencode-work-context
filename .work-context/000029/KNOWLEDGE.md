# Durable Knowledge

## KC-0001: Confirmed multi-stage integration coverage semantics

- Kind: decision
- Status: active
- Created: 2026-12-01T05:12:06.801Z
- Updated: 2026-12-01T09:05:45.128Z
- Sources: ["docs/adr/0005-background-attention-notifications.md","docs/adr/0006-startup-commit-candidate-workflow.md","docs/adr/0011-configurable-checklist-commit-mode.md","docs/adr/0012-confirmed-integration-candidate-coverage.md","plugin/work-context.js","src/candidates.js","src/core.js","src/integration-notices.js","src/stage-execution.js","src/tool-definitions.js"]

When several stages have one coherent overlapping change, agents must not infer file or hunk ownership. They may report only a bounded, explicitly uncertain list of likely affected stages from deterministic local evidence. Moving from an exact boundary to a multi-stage integration boundary always requires explicit user direction. The structured work_context_confirm_candidate_coverage operation accepts only a ready startup integration candidate, 2-20 explicitly selected actionable stages with effective per_item mode and Current items, and the exact INTEGRATION_COVERAGE_CONFIRMED token. It snapshots each stage's stable Current item ID and execution revision; relatedStages remains traceability-only. Publication revalidates every snapshot before Git mutation and returns CANDIDATE_COVERAGE_STALE if identity, revision, mode, lifecycle, or prior committed coverage changed. A successful candidate commit records durable coverage and commit SHA without advancing execution or lifecycle. Each stage performs remaining verification and completes Current separately. Already-active unambiguous native OpenCode sessions receive at most one Current-item-bound system notice before a model request through experimental.chat.system.transform; no prompt, turn, attention broadcast, session switch, or lifecycle action is submitted. Canonical write-lock serialization prevents delivery racing Current advancement or transaction rollback, and per-native-session local delivery cursors preserve at-most-once behavior while the covered Current remains active. Resume and sidebar projections remain the durable fallback and clear after that exact Current advances. Standard workspaces, manual mode, ordinary shared-foundation or integration candidates, relatedStages alone, and commit all do not gain per-item coverage semantics. An exact draft is discarded only after its explicitly authorized integration replacement has been captured and verified.

## KC-0002: Dependency delegation and structured handoff contract

- Kind: decision
- Status: active
- Created: 2026-12-01T06:59:29.468Z
- Updated: 2026-12-01T15:24:04.722Z
- Sources: ["docs/adr/0013-dependency-delegation-and-structured-handoffs.md","docs/adr/0007-stage-execution-ledger.md","src/dependency-handoffs.js","src/core.js","src/integration-notices.js","src/storage.js","src/tool-definitions.js","plugin/work-context.js","plugin/stages-tui.js","test/dependency-handoffs.test.js","test/stages-tui.test.js"]

Work Context now treats dependency delegation as an explicit repository-local contract. An active working stage can atomically create a planned delegated stage and add the new stage as its dependency; explicit add/remove operations mutate existing edges under the shared transaction with Planning, lifecycle, missing-stage, duplicate, self-edge, and cycle validation. Every edge has a monotonically increasing generation so remove/re-add cannot resurrect stale handoffs. Intermediate handoffs require the active source session and do not satisfy dependencies. Explicit stage finish atomically publishes one immutable final handoff to formal direct dependents; completed/archived lifecycle states alone determine satisfaction. Bounded tracked handoff/status records carry concise outcome, explicit committed evidence reachable from HEAD, verification, blockers, source/targets, edge generations, and stable identity/timestamps. Storage limits compact old non-current history into content-digest summaries without blocking required lifecycle transitions. Already-active unambiguous dependent sessions receive at-most-once system notices before their next model request through the existing system-transform transport; local delivery cursors, direct resume context, and sidebar snapshots provide isolation and fallback. Notices quote stage text as data within the same trusted workspace and never submit prompts, advance execution, switch sessions, or change lifecycle. The checklist dialog stores item guidance in plugin-private option metadata instead of the host-reserved details field, preventing one-character-column wrapping.

## KC-0003: Scoped wc help dispatch contract

- Kind: decision
- Status: active
- Created: 2026-12-04T12:14:47.877Z
- Updated: 2026-12-04T12:14:47.877Z
- Sources: ["commands/wc.md","src/command-help.js","src/core.js","src/protocol.js","src/tool-definitions.js","test/core.test.js","test/installer.test.js","test/delivery-doctor.test.js"]

The package-managed /wc prompt is a compact dispatcher: it retains exact command-to-tool mappings and universal safety invariants, then requires work_context_help with the canonical selector before every non-help operation. Scoped help returns matched, selector, syntax, tool, topic, guidance, and note; unknown selectors fail closed for mutations. Detailed command semantics live in the plugin's versioned command-help catalog rather than fixed file line ranges. This is protocol 2.0 because a compact dispatcher cannot safely operate with a pre-scoped-help plugin; delivery doctor rejects that major mismatch. The generated command projection and route/tool parity are tested. Version 0.17.0 publishes this contract.

## KC-0004: Mandatory startup per-item execution workflow

- Kind: decision
- Status: active
- Created: 2026-12-04T14:16:10.481Z
- Updated: 2026-12-04T14:16:10.481Z
- Sources: ["docs/adr/0004-stage-session-switcher.md","docs/adr/0007-stage-execution-ledger.md","docs/adr/0011-configurable-checklist-commit-mode.md","plugin/work-context.js","src/candidates.js","src/core.js","src/git-acknowledgement.js"]

For non-Planning working stages, startup mode combined with effective per_item commit mode now requires an authoritative execution Current before implementation. Native OpenCode Todos are non-authoritative. The system hook repeats the Current-only policy on every model request. Direct commits record Current-bound publication through commit acknowledgement; exact single-stage candidates record it automatically; confirmed integration coverage remains the multi-stage exception. complete-current validates item identity, execution revision, commit reachability, and publication evidence. Explicit user-issued /wc create and /wc stage add may enter Planning or the new stage only from a native session without historical affinity, while autonomous agent creation remains session-neutral.

## KC-0005: Research findings currently die at the native Task boundary

- Kind: fact
- Status: active
- Created: 2026-12-06T04:09:16.398Z
- Updated: 2026-12-06T04:09:16.398Z
- Sources: ["src/core.js","src/knowledge.js","src/tool-definitions.js","plugin/work-context.js","commands/wc.md","https://opencode.ai/docs/agents/","https://opencode.ai/docs/build/plugins/server/","https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/README.md"]

Explore, scout, and research subagents return textual findings to the parent agent, but Work Context does not observe or persist that result. The plugin currently injects already-persisted context and reacts to structured work_context tool calls; it has no stable subagent-completion hook that provides a trustworthy final report. Parent and research agent prompts also do not require consulting or updating workspace knowledge. Consequently, reusable findings survive only in transient conversation context unless the parent explicitly calls a structured knowledge operation. Active knowledge is reused only through work_context_start_session resume context. A safe cross-project foundation should therefore use explicit typed persistence and retrieval contracts, while allowing each project to add capture and validation guidance. Experimental idle events may assist best-effort coordination but must not be treated as authoritative completion or persistence triggers.

## KC-0006: Project research knowledge lifecycle policy

- Kind: decision
- Status: active
- Created: 2026-12-06T08:33:51.236Z
- Updated: 2026-12-06T08:33:51.236Z
- Sources: ["KC-0005","src/knowledge.js","src/core.js","plugin/work-context.js","https://opencode.ai/docs/agents/","https://opencode.ai/docs/build/plugins/server/"]

Every completed research task about the project must close through one explicit durable outcome: create a reusable finding, update or confirm an existing finding, supersede obsolete knowledge, record a conflict requiring review, or state that no durable finding was produced and why. Research agents should return structured findings with claims, applicability, evidence, code anchors, observed revision, confidence, and invalidation triggers; raw search traces and unsupported guesses are not durable knowledge. The parent agent owns typed persistence because OpenCode has no stable authoritative subagent-completion hook. Retrieval should happen before project research and should expose freshness. Technical knowledge must carry provenance and reviewable code anchors; relevant code drift moves it to needs-review rather than silently invalidating or preserving it. The package supplies this base lifecycle across projects. Project policy may add stricter capture, validation, retrieval, freshness, exclusions, and validators. Drift enforcement is warning by default, with project-level configuration allowed to make selected checks blocking.

## KC-0007: Per-item publication precedes and excludes completion transition

- Kind: fact
- Status: active
- Created: 2026-12-08T14:25:28.385Z
- Updated: 2026-12-08T14:25:28.385Z
- Sources: ["docs/adr/0011-configurable-checklist-commit-mode.md","docs/adr/0007-stage-execution-ledger.md","docs/adr/0012-confirmed-integration-candidate-coverage.md","src/core.js","src/candidates.js","src/git-acknowledgement.js","plugin/stages-tui.js","test/candidates.test.js","test/git-acknowledgement.test.js","test/stage-execution.test.js","test/stages-tui.test.js"]
- Scope: startup workspaces, non-Planning stages, effective per_item mode
- Technical: Observed in repository version 0.19.0. Core sequence is implemented by CandidateStore.exactPublicationEntry/publicationForCurrent and WorkContext.completeCurrentExecution.
- Freshness: needs_review
- Observed Revision: 59c0fe5cf7ae49a7f34895c42a71e0f13a585fea
- Anchors: [{"path":"docs/adr/0011-configurable-checklist-commit-mode.md","digest":"8d349d9cdc2b83ccdc0a41736437a62ad4da7be258b17e6f094f0d2c1f9b8584"},{"path":"plugin/stages-tui.js","digest":"031f687fad823db12be98f413ed38891a9030322ae32a6d95f880828a0cefb52"},{"path":"src/candidates.js","digest":"62941a9ddf6401ff9795315fb4b41d0e4a564b05ab168a8a4dd62cc52c9fd4f1"},{"path":"src/core.js","digest":"459a0cb8d2e4e523d8b6791a6e2028e7558642a33334acec33e85e1a1727240a"}]
- Invalidation Triggers: ["completeCurrentExecution begins creating or amending Git commits","publication metadata schema changes to bind a post-completion revision","a final-item publication/finalization transaction is introduced","ADR-0011 changes the per_item invariant"]

In startup workspaces with effective per_item mode, publication evidence is bound to the exact Current item ID and the execution revision before completion. Ready candidates are not evidence; committed exact candidates, confirmed committed integration coverage, or an acknowledged current-HEAD direct commit are evidence. completeCurrentExecution validates matching evidence and commit reachability, then writes revision N+1 with Current moved to Completed; it performs no Git mutation. Therefore the publication commit may contain revision N with the item still Remaining, while the runtime ledger and TUI show revision N+1 as completed. No final-item special case ensures revision N+1 reaches Git, and existing tests do not assert post-completion Git cleanliness or durable final completion. This conforms to the accepted ADR but is a contract-level durability gap if per_item is expected to guarantee a commit containing each completed state.

## KC-0008: Implemented durable per-item completion commit model

- Kind: decision
- Status: active
- Created: 2026-12-08T14:45:25.603Z
- Updated: 2026-12-08T15:11:18.813Z
- Sources: ["src/core.js","src/git-candidates.js","src/storage.js","src/errors.js","src/command-help.js","src/tool-definitions.js","docs/adr/0015-durable-per-item-completion-commits.md","test/candidates.test.js","test/git-acknowledgement.test.js","test/candidate-coverage.test.js","test/stage-execution.test.js"]
- Scope: mandatory startup non-Planning stages with effective per_item mode
- Technical: Completion uses candidate-git then write lock for mandatory mode, isolated patch capture/commit-tree/ref CAS, a completion-publication recovery marker, in-lock transaction compensation, and path-scoped best-effort ordinary-index synchronization.
- Freshness: needs_review
- Observed Revision: 5352768e2191d93d5586357bafca25c4709ef0b7
- Anchors: [{"path":"docs/adr/0015-durable-per-item-completion-commits.md","digest":"b0ad54e528a30055478eccb9309d5562b65e4945b7d8d0beccb81fdffc23c4ba"},{"path":"src/core.js","digest":"28ca55b20e04626ce2f954f2c6536d4f4f83b52ecd2245af0340e888390a0022"},{"path":"src/git-candidates.js","digest":"771ff6be80188bddb2a33fdc5dd211caa2aeef56868d1baa5b05697fec45fbee"},{"path":"src/storage.js","digest":"0b84a611fa18d8d02e2af05f491d8e0a0d24ad5e1fdcc42db1d32b7d1b519951"}]
- Invalidation Triggers: ["the user selects a one-commit prepare/finalize protocol","completeCurrentExecution stops owning completion durability","candidate Git primitives, recovery marker, or lock ordering change materially"]

Mandatory startup per_item completion uses two commits. The existing work publication commit remains evidence for Current at revision N. completeCurrentExecution writes revision N+1 and publishes a second isolated-index metadata-only commit containing only the stage execution ledger. The completion commit trailers identify workspace/stage, item, resulting revision, and work publication commit. Active Git operations and unresolved indexes are rejected; an ordinary-index guard narrows the final safety/ref-CAS race. A durable recovery marker reconciles process termination after ref publication, and rollback or preserve compensation runs while the storage write lock remains held. Manual mode, standard workspaces, and Planning remain ledger-only and do not acquire the candidate Git lock. Focused regression tests cover direct, exact-candidate, integration, final-item, unrelated index/worktree preservation, ref races, post-publication failures, unsafe Git state, crash recovery, and ledger-only lock compatibility.

## KC-0009: Scale baseline and canonical stage ceiling

- Kind: fact
- Status: active
- Created: 2026-12-10T08:18:17.326Z
- Updated: 2026-12-10T08:18:17.326Z
- Sources: ["scripts/benchmark-scale.js","scripts/scale-fixtures.js","test/scale-fixtures.test.js","docs/scale-audit.md","src/core.js","src/storage.js","src/identifiers.js","src/work-context-snapshot.js","src/stages-snapshot.js"]

Deterministic scale fixtures now cover many small standard workspaces and a TSN-shaped startup workspace with mixed statuses, 40 bounded execution ledgers, generation-aware handoffs, dependency depth four, and fan-in four. A Linux Node.js 26.3.0 baseline measured the many-small workspace snapshot at about 9.3 ms for 10 workspaces, 382.3 ms for 100, 9.26 s for 500, and 74.68 s for 1000, while bounded dependency rendering remained below 0.5 ms median at 1000 stages. The growth is consistent with repeated complete-tree safety scans inside per-workspace stage loads. Canonical stage persistence is explicitly limited to two-digit IDs and 99 stages across storage, sessions, dependencies, handoffs, candidates, research, and publication records; changing that ceiling is an architectural compatibility and migration decision, not a local renderer fix.
