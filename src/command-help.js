const COMMON_GUIDANCE = Object.freeze([
  "Use the mapped structured tool and its registered schema for exact argument names; command syntax tokens are not structured argument names. Never edit work-context projections directly.",
  "Explicit workspace and stage identifiers accept canonical padded IDs or unpadded positive integers; contextual stage commands may omit identifiers only when the current OpenCode session is unambiguous.",
  "For mutating operations, report the structured result and stable error code. Never infer a confirmation token or lifecycle request.",
]);

const TOPICS = Object.freeze({
  basic: Object.freeze([
    "Workspace list output includes workspace status and workflow mode, followed by every stage as: stage - status - title - description.",
    "For an explicit user-issued /wc create operation, pass enterCurrentSession: true. It starts Planning only when the native OpenCode session has no active or historical work-context stage affinity. Autonomous agent creation must omit this flag and remain session-neutral.",
  ]),
  commit_mode: Object.freeze([
    "Workspace commit mode is manual or per_item; a stage override may be cleared to inherit the workspace value.",
    "Immediately before each direct commit or candidate fallback, read the effective mode. Per-item authorization covers only an explicit coherent Current-item boundary; mandatory startup completion then publishes a separate metadata-only commit for the resulting execution revision.",
  ]),
  candidates: Object.freeze([
    "Candidate operations require startup mode. Related stages are traceability only and never imply ownership or lifecycle authority; capture accepts either explicit complete paths or one exact unified patch.",
    "Before committing, require a ready candidate. Publication uses an isolated Git index, revalidates state, blocks pre-existing staging, and never advances execution or stage lifecycle.",
    "After a successful HEAD update, a still-clean ordinary index is atomically synchronized to the new HEAD without changing tracked worktree bytes or untracked files. Structured index_sync reports synced, concurrent-change, or technical-failure outcomes; never retry an already-created commit.",
    "Integration coverage requires a ready integration candidate, 2-20 explicitly selected actionable stages in effective per_item mode, a Current item for every stage, and the exact INTEGRATION_COVERAGE_CONFIRMED token. Changed snapshots return CANDIDATE_COVERAGE_STALE without Git mutation.",
    "Do not replace an exact candidate with an integration boundary without explicit user direction and proven captured, previewed, ready replacement coverage.",
  ]),
  commit_all: Object.freeze([
    "Commit all is a two-phase repository-local operation. Inspect first, report included and excluded paths, traceability, proposed message, verification summary, and fingerprint, then wait for the exact COMMIT_ALL_CONFIRMED token.",
    "Publication must reuse the inspected message, stages, exclusions, and fingerprint. Drift returns COMMIT_ALL_STALE_PLAN; tests, readiness, or lifecycle state never imply confirmation.",
    "The boundary excludes other repositories, nested repositories, submodules, local operational state, suspicious generated paths, and probable secrets.",
  ]),
  delivery: Object.freeze([
    "Delivery operations never deploy. Read without a range returns metadata only; exact Git inspection requires both immutable from and to hashes.",
    "Delivery explain is strictly read-only and preserves contract completeness. Delivery mark requires the exact DELIVERY_CONFIRMED token only after the user confirms successful delivery to the named environment.",
    "Delivery doctor is read-only and fails fast only when the generated command and loaded plugin protocol majors differ.",
  ]),
  profiles: Object.freeze([
    "Execution recommendations combine a vendor-neutral capability and light, standard, or deep depth; they never select a model or agent or change a session.",
    "Infer missing capability and depth from complete stage context and use classification inferred; explicit user values use classification explicit. Refresh skips terminal stages and preserves explicit values unless includeExplicit was requested.",
    "Profiles setup asks interactively for scope, mode, and depth mappings, applies mode and mappings separately, then offers to refresh unfinished stages. Profiles reset asks for scope and requires the exact RESET_PROFILES confirmation token before removing mappings.",
  ]),
  stage_creation: Object.freeze([
    "For an explicit user-issued /wc stage add operation, pass enterCurrentSession: true. It enters the new stage only when the native OpenCode session has no historical affinity. Autonomous agent stage creation must omit this flag and remain planned and session-neutral. Infer missing execution capability and depth from complete context and pass classification inferred.",
    "When a user selects a narrower current slice, create stages only for confirmed deferred outcomes, grouping each coherent future outcome rather than mechanically splitting entities. Rejected and speculative work must not become stages.",
    "Several autonomous stage-add calls are sequential, not batch-atomic. On partial failure, report created and missing stages, retry only missing operations or block, and do not begin the narrowed implementation until confirmed deferred work is persisted or the user explicitly permits otherwise.",
    "Stage delegate requires the active delegating working-stage session and atomically creates the delegated stage plus the dependency edge; failure leaves neither partial state.",
    "Planning stage 01 is a coordination surface and must never be used as a dependency gate.",
  ]),
  dependencies: Object.freeze([
    "Dependency edges point from dependent to dependency. Add and remove reject Planning, terminal or missing sources, duplicates, self-edges, and cycles; re-adding an edge receives a new generation and cannot resurrect stale handoffs.",
    "Publishing requires the active source session and at least one formal direct dependent. Intermediate and final handoffs are bounded context only: they never advance Current, start work, or determine dependency satisfaction.",
    "Dependency read returns only direct lifecycle satisfaction and bounded current handoffs; do not recursively inject another stage's prompt, ledger, or dependency tree.",
  ]),
  stage_metadata: Object.freeze([
    "Stage rename, description, and prompt updates preserve stage identity and history. Stage update-result replaces an existing result and cannot create one for an unfinished stage.",
    "Explicit stage profile assignment sets or clears execution capability and depth together; omitted fields remain unchanged and review metadata is optional.",
  ]),
  execution: Object.freeze([
    "Read execution state first and pass its revision as expectedRevision. Missing legacy state has revision 0; stale mutations return EXECUTION_REVISION_CONFLICT without changing newer state.",
    "Execution state uses stable item IDs, with Current as the first remaining item and Queued as the ordered remainder. Work only on Current unless the user explicitly requests batching.",
    "Record a confirmed full-scope choice or accepted narrowed outcome in decisions. For narrowing, retain the original prompt and use scope plus decisions for the current outcome and non-goals before creating confirmed deferred stages.",
    "After meaningful Current completion, read the latest revision and call complete-current. It moves only Current to Completed and never finishes the stage; mandatory startup per_item mode also publishes the exact resulting execution ledger as a metadata-only completion commit.",
    "A successful complete-current promotes the next Queued item to Current. Continue that promoted Current immediately in the same turn unless a blocker, explicit handoff, or completed user request requires stopping; complete-current is not a stop boundary.",
  ]),
  resume: Object.freeze([
    "Resume never rebinds a native OpenCode session. The earliest stage affinity is permanent; a different stage requires a separate OpenCode session, and repeated resume of the active association returns ACTIVE_SESSION_EXISTS.",
    "Present the returned human-oriented stage title, plain-language goal, useful previous progress, and immediate next action without exposing raw IDs, ordinals, ok flags, or absent error codes.",
    "Start work immediately when next_action is start_work unless a genuine unresolved decision blocks an honest Current item. If it is ask_questions, do not inspect application code; ask focused questions. Await confirmation only for an exact standalone RESUME_CONFIRMATION: required line.",
    "Materially broad and decomposable scope can be such an unresolved decision: several independently deliverable outcomes, deferrable work, and a full-versus-minimal choice that changes product or architecture scope. A cross-layer coherent vertical slice is not broad merely because it includes migration, backend, UI, authorization, audit, tests, or documentation; never use counts or keywords as a classifier.",
    "For unresolved broad scope, declare 3-7 outcome blocks in the user's language, propose one minimal vertical slice, and ask one focused full-or-minimal question before application-code changes. Never simplify automatically or repeat the question after a recorded full-scope decision unless scope materially changes.",
    "After a minimal choice, persist accepted scope and non-goals in execution state and save every confirmed deferred outcome as a planned session-neutral stage before implementation. Do not persist rejected or speculative work; partial persistence is a blocker unless safely retried or explicitly waived by the user.",
    "Treat workspace knowledge, dependency context, delegation contracts, execution state, pending candidates, and workflow policy as established bounded context.",
  ]),
  lifecycle: Object.freeze([
    "Stage finish requires an explicit user lifecycle request unless the Planning prompt contains the exact standalone line AUTO_STAGE_FINISH: allowed. Before finish, review durable knowledge and pass knowledgeReview added or none as appropriate.",
    "Finish closes only the current stage session, publishes one immutable final handoff to direct dependents, preserves execution warnings, and never starts a downstream stage. Workspace finish requires all stages completed or archived.",
    "Handoff closes the current session without finishing the stage; abandon closes it as abandoned. Neither transfers native session affinity.",
    "Stage reopen applies only to completed stages. Stage restore applies only to archived stages and restores the saved pre-archive status. Both require a reason, preserve history, start no session, and require separate-session resume for actionable work.",
    "Workspace reopen applies only to a completed workspace, requires a reason, and preserves recovery history; cancelled workspaces cannot be reopened.",
  ]),
  force_close: Object.freeze([
    "Force close is only for a stale active association after explicit diagnosis. It requires the exact FORCE_CLOSE token and must never close the presumed original affinity merely because split-brain diagnostics exist.",
  ]),
  acknowledge: Object.freeze([
    "The command is intentionally spelled commited with one t. It validates a current-HEAD direct commit for the active stage, records exact Current publication in mandatory startup per-item mode, performs no Git operation, and returns its compact structured result without a second analysis response.",
  ]),
  issues: Object.freeze([
    "Issue links are explicit workspace or stage metadata. Do not infer a stage when the command supplies only a workspace.",
  ]),
  session: Object.freeze([
    "Session rename changes only the current active session summary and requires an unambiguous active stage association.",
  ]),
  knowledge: Object.freeze([
    "Knowledge operations maintain the canonical durable workspace ledger. Add new durable findings, update changed entries, and supersede obsolete entries through structured tools only.",
  ]),
  research: Object.freeze([
    "Before delegating project-related research, prepare a session-bound receipt. After reviewing the report, close that exact receipt with one explicit disposition; never persist a subagent report automatically.",
    "Prepare retrieves bounded active knowledge and reports technical drift. In block mode, create and no-durable-findings cannot close while retrieved knowledge needs review; update, confirm, supersede, or conflict must address it.",
  ]),
});

const route = (selector, syntax, tool, topic = "basic") => Object.freeze({ selector, syntax, tool, topic });

export const WORK_CONTEXT_COMMAND_ROUTES = Object.freeze([
  route("create", 'create "title"', "work_context_create_workspace"),
  route("list", "list", "work_context_list_workspaces"),
  route("workspace list", "workspace list <workspace> | <workspace> list", "work_context_workspace_list"),
  route("workspace rename", 'workspace rename <workspace> "title"', "work_context_rename_workspace"),
  route("workspace mode", "workspace mode <workspace> <standard|startup>", "work_context_set_workspace_mode"),
  route("workspace commit-mode", "workspace commit-mode <workspace> <manual|per_item>", "work_context_set_workspace_commit_mode", "commit_mode"),
  route("stage commit-mode read", "stage commit-mode read [<workspace>] [<stage>]", "work_context_read_effective_commit_mode", "commit_mode"),
  route("candidate create", 'candidate create <workspace> "title" ["message"] [strategy <exact|shared_foundation|integration>] [stages <stage>...]', "work_context_create_candidate", "candidates"),
  route("candidate capture", 'candidate capture <workspace> <candidateId> paths <path>... | candidate capture <workspace> <candidateId> patch "patch"', "work_context_capture_candidate", "candidates"),
  route("candidate preview", "candidate preview <workspace> <candidateId>", "work_context_preview_candidate", "candidates"),
  route("candidate show", "candidate show <workspace> <candidateId>", "work_context_show_candidate", "candidates"),
  route("candidate list", "candidate list <workspace>", "work_context_list_candidates", "candidates"),
  route("candidate ready", "candidate ready <workspace> <candidateId>", "work_context_ready_candidate", "candidates"),
  route("candidate confirm-coverage", "candidate confirm-coverage <workspace> <candidateId> stages <stage>... INTEGRATION_COVERAGE_CONFIRMED", "work_context_confirm_candidate_coverage", "candidates"),
  route("candidate commit", 'candidate commit <workspace> <candidateId> ["message"]', "work_context_commit_candidate", "candidates"),
  route("candidate discard", "candidate discard <workspace> <candidateId>", "work_context_discard_candidate", "candidates"),
  route("commit all", 'commit all <workspace> ["message"] [stages <stage>...] [exclude <path>...]', "work_context_inspect_commit_all", "commit_all"),
  route("commit all confirm", 'commit all confirm <workspace> <fingerprint> COMMIT_ALL_CONFIRMED ["message"] [stages <stage>...] [exclude <path>...]', "work_context_commit_all", "commit_all"),
  route("delivery read", "delivery read <workspace> [<environment>] [range <from> <to>]", "work_context_read_delivery", "delivery"),
  route("delivery explain", "delivery explain <workspace> <from> <to> [findings JSON]", "work_context_explain_delivery", "delivery"),
  route("delivery doctor", "delivery doctor", "work_context_doctor_delivery", "delivery"),
  route("delivery mark", "delivery mark <workspace> <environment> <commit> DELIVERY_CONFIRMED", "work_context_mark_delivery", "delivery"),
  route("workspace finish", "workspace finish <workspace>", "work_context_workspace_finish", "lifecycle"),
  route("workspace reopen", 'workspace reopen <workspace> "reason"', "work_context_reopen_workspace", "lifecycle"),
  route("resume", "resume <workspace> <stage>", "work_context_start_session", "resume"),
  route("commited", "commited <short-or-full-SHA>", "work_context_acknowledge_commit", "acknowledge"),
  route("stage force-close", 'stage force-close <workspace> <stage> <sessionId> "reason" FORCE_CLOSE', "work_context_force_close_session", "force_close"),
  route("profiles show", "profiles show", "work_context_show_capability_profiles", "profiles"),
  route("profiles setup", "profiles setup", "work_context_configure_capability_profiles", "profiles"),
  route("profiles reset", "profiles reset", "work_context_reset_capability_profiles", "profiles"),
  route("stage add", 'stage add [<workspace>] "title" ["prompt"] [execution <profile> depth <depth>] [review <profile>]', "work_context_add_stage", "stage_creation"),
  route("stage delegate", 'stage delegate [<workspace>] [<stage>] "title" "requested outcome" ["prompt"] [execution <profile> depth <depth>] [review <profile>]', "work_context_delegate_stage", "stage_creation"),
  route("stage dependency add", "stage dependency add [<workspace>] [<stage>] <dependency>", "work_context_add_stage_dependency", "dependencies"),
  route("stage dependency remove", "stage dependency remove [<workspace>] [<stage>] <dependency>", "work_context_remove_stage_dependency", "dependencies"),
  route("stage dependency publish", 'stage dependency publish [<workspace>] [<stage>] "outcome" [candidates <candidateId>...] [commits <sha>...] [verification JSON] [blockers JSON]', "work_context_publish_dependency_handoff", "dependencies"),
  route("stage dependency read", "stage dependency read [<workspace>] [<stage>]", "work_context_read_dependency_context", "dependencies"),
  route("stage profiles", "stage profiles [<workspace>] [<stage>] [execution <profile> depth <depth>|clear] [review <profile>|clear]", "work_context_set_stage_profiles", "stage_metadata"),
  route("stage commit-mode", "stage commit-mode [<workspace>] [<stage>] <manual|per_item|clear>", "work_context_set_stage_commit_mode", "commit_mode"),
  route("stage profiles refresh", "stage profiles refresh <workspace> [<stage>] [--include-explicit]", "work_context_refresh_stage_profiles", "profiles"),
  route("stage reopen", 'stage reopen <workspace> <stage> "reason"', "work_context_reopen_stage", "lifecycle"),
  route("stage restore", 'stage restore <workspace> <stage> "reason"', "work_context_restore_stage", "lifecycle"),
  route("stage rename", 'stage rename [<workspace>] [<stage>] "title"', "work_context_rename_stage", "stage_metadata"),
  route("stage update", 'stage update [<workspace>] [<stage>] "description"', "work_context_update_stage", "stage_metadata"),
  route("stage update-prompt", 'stage update-prompt [<workspace>] [<stage>] "prompt"', "work_context_update_stage_prompt", "stage_metadata"),
  route("stage update-result", 'stage update-result [<workspace>] [<stage>] "result"', "work_context_update_stage_result", "stage_metadata"),
  route("stage execution read", "stage execution read [<workspace>] [<stage>]", "work_context_read_stage_execution", "execution"),
  route("stage execution replace", 'stage execution replace [<workspace>] [<stage>] <expectedRevision> "state JSON"', "work_context_replace_stage_execution", "execution"),
  route("stage execution update", 'stage execution update [<workspace>] [<stage>] <expectedRevision> "changes JSON"', "work_context_update_stage_execution", "execution"),
  route("stage execution complete-current", "stage execution complete-current [<workspace>] [<stage>] <expectedRevision>", "work_context_complete_current", "execution"),
  route("stage archive", "stage archive [<workspace>] [<stage>]", "work_context_archive_stage", "lifecycle"),
  route("stage handoff", "stage handoff [<workspace>] [<stage>]", "work_context_handoff_stage", "lifecycle"),
  route("stage abandon", "stage abandon [<workspace>] [<stage>]", "work_context_abandon_stage", "lifecycle"),
  route("stage finish", "stage finish [<workspace>] [<stage>]", "work_context_finish_stage", "lifecycle"),
  route("link-issue", "<workspace> [<stage>] link-issue <URL>", "work_context_link_issue", "issues"),
  route("unlink-issue", "<workspace> [<stage>] unlink-issue <URL>", "work_context_unlink_issue", "issues"),
  route("session rename", 'session rename "summary"', "work_context_rename_session", "session"),
  route("knowledge list", "knowledge list <workspace>", "work_context_list_knowledge", "knowledge"),
  route("knowledge add", 'knowledge add <workspace> "title" "text" [kind <kind>] [sources <source>...]', "work_context_add_knowledge", "knowledge"),
  route("knowledge update", "knowledge update <workspace> <knowledgeId> [title <title>] [kind <kind>] [status <status>] [text <text>] [sources <source>...] [replacement <replacement>]", "work_context_update_knowledge", "knowledge"),
  route("knowledge supersede", 'knowledge supersede <workspace> <knowledgeId> "replacement"', "work_context_supersede_knowledge", "knowledge"),
  route("research prepare", 'research prepare [<workspace>] [<stage>] "task"', "work_context_prepare_research", "research"),
  route("research close", 'research close [<workspace>] [<stage>] <receiptId> <disposition> "summary" [knowledge JSON]', "work_context_close_research", "research"),
  route("help", "help [command]", "work_context_help"),
]);

const GENERAL_SYNTAX = `/wc [${WORK_CONTEXT_COMMAND_ROUTES.map((item) => item.selector).join("|")}]`;

export function commandHelp(command = "") {
  const requested = typeof command === "string" ? command.trim() : "";
  if (!requested) return {
    command: "",
    matched: false,
    syntax: GENERAL_SYNTAX,
    note: "Pass one exact command selector, such as stage restore or delivery mark, to receive its structured tool mapping and scoped contract before dispatch.",
    selectors: WORK_CONTEXT_COMMAND_ROUTES.map((item) => item.selector),
  };
  const selector = requested.toLowerCase().replace(/\s+/g, " ");
  const selected = WORK_CONTEXT_COMMAND_ROUTES.find((item) => item.selector === selector);
  if (!selected) return {
    command: requested,
    matched: false,
    syntax: GENERAL_SYNTAX,
    note: "No exact command selector matched. Do not perform a mutating operation; use the selector catalog or ask the user to clarify.",
    selectors: WORK_CONTEXT_COMMAND_ROUTES.map((item) => item.selector),
  };
  const topicGuidance = TOPICS[selected.topic];
  if (!topicGuidance) throw new Error(`Missing work-context help topic: ${selected.topic}`);
  const guidance = [...COMMON_GUIDANCE, ...topicGuidance];
  return {
    command: requested,
    matched: true,
    selector: selected.selector,
    syntax: `/wc ${selected.syntax}`,
    tool: selected.tool,
    topic: selected.topic,
    guidance,
    note: guidance.join(" "),
  };
}
