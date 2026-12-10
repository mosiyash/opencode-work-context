import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { FileStorage, atomicWrite, withLock, defaultConfig, loadConfig } from "./storage.js";
import { ERROR_CODES, WorkContextError, fail } from "./errors.js";
import { event, reduceSessions, activeSession, assertActive, nativeSessionId, openCodeSessionAffinity } from "./sessions.js";
import { diagnoseSessionAssociations } from "./session-diagnostics.js";
import { generateProjections, renderSessions } from "./projections.js";
import { nextKnowledgeId, parseKnowledge, renderKnowledge, validateKnowledgeInput, validateKnowledgeRecords } from "./knowledge.js";
import { normalizeStageId, normalizeWorkspaceId } from "./identifiers.js";
import { isDependencySatisfied } from "./stage-status.js";
import { CandidateStore } from "./candidates.js";
import { DeliveryStore } from "./delivery.js";
import { doctorDelivery as runDeliveryDoctor } from "./delivery-doctor.js";
import { applyExecutionItemPatch, applyExecutionTextPatchItems, assertExecutionSize, EXECUTION_SECTIONS, executionInputUsesItems, executionItems, executionItemsFromState, executionPatchUsesItems, executionReadModel, executionSchemaFor, normalizeExecutionItemState, normalizeExecutionState } from "./stage-execution.js";
import { CAPABILITY_CLASSIFICATIONS, CAPABILITY_DEPTHS, CAPABILITY_PROFILES, capabilityProfileMode, capabilityRecommendations, configureCapabilityMappings, readCapabilityMappings, resetCapabilityMappings, validateCapabilityMappings } from "./capability-profiles.js";
import { acknowledgeGitCommit, gitPublicationReceipt, initializeGitCheckpoint } from "./git-acknowledgement.js";
import { acquireGitIndexGuard, capturePaths, commitPatch, gitPublicationSafety, isCommitAncestor, isCommitReachableFromRef, recoverPublishedIndex, repositoryState, rollbackCommitRef, syncIndexPaths, synchronizePublishedIndex } from "./git-candidates.js";
import { enqueueIntegrationNotice } from "./integration-notices.js";
import { DependencyHandoffStore } from "./dependency-handoffs.js";
import { commandHelp } from "./command-help.js";
import { ResearchStore, normalizeResearchSession } from "./research.js";

const actor = (options) => options.actor || "OpenCode";
const indexSyncDiagnostic = (status) => status === "skipped_concurrent_change"
  ? "The commit was created, but the ordinary index changed concurrently and was left untouched. Do not retry the commit; inspect HEAD and the ordinary index read-only."
  : "The commit was created, but ordinary-index synchronization failed. Do not retry or amend the commit; inspect HEAD and the ordinary index read-only.";
const candidateCommitIndexResult = (data, indexSync) => {
  if (indexSync.status === "synced") return { ...data, commit_created: true, index_sync: indexSync };
  const status = indexSync.status === "skipped_concurrent_change"
    ? ERROR_CODES.COMMIT_CREATED_INDEX_CHANGED
    : ERROR_CODES.COMMIT_CREATED_INDEX_SYNC_FAILED;
  return { ...data, status, candidate_status: "committed", commit_created: true, index_sync: indexSync, diagnostic: indexSyncDiagnostic(indexSync.status) };
};
const commitAllIndexResult = (data, indexSync) => {
  const base = { ...data, commit_created: true, index_sync: indexSync };
  if (indexSync.status === "synced") return base;
  const status = indexSync.status === "skipped_concurrent_change"
    ? ERROR_CODES.COMMIT_CREATED_INDEX_CHANGED
    : ERROR_CODES.COMMIT_CREATED_INDEX_SYNC_FAILED;
  return { ...base, status, candidate_status: "committed", diagnostic: indexSyncDiagnostic(indexSync.status) };
};
const completionGitErrorCodes = new Set([
  ERROR_CODES.GIT_UNAVAILABLE,
  ERROR_CODES.NOT_GIT_REPOSITORY,
  ERROR_CODES.CANDIDATE_INVALID_PATCH,
  ERROR_CODES.CANDIDATE_UNSUPPORTED,
  ERROR_CODES.CANDIDATE_STALE_BASE,
  ERROR_CODES.CANDIDATE_CONFLICT,
  ERROR_CODES.CANDIDATE_DETACHED_HEAD,
  ERROR_CODES.CANDIDATE_COMMIT_FAILED,
]);
const completionGitError = (error) => {
  if (error?.code === ERROR_CODES.CANDIDATE_REF_RACE) {
    return new WorkContextError(ERROR_CODES.EXECUTION_COMPLETION_REF_RACE, "Branch changed while publishing the Current completion commit", { cause: error.code, ...error.details });
  }
  if (completionGitErrorCodes.has(error?.code)) {
    return new WorkContextError(ERROR_CODES.EXECUTION_COMPLETION_COMMIT_FAILED, "Cannot publish the Current completion commit", { cause: error.code, ...error.details });
  }
  return error;
};
const completionCommitMessage = ({ workspace, stage, currentItem, executionRevision, publicationCommit }) => [
  `Complete work-context Current ${workspace}/${stage}`,
  "",
  `Work-Context-Item: ${currentItem.id}`,
  `Work-Context-Execution-Revision: ${executionRevision}`,
  `Work-Context-Publication: ${publicationCommit}`,
].join("\n");
const completionGitLockRequired = "INTERNAL_EXECUTION_COMPLETION_GIT_LOCK_REQUIRED";
const completionPublicationFile = (storage) => path.join(storage.personalRoot, "completion-publication.json");
const writeCompletionPublication = (storage, value) => atomicWrite(completionPublicationFile(storage), `${JSON.stringify(value, null, 2)}\n`);
const clearCompletionPublication = (storage) => fs.rmSync(completionPublicationFile(storage), { force: true });
const readCompletionPublication = (storage) => {
  const file = completionPublicationFile(storage);
  if (!fs.existsSync(file)) return null;
  let value;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { fail(ERROR_CODES.STORAGE_ERROR, "Invalid completion publication recovery record"); }
  if (!value || value.schema !== 1 || typeof value.workspace !== "string" || !/^\d{6}$/.test(value.workspace)
    || typeof value.stage !== "string" || !/^\d{2}$/.test(value.stage)
    || !value.publication || typeof value.publication.commit !== "string" || !/^[0-9a-f]{40,64}$/.test(value.publication.commit)
    || typeof value.publication.branch !== "string" || !value.publication.branch.startsWith("refs/heads/")
    || !value.record || value.record.workspace !== value.workspace || value.record.stage !== value.stage) {
    fail(ERROR_CODES.STORAGE_ERROR, "Invalid completion publication recovery record");
  }
  return value;
};
const indexSyncPublicationFile = (storage) => path.join(storage.personalRoot, "index-sync-publication.json");
const writeIndexSyncPublication = (storage, value) => atomicWrite(indexSyncPublicationFile(storage), `${JSON.stringify(value, null, 2)}\n`);
const clearIndexSyncPublication = (storage) => fs.rmSync(indexSyncPublicationFile(storage), { force: true });
const readIndexSyncPublication = (storage) => {
  const file = indexSyncPublicationFile(storage);
  if (!fs.existsSync(file)) return null;
  let value;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { fail(ERROR_CODES.STORAGE_ERROR, "Invalid pending ordinary-index synchronization record"); }
  if (!value || value.schema !== 1 || typeof value.branch !== "string" || !value.branch.startsWith("refs/heads/")
    || !/^[0-9a-f]{40,64}$/.test(value.commit || "") || !/^[0-9a-f]{40,64}$/.test(value.previous_head || "")
    || !/^[0-9a-f]{64}$/.test(value.content_hash || "") || !/^[0-9a-f]{40,64}$/.test(value.index_tree || "")
    || (value.candidate_record !== undefined && (!value.candidate_record || typeof value.candidate_record !== "object"))
    || (value.candidate_patch !== undefined && typeof value.candidate_patch !== "string")) {
    fail(ERROR_CODES.STORAGE_ERROR, "Invalid pending ordinary-index synchronization record");
  }
  return value;
};
const directDependents = (stages, sourceStage) => stages.filter((item) => item.depends_on.includes(sourceStage)).map((item) => item.stage).sort();
const dependencyEpochs = (stage, timestamp) => ({
  ...Object.fromEntries((stage.depends_on || []).map((dependency) => [dependency, { generation: 1, added_at: stage.created_at || timestamp }])),
  ...(stage.dependency_epochs || {}),
});
const targetGenerations = (stages, sourceStage, targets) => Object.fromEntries(targets.map((target) => {
  const dependent = stages.find((stage) => stage.stage === target);
  return [target, dependent.dependency_epochs?.[sourceStage]?.generation || 1];
}));
const assertProspectiveDependencyGraph = (stages) => {
  const byId = new Map(stages.map((stage) => [stage.stage, stage]));
  const visiting = new Set();
  const visited = new Set();
  const visit = (stage) => {
    if (visiting.has(stage)) fail(ERROR_CODES.DEPENDENCY_CYCLE, "Stage dependency cycle detected", { stage });
    if (visited.has(stage)) return;
    visiting.add(stage);
    for (const dependency of byId.get(stage).depends_on) {
      if (!byId.has(dependency)) fail(ERROR_CODES.NOT_FOUND, `Stage dependency not found: ${dependency}`, { dependency });
      visit(dependency);
    }
    visiting.delete(stage);
    visited.add(stage);
  };
  for (const stage of byId.keys()) visit(stage);
};
const assertDependencyMutationStage = (stage, role) => {
  if (!["planned", "in_progress"].includes(stage.status)) fail(ERROR_CODES.INVALID_STATE, `${role} stage must be planned or in progress`, { stage: stage.stage, status: stage.status });
};
const boundedList = (value, name) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20 || value.some((item) => typeof item !== "string" || !item.trim() || item.trim().length > 500)) fail(ERROR_CODES.INVALID_ARGUMENT, `${name} must contain at most 20 bounded non-empty strings`);
  return value.map((item) => item.trim());
};
const enqueueCoverageNotices = (storage, publication) => {
  const coverage = publication?.candidate_record?.coverage;
  if (!coverage) return { queued: 0, skipped: 0 };
  let queued = 0;
  for (const entry of coverage.entries) {
    if (enqueueIntegrationNotice(storage.projectRoot, {
      workspace: publication.candidate_record.workspace,
      stage: entry.stage,
      candidate: publication.candidate_record.candidate,
      commitHash: publication.commit,
      currentItemId: entry.current_item_id,
      selectedStages: coverage.entries.map((item) => item.stage),
      personalRoot: storage.personalRoot,
    })) queued += 1;
  }
  return { queued, skipped: coverage.entries.length - queued };
};
const workspaceMode = (data) => data.mode || "standard";
const COMMIT_MODES = ["manual", "per_item"];
const workspaceCommitMode = (data) => data.commit_mode || "manual";
const effectiveCommitMode = (workspace, stage) => ({
  mode: stage.commit_mode || workspaceCommitMode(workspace),
  source: stage.commit_mode ? "stage" : "workspace",
});
const assertCommitMode = (value, name = "commit mode") => {
  if (!COMMIT_MODES.includes(value)) fail(ERROR_CODES.INVALID_ARGUMENT, `${name} must be one of: ${COMMIT_MODES.join(", ")}`);
};
const assertCapabilityProfile = (value, name) => {
  if (value !== undefined && value !== null && !CAPABILITY_PROFILES.includes(value)) fail(ERROR_CODES.INVALID_ARGUMENT, `${name} must be one of: ${CAPABILITY_PROFILES.join(", ")}`);
};
const assertCapabilityDepth = (value, name) => {
  if (value !== undefined && value !== null && !CAPABILITY_DEPTHS.includes(value)) fail(ERROR_CODES.INVALID_ARGUMENT, `${name} must be one of: ${CAPABILITY_DEPTHS.join(", ")}`);
};
const assertCapabilityClassification = (value) => {
  if (value !== undefined && !CAPABILITY_CLASSIFICATIONS.includes(value)) fail(ERROR_CODES.INVALID_ARGUMENT, `classification must be one of: ${CAPABILITY_CLASSIFICATIONS.join(", ")}`);
};
const capabilityData = (storage, stage) => ({ mode: capabilityProfileMode(storage), ...(stage.execution_profile ? { execution_profile: stage.execution_profile } : {}), ...(stage.execution_depth ? { execution_depth: stage.execution_depth } : {}), ...(stage.execution_classification ? { execution_classification: stage.execution_classification } : {}), ...(stage.review_profile ? { review_profile: stage.review_profile } : {}) });
const activeKnowledge = (records) => records
  .filter((record) => record.status === "active")
  .map(({ id: knowledgeId, title, kind, text, sources, freshness }) => ({ id: knowledgeId, title, kind, text, sources, ...(freshness === "needs_review" ? { freshness } : {}) }));
const body = (title, goal = "", prompt = "") => `# ${title}\n\n${goal ? `## Goal\n\n${goal}\n` : ""}${prompt ? `\n## Prompt\n\n${prompt}\n` : ""}`;
const stageBody = (record, title, goal, prompt = record.data.prompt || "") => {
  const result = record.body.match(/\n## Result\s*\n[\s\S]*?(?=\n## (?:Reopen|Archive) History|$)/)?.[0] || "";
  const reopenHistory = record.body.match(/\n## Reopen History[\s\S]*?(?=\n## (?:Result|Archive History)|$)/)?.[0] || "";
  const archiveHistory = record.body.match(/\n## Archive History[\s\S]*?(?=\n## (?:Result|Reopen History)|$)/)?.[0] || "";
  return `${body(title, goal, prompt).trimEnd()}${result}${reopenHistory}${archiveHistory}`;
};
const stageResult = (record) => record.body.match(/\n## Result\s*\n([\s\S]*?)(?=\n## (?:Reopen|Archive) History|$)/)?.[1]?.trim() ?? null;
const preservedStageResult = (record) => stageResult(record)
  || [...(record.data.reopen_history || [])].reverse().find((entry) => entry.previous_result)?.previous_result
  || null;
const appendHistory = (bodyText, heading, entry) => `${bodyText.trimEnd()}${bodyText.includes(`\n## ${heading}\n`) ? "" : `\n\n## ${heading}\n`}\n- ${entry}\n`;
const automaticFinishAllowed = (storage, workspace) => /(?:^|\n)AUTO_STAGE_FINISH:\s*allowed\s*$/mi.test(storage.readStage(workspace, "01").data.prompt || "");
const resumeConfirmationRequired = (prompt) => /(?:^|\r?\n)RESUME_CONFIRMATION: required(?=\r?\n|$)/.test(prompt || "");
const startupWorkflowPolicy = (commitMode = { mode: "manual" }) => ({
  mode: "startup",
  guidance: commitMode.mode === "per_item" ? [
    "A shared dirty worktree and concurrent stages are expected; stages do not own files or commits.",
    "When changes appear mixed or overlapping, report only a bounded, explicitly uncertain list of likely affected stages supported by deterministic local evidence; never infer file or hunk ownership.",
    "Work only on the authoritative Current execution item. Native OpenCode Todos never replace the work-context ledger or authorize Queued work.",
    "Before each direct commit or candidate fallback, read the effective commit mode again. Proceed only while per_item remains effective.",
    "Inspect pending candidates related to this stage, then assess direct publication of the explicit Current-item patch first.",
    "Only a ready exact candidate explicitly related to this stage may ordinarily substitute when direct publication is unsafe but the patch is separable. Shared foundation and unconfirmed integration candidates do not satisfy Current completion.",
    "A committed integration candidate satisfies publication only when explicit coverage still names this exact Current item. Do not republish or reconstruct provenance; perform remaining verification and complete Current separately.",
    "Never convert an exact candidate into a multi-stage boundary automatically. Explicit user direction and the dedicated coverage confirmation are required.",
    "After a direct commit, reconcile any stale related candidate intent before completing Current.",
    "A true patch or merge conflict, failed required verification, or incoherent boundary is a blocker; record it and do not complete Current.",
  ] : [
    "A shared dirty worktree and concurrent stages are expected; stages do not own files or commits.",
    "When changes appear mixed or overlapping, report only a bounded, explicitly uncertain list of likely affected stages supported by deterministic local evidence; never infer file or hunk ownership.",
    "Capture ready work promptly as an explicit commit candidate while unrelated work remains in progress.",
    "Once a coherent commit intent exists, create or refresh its draft candidate before switching stages or handing off so pending publication remains visible in related stage context.",
    "On resume, inspect related pending candidates before creating a duplicate or starting another commit boundary.",
    "Choose an exact candidate when separable, a shared foundation candidate when several stages use one change, or an integration candidate when intertwined changes form one coherent reviewable result.",
    "Mixed-stage provenance or complete files containing unrelated stage work are not reasons to stop, require prior commits, or reconstruct ownership after the fact.",
    "Stop only for a concrete patch conflict, an incoherent candidate boundary, or failed required verification, and report it explicitly.",
  ],
});
const startupWorkflowInstruction = (policy) => policy ? `\n\nStartup workflow policy:\n${policy.guidance.map((item) => `- ${item}`).join("\n")}` : "";
const resumePresentationInstruction = ({ confirmationRequired }) => `Before doing any work, give the user a concise context summary:
- Use the user's language.
- Name the stage without reporting workspace IDs, stage IDs, session UUIDs, ordinals, ok flags, or absent error codes.
- Add a short "Goal" section that restates presentation.goal in plain, non-technical language.
- When presentation.scope contains several clear deliverables, add "In this stage we will" with 2-5 short outcome-oriented bullets. Derive them only from the saved prompt, previous result, and workspace knowledge; do not invent scope. Omit this block for a small stage.
- Mention previous progress only when presentation.previous_result or presentation.previous_session_summary contains useful information.
- State the immediate next action in one sentence.
${confirmationRequired ? "- Ask for the explicitly required confirmation and wait before inspecting or changing application code." : "- Then continue with the work immediately. Do not ask for generic confirmation; ask a focused question only when an unresolved decision genuinely blocks progress."}`;
const scopeDecisionInstruction = `

Scope decision policy:
- Continue immediately for a coherent vertical slice. Migration, persistence, backend or use-case logic, UI, authorization, audit, tests, and documentation may all be necessary parts of one outcome; their presence or number alone does not make a stage too broad.
- Treat scope as an unresolved decision only when the complete context contains several materially independent user outcomes, some can be deferred without making the primary outcome useless, and choosing full versus minimal scope materially changes the product or architecture contract or prevents an honest Current item. Do not use keyword, file, entity, table, or bullet counts. Do not ask again when the prompt or a recorded execution decision already confirms the full scope as intentional and coherent, unless the scope materially changes.
- Before application-code changes for unresolved scope, use the user's language to group the actual workload into 3-7 outcome-oriented blocks, propose one concrete minimal vertical slice without discarding requirements, and ask one focused question: implement the full scope, or accept the minimal slice and preserve the rest as planned stages. This is not a generic approval gate and never authorizes automatic simplification.
- If full scope is confirmed, record that decision in the current stage execution decisions, create an ordered Current/Queued checklist, and proceed without repeating the scope question absent a material change.
- If the minimal slice is selected, clarify only genuinely ambiguous boundaries. Preserve the original saved prompt; record the accepted current outcome and non-goals in execution scope and decisions. Separate confirmed deferred outcomes from rejected or speculative ideas. Before implementation, create one or more coherent confirmed deferred outcomes with work_context_add_stage as autonomous planned, session-neutral stages; omit enterCurrentSession. Never create stages for rejected or merely speculative work, and never turn unconfirmed ideas into backlog.
- Add dependencies only for real sequencing requirements between working stages; dependency edges point from dependent to dependency, and Planning stage 01 is never a dependency. Report the created backlog before implementation. External tracker issues are optional separate actions that require explicit user agreement.
- Stage creation calls are individually transactional, not batch-atomic. If persistence partially fails, report exactly what was and was not created, safely retry only missing operations or record a concrete blocker, and do not claim the backlog is saved or start implementation until all confirmed deferred work is persisted or the user explicitly permits proceeding without it.`;
const executionInstruction = (record) => {
  if (!record) return "";
  const execution = executionReadModel(record);
  const current = execution.current ? `\nCurrent checklist item: ${execution.current.text}${execution.current.details ? `\nCurrent checklist details: ${execution.current.details}` : ""}` : "\nCurrent checklist item: none";
  const queued = execution.queued.length
    ? `\nQueued checklist items: ${execution.queued.map((item) => item.text).join(" | ")}`
    : "\nQueued checklist items: none";
  return `\n\nCurrent stage execution state:${current}${queued}\n${JSON.stringify(execution, null, 2)}\nTreat this bounded stage-local ledger as the current operational checkpoint. Work only on the Current checklist item by default. Do not combine Queued items into the same change set unless the user explicitly asks. Update it after meaningful scope changes, decisions, substantial work, blockers, or verification changes, and before handoff; do not update it for trivial tool calls.`;
};
const commitModeInstruction = (commitMode) => {
  if (commitMode.mode !== "per_item") return "";
  return `\n\nChecklist commit policy: per_item (${commitMode.source}). This is persistent authorization to publish an explicit, coherent Current-item patch; it never authorizes unrelated changes. Immediately before each direct commit or candidate fallback, call work_context_read_effective_commit_mode and proceed only if it still returns per_item. Before completing Current, define its explicit patch boundary and run relevant verification. When a direct commit is safe, create it, then call work_context_acknowledge_commit to bind publication to Current before complete-current. Candidate publication remains separate. A committed exact candidate related only to this stage records the same Current-bound evidence automatically. A committed integration candidate is a narrow substitute only when explicit durable coverage still names this exact Current item; do not publish it again. Ordinary integration relations are traceability-only. In mandatory startup per-item mode, complete-current publishes a second metadata-only commit containing the resulting execution revision; it never includes unrelated paths. A true patch or merge conflict, failed verification, or incoherent boundary is a blocker: record it and do not complete Current.`;
};
const mandatoryChecklist = (workspaceRecord, stage, commitMode) => stage !== "01" && workspaceMode(workspaceRecord) === "startup" && commitMode.mode === "per_item";
const mandatoryChecklistInstruction = (execution) => {
  const current = execution ? executionReadModel(execution).current : null;
  if (!current) return `\n\nMandatory startup per-item checklist: no Current item exists. Do not inspect or modify application code. First create or repair the authoritative work-context execution ledger with one bounded Current item and ordered Queued items. Native OpenCode Todos do not replace this ledger.`;
  return `\n\nMandatory startup per-item checklist: work only on Current (${current.text}). Do not begin a Queued item. After implementation, record verification, re-read effective commit mode, publish the exact Current patch, record publication when using a direct commit, then call complete-current to publish the metadata-only completion commit. A successful complete-current promotes the next item from Queued to Current: continue that promoted Current immediately in the same turn unless a blocker, an explicit handoff, or the completed user request requires stopping. Never treat complete-current itself as a stop boundary. Native OpenCode Todos do not replace this ledger.`;
};
const deliveryPlanningInstruction = `\n\nDelivery planning policy:\n- When the user asks how to deploy, treat this as workspace-level delivery planning across all relevant committed changes, not as ownership by the current stage.\n- Inspect the exact commit range and the repository's own deployment documentation, scripts, infrastructure, migrations, container definitions, configuration examples, and CI before proposing commands.\n- Produce an ordered plan covering prerequisites, deployment, verification, rollback, and unresolved blockers. Ask one focused question when the target environment or baseline is genuinely ambiguous.\n- Never persist secret values. Mention only required secret or configuration names.\n- Never mark delivery from a successful commit or push alone. Use explicit delivery confirmation only after the user confirms that the target environment was updated successfully.`;
const researchLifecycleInstruction = `\n\nResearch knowledge policy:\n- Before delegating project-related research, call work_context_prepare_research with a concise task. Use the returned bounded knowledge and receipt as parent context; do not ask a subagent to persist its report.\n- After reviewing the report, call work_context_close_research exactly once with an explicit disposition: create, update, confirm, supersede, conflict, or no_durable_findings. Never infer task completion from idle events or persist raw reports.\n- Technical knowledge anchors are checked against current worktree bytes during preparation. needs_review is warning context; blocking enforcement applies only to closure and must be resolved through an explicit disposition.`;
const assertOpenCodeSessionAvailable = (events, opencodeSessionId, workspace, stage) => {
  if (!opencodeSessionId) return;
  const affinity = openCodeSessionAffinity(events, opencodeSessionId);
  if (!affinity || (affinity.workspace === workspace && affinity.stage === stage)) return;
  fail(
    ERROR_CODES.CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED,
    "The current OpenCode session has immutable affinity to another work-context stage",
    {
      current_workspace: affinity.workspace,
      current_stage: affinity.stage,
      current_stage_session_id: affinity.session_id,
      requested_workspace: workspace,
      requested_stage: stage,
      next_action: "Open a separate OpenCode session for the requested stage. Handoff, close, finish, abandon, and archive do not transfer this session's stage affinity.",
    },
  );
};
const assertNoSymlinkPath = (file) => { let current = path.parse(file).root; for (const part of file.slice(current.length).split(path.sep).filter(Boolean)) { current = path.join(current, part); try { if (fs.lstatSync(current).isSymbolicLink()) fail(ERROR_CODES.STORAGE_ERROR, `Symlink path component is not supported: ${current}`); } catch (error) { if (error.code !== "ENOENT") throw error; break; } } };

function parseIssue(url) {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) fail(ERROR_CODES.INVALID_ISSUE_URL, "Expected a supported tracker issue URL");
    let match = parsed.pathname.match(/^\/(.+)\/-\/(?:issues|work_items)\/(\d+)\/?$/);
    if (match) return { url: parsed.toString(), provider: "gitlab", project: match[1], iid: Number(match[2]) };
    match = parsed.pathname.match(/^\/([^/]+\/[^/]+)\/issues\/(\d+)\/?$/);
    if (match) return { url: parsed.toString(), provider: "github", project: match[1], iid: Number(match[2]) };
    match = parsed.pathname.match(/^\/browse\/([A-Za-z][A-Za-z0-9]+-\d+)\/?$/);
    if (match) return { url: parsed.toString(), provider: "jira", project: match[1].split("-")[0], key: match[1] };
    fail(ERROR_CODES.INVALID_ISSUE_URL, "Expected a supported tracker issue URL");
  } catch (error) {
    if (error.code === ERROR_CODES.INVALID_ISSUE_URL) throw error;
    fail(ERROR_CODES.INVALID_ISSUE_URL, "Invalid issue URL");
  }
}

export class WorkContext {
  constructor(storage, options = {}) {
    this.storage = storage.configure(options.initialize !== false);
    this.options = options;
  }

  static open(projectRoot, options = {}) {
    const root = path.resolve(projectRoot);
    const configDir = path.join(root, ".work-context");
    assertNoSymlinkPath(configDir);
    if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
    const configFile = path.join(configDir, "config.yaml");
    assertNoSymlinkPath(configFile);
    if (!fs.existsSync(configFile)) atomicWrite(configFile, defaultConfig());
    return new WorkContext(new FileStorage(root, { ...loadConfig(root), ...(options.config || {}) }), options);
  }

  static openExisting(projectRoot, options = {}) {
    const root = path.resolve(projectRoot);
    assertNoSymlinkPath(path.join(root, ".work-context"));
    assertNoSymlinkPath(path.join(root, ".work-context", "config.yaml"));
    return new WorkContext(new FileStorage(root, { ...loadConfig(root), ...(options.config || {}) }), { ...options, initialize: false });
  }

  static doctorDelivery(projectRoot, options = {}) {
    return { ok: true, data: runDeliveryDoctor(projectRoot, options) };
  }

  writeEvents(events) {
    this.storage.assertWriteAllowed();
    this.storage.appendEvents(events);
    atomicWrite(path.join(this.storage.personalRoot, "SESSIONS.md"), renderSessions(reduceSessions(this.storage.readEvents())));
  }

  transact(name, fn, options = {}) {
    // All mutating operations update the shared sessions.jsonl, so they need one lock.
    this.storage.assertWriteAllowed();
    this.storage.assertSafeRoots();
    return withLock(this.storage.lockPath("write"), () => {
      this.storage.assertNoSymlinks();
      const pendingCompletion = readCompletionPublication(this.storage);
      const pendingIndexSync = readIndexSyncPublication(this.storage);
      if (pendingCompletion) {
        const reachable = isCommitReachableFromRef(this.storage.projectRoot, pendingCompletion.publication.commit, pendingCompletion.publication.branch);
        this.storage.recoverTransaction();
        writeCompletionPublication(this.storage, pendingCompletion);
        if (reachable) {
          this.storage.writeStageExecution(pendingCompletion.workspace, pendingCompletion.stage, pendingCompletion.record);
          const indexSync = syncIndexPaths(this.storage.projectRoot, [this.storage.stageExecutionFile(pendingCompletion.workspace, pendingCompletion.stage)], {
            expectedHead: pendingCompletion.publication.previous_head,
            targetHead: pendingCompletion.publication.commit,
            expectedBranch: pendingCompletion.publication.branch,
          });
          if (!["synced", "not_needed"].includes(indexSync.status)) {
            fail(ERROR_CODES.EXECUTION_COMPLETION_UNSAFE_GIT_STATE, "Recovered completion commit still requires safe ordinary-index synchronization", { index_sync: indexSync });
          }
        }
        clearCompletionPublication(this.storage);
      } else this.storage.recoverTransaction();
      if (pendingIndexSync) {
        writeIndexSyncPublication(this.storage, pendingIndexSync);
        const reachable = isCommitReachableFromRef(this.storage.projectRoot, pendingIndexSync.commit, pendingIndexSync.branch);
        if (reachable && pendingIndexSync.candidate_record) this.candidates().write(pendingIndexSync.candidate_record, pendingIndexSync.candidate_patch ?? null);
        const indexSync = recoverPublishedIndex(this.storage.projectRoot, pendingIndexSync);
        if (indexSync.status === "failed" || indexSync.reason === "index_locked") {
          fail(ERROR_CODES.CANDIDATE_COMMIT_FAILED, "Pending ordinary-index synchronization could not be recovered safely", { index_sync: indexSync });
        }
        clearIndexSyncPublication(this.storage);
      }
      this.storage.assertNoSymlinks();
      const snapshot = this.storage.snapshot();
      this.storage.writeTransaction(snapshot);
      let result;
      try { result = fn(); this.storage.clearTransaction(); }
      catch (error) {
        let resolution;
        try { resolution = options.onFailure?.(error); }
        catch (resolutionError) { this.storage.restore(snapshot); this.storage.clearTransaction(); throw resolutionError; }
        if (!resolution?.preserve) this.storage.restore(snapshot);
        this.storage.clearTransaction();
        throw resolution?.error || error;
      }
      return options.afterCommit ? options.afterCommit(result) : result;
    }, { session: this.options.sessionId, owner: actor(this.options) });
  }

  listWorkspaces() {
    this.storage.assertNoSymlinks();
    if (!fs.existsSync(this.storage.root)) return { ok: true, data: [] };
    const data = fs.readdirSync(this.storage.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{6}$/.test(entry.name))
      .map((entry) => {
        const data = this.storage.readWorkspace(entry.name).data;
        return { ...data, mode: workspaceMode(data), commit_mode: workspaceCommitMode(data) };
      });
    return { ok: true, data };
  }

  listStages(workspace) {
    this.storage.assertNoSymlinks();
    workspace = normalizeWorkspaceId(workspace);
    const dir = path.join(this.storage.workspaceDir(workspace), "stages");
    if (!fs.existsSync(dir)) fail(ERROR_CODES.NOT_FOUND, "Workspace not found");
    const stages = fs.readdirSync(dir).filter((file) => /^\d{2}\.md$/.test(file)).sort().map((file) => {
      const stage = this.storage.readStage(workspace, file.slice(0, 2)).data;
      return { ...stage, description: stage.goal };
    });
    const ids = new Set(stages.map((item) => item.stage));
    for (const stage of stages) if (stage.delegation && !ids.has(stage.delegation.dependent_stage)) fail(ERROR_CODES.STORAGE_ERROR, `Missing delegation dependent stage: ${stage.delegation.dependent_stage}`);
    const visiting = new Set();
    const visited = new Set();
    const visit = (stage) => {
      if (visiting.has(stage)) fail(ERROR_CODES.STORAGE_ERROR, "Stage dependency cycle detected");
      if (visited.has(stage)) return;
      visiting.add(stage);
      for (const dependency of stages.find((item) => item.stage === stage).depends_on) {
        if (!ids.has(dependency)) fail(ERROR_CODES.STORAGE_ERROR, `Missing stage dependency: ${dependency}`);
        visit(dependency);
      }
      visiting.delete(stage); visited.add(stage);
    };
    for (const stage of ids) visit(stage);
    const workspaceData = this.storage.readWorkspace(workspace).data;
    return { ok: true, data: { workspace, title: workspaceData.title, status: workspaceData.status, mode: workspaceMode(workspaceData), commit_mode: workspaceCommitMode(workspaceData), stages, sessions: reduceSessions(this.storage.readEvents()).filter((session) => session.workspace === workspace) } };
  }

  finishWorkspace(workspace) {
    workspace = normalizeWorkspaceId(workspace);
    return this.transact(`workspace-${workspace}`, () => {
      const record = this.storage.readWorkspace(workspace);
      const stages = this.listStages(workspace).data.stages;
      if (record.data.status === "cancelled") fail(ERROR_CODES.INVALID_STATE, "Cancelled workspace cannot be finished", { workspace, status: record.data.status });
       const incompleteStages = stages.filter((stage) => stage.status !== "completed" && stage.status !== "archived");
      if (incompleteStages.length) fail(ERROR_CODES.INVALID_STATE, "All workspace stages must be completed before finishing", {
        workspace,
        incompleteStages: incompleteStages.map(({ stage, title, description, status }) => ({ stage, title, description, status })),
      });
      if (record.data.status === "completed") return this.result({ workspace, status: "completed", stages }, []);
      record.data.status = "completed";
      record.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.workspaceFile(workspace), record.data, record.body);
      generateProjections(this.storage);
      return this.result({ workspace, status: "completed", stages }, [workspace]);
    });
  }

  reopenWorkspace(workspace, reason) {
    workspace = normalizeWorkspaceId(workspace);
    if (!reason?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Reopen reason is required");
    return this.transact(`workspace-${workspace}`, () => {
      const record = this.storage.readWorkspace(workspace);
      if (record.data.status !== "completed") fail(ERROR_CODES.INVALID_STATE, "Only completed workspaces can be reopened", { status: record.data.status });
      const reopenedAt = new Date().toISOString();
      const entry = { at: reopenedAt, reason: reason.trim(), actor: actor(this.options) };
      record.data.status = "in_progress";
      record.data.reopen_history = [...(record.data.reopen_history || []), entry];
      record.data.updated_at = reopenedAt;
      this.storage.writeMarkdown(this.storage.workspaceFile(workspace), record.data, appendHistory(record.body, "Reopen History", `${reopenedAt}: ${reason.trim()}`));
      generateProjections(this.storage);
      return this.result({ workspace, status: "in_progress", reopen: entry }, [workspace]);
    });
  }

  sessionById(sessionId) {
    return reduceSessions(this.storage.readEvents()).find((session) => session.session_id === sessionId) || null;
  }

  sessionByOpenCodeId(opencodeSessionId, workspace = null, stage = null, state = "active") {
    return reduceSessions(this.storage.readEvents()).filter((session) => nativeSessionId(session) === opencodeSessionId
      && (!workspace || session.workspace === workspace)
      && (!stage || session.stage === stage)
      && (!state || session.state === state)).at(-1) || null;
  }

  sessionAffinityByOpenCodeId(opencodeSessionId) {
    return openCodeSessionAffinity(this.storage.readEvents(), opencodeSessionId);
  }

  diagnoseSessionAssociations(opencodeSessionId = null) {
    this.storage.assertNoSymlinks();
    return { ok: true, data: diagnoseSessionAssociations(this.storage.readEvents(), opencodeSessionId) };
  }

  assertDependenciesCompleted(workspace, stageRecord) {
    const stages = this.listStages(workspace).data.stages;
    for (const dependency of stageRecord.data.depends_on) {
      const record = stages.find((item) => item.stage === dependency);
      if (!isDependencySatisfied(record)) fail(ERROR_CODES.INVALID_STATE, `Stage dependency is not completed: ${dependency}`);
    }
  }

  createWorkspace(title, options = {}) {
    if (!title?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Title is required");
    const mode = options.mode === undefined ? "standard" : options.mode;
    if (!["standard", "startup"].includes(mode)) fail(ERROR_CODES.INVALID_ARGUMENT, "Workspace mode must be 'standard' or 'startup'");
    const requestedWorkspace = options.workspace;
    const startSession = options.startSession !== false;
    return this.transact("workspace-create", () => {
      const workspace = requestedWorkspace === undefined ? this.nextWorkspace() : normalizeWorkspaceId(requestedWorkspace);
      const now = new Date().toISOString();
      if (fs.existsSync(this.storage.workspaceDir(workspace))) fail(ERROR_CODES.CONFLICT, "Workspace already exists");
      assertOpenCodeSessionAvailable(this.storage.readEvents(), options.opencodeSessionId, workspace, "01");
      fs.mkdirSync(path.join(this.storage.workspaceDir(workspace), "stages"), { recursive: true });
      this.storage.writeMarkdown(this.storage.workspaceFile(workspace), { schema: 1, workspace, title: title.trim(), status: "in_progress", mode, commit_mode: "manual", created_at: now, updated_at: now, tracker_links: [] }, body(title));
      const planningGoal = "Clarify the work goal and constraints";
      const planningPrompt = "Diagnose and plan the task without functional changes. Planning stage 01 is a continuously available coordination surface, never a prerequisite gate: do not make implementation, research, review, or other working stages depend on it. Discuss possible solutions, record durable workspace-wide facts, decisions, constraints, important files, and risks through explicit knowledge operations, and decompose the work into the following stages. For each new implementation stage, write a separate detailed prompt with local context, concrete actions, constraints, completion criteria, and the expected result; do not duplicate shared knowledge that every stage receives in resume.context.workspace_knowledge. Ask clarifying questions only when genuinely blocked. Stages must remain in progress until the user explicitly requests stage finish. If the user explicitly agrees to automatic completion for this workspace, add the exact standalone line AUTO_STAGE_FINISH: allowed to this Planning-stage prompt.";
      this.storage.writeMarkdown(this.storage.stageFile(workspace, "01"), { schema: 1, workspace, stage: "01", title: "Planning", status: "in_progress", goal: planningGoal, prompt: planningPrompt, depends_on: [], owner: actor(this.options), created_at: now, updated_at: now, tracker_links: [] }, body("Planning", planningGoal, planningPrompt));
       const sessionId = startSession ? options.sessionId || randomUUID() : null;
      const workflowPolicy = mode === "startup" && options.opencodeSessionId ? startupWorkflowPolicy() : null;
        if (startSession) {
          if (this.storage.readEvents().some((item) => item.session_id === sessionId)) fail(ERROR_CODES.CONFLICT, "Session ID already exists");
          this.writeEvents([event("session.started", workspace, "01", 1, sessionId, actor(this.options), { summary: `planning ${title.trim()}`, opencode_session_id: options.opencodeSessionId || null, branch: options.branch || null })]);
          initializeGitCheckpoint(this.storage, { workspace, stage: "01", sessionId });
        }
        generateProjections(this.storage);
       if (!startSession) return this.result({
         workspace,
         mode,
         commit_mode: "manual",
         stage: "01",
         title: "Planning",
         description: planningGoal,
         session_id: null,
         started: false,
         next_action: "start_new_opencode_session_and_resume",
       }, [workspace, "01"]);
      return this.result({
        workspace,
          mode,
          commit_mode: "manual",
        stage: "01",
        session_id: sessionId,
        ordinal: "01/01",
        title: "Planning",
        description: planningGoal,
        prompt: planningPrompt,
        resume: {
          first: true,
          summary: "Starting work on stage 01: Planning.",
          last_session_summary: null,
          context: {
            essence: planningGoal,
            previous: "The previous session did not save a result; the stopping point needs to be clarified.",
            now: planningPrompt,
             workspace_knowledge: [],
             ...(workflowPolicy ? { workflow_policy: workflowPolicy } : {}),
             lifecycle: { automatic_finish_allowed: false },
          },
          next_action: "start_work",
           instruction: `${planningPrompt}${scopeDecisionInstruction}${startupWorkflowInstruction(workflowPolicy)}${deliveryPlanningInstruction}\n\nDo not invoke stage finish unless the user explicitly requests the lifecycle command. Automatic completion is permitted only when lifecycle.automatic_finish_allowed is true, which requires the exact AUTO_STAGE_FINISH: allowed line in this workspace's Planning-stage prompt.`,
        },
      }, [workspace, "01"]);
    });
  }

  renameWorkspace(workspace, title) {
    workspace = normalizeWorkspaceId(workspace);
    if (!title?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Title is required");
    return this.transact(`workspace-${workspace}`, () => {
      const record = this.storage.readWorkspace(workspace);
      const nextTitle = title.trim();
      if (record.data.title === nextTitle) return this.result({ workspace, title: nextTitle }, []);
      record.data.title = nextTitle;
      record.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.workspaceFile(workspace), record.data, body(nextTitle));
      generateProjections(this.storage);
      return this.result({ workspace, title: nextTitle }, [workspace]);
    });
  }

  setWorkspaceMode(workspace, mode) {
    workspace = normalizeWorkspaceId(workspace);
    if (!["standard", "startup"].includes(mode)) fail(ERROR_CODES.INVALID_ARGUMENT, "Workspace mode must be 'standard' or 'startup'");
    return this.transact(`workspace-${workspace}`, () => {
      const record = this.storage.readWorkspace(workspace);
      if (workspaceMode(record.data) === mode && record.data.mode === mode) return this.result({ workspace, mode }, []);
      record.data.mode = mode;
      record.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.workspaceFile(workspace), record.data, record.body);
      generateProjections(this.storage);
      return this.result({ workspace, mode }, [workspace]);
    });
  }

  setWorkspaceCommitMode(workspace, commitMode) {
    workspace = normalizeWorkspaceId(workspace);
    assertCommitMode(commitMode, "commitMode");
    return this.transact(`workspace-${workspace}`, () => {
      const record = this.storage.readWorkspace(workspace);
      if (workspaceCommitMode(record.data) === commitMode && record.data.commit_mode === commitMode) return this.result({ workspace, commit_mode: commitMode }, []);
      record.data.commit_mode = commitMode;
      record.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.workspaceFile(workspace), record.data, record.body);
      generateProjections(this.storage);
      return this.result({ workspace, commit_mode: commitMode }, [workspace]);
    });
  }

  readEffectiveCommitMode(workspace, stage) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    this.storage.assertNoSymlinks();
    const workspaceRecord = this.storage.readWorkspace(workspace).data;
    const stageRecord = this.storage.readStage(workspace, stage).data;
    const effective = effectiveCommitMode(workspaceRecord, stageRecord);
    return { ok: true, data: { workspace, stage, mode: effective.mode, source: effective.source } };
  }

  mandatoryChecklistReminder(workspace, stage) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    const workspaceRecord = this.storage.readWorkspace(workspace).data;
    const stageRecord = this.storage.readStage(workspace, stage).data;
    const commitMode = effectiveCommitMode(workspaceRecord, stageRecord);
    if (!mandatoryChecklist(workspaceRecord, stage, commitMode)) return null;
    return mandatoryChecklistInstruction(this.storage.readStageExecution(workspace, stage)).trim();
  }

  candidates() { return new CandidateStore(this); }
  deliveries() { return new DeliveryStore(this); }
  handoffs() { return new DependencyHandoffStore(this.storage); }
  research() { return new ResearchStore(this); }

  createCandidate(workspace, title, message = null, options = {}) {
    return this.transact("candidate-create", () => this.result(this.candidates().create(workspace, title, message, options), ["local:candidates"]));
  }

  listCandidates(workspace) { return { ok: true, data: this.candidates().list(workspace) }; }

  showCandidate(workspace, candidate) {
    const store = this.candidates();
    workspace = store.assertStartup(workspace);
    return { ok: true, data: store.read(candidate, workspace, true) };
  }

  captureCandidate(workspace, candidate, input) {
    return this.transact("candidate-capture", () => this.result(this.candidates().capture(workspace, candidate, input), ["local:candidates"]));
  }

  previewCandidate(workspace, candidate) { return { ok: true, data: this.candidates().preview(workspace, candidate) }; }

  readyCandidate(workspace, candidate) {
    return this.transact("candidate-ready", () => this.result(this.candidates().setStatus(workspace, candidate, "ready"), ["local:candidates"]));
  }

  confirmCandidateCoverage(workspace, candidate, selectedStages, confirmation) {
    return this.transact("candidate-confirm-coverage", () => this.result(
      this.candidates().confirmCoverage(workspace, candidate, selectedStages, confirmation),
      ["local:candidates"],
    ));
  }

  discardCandidate(workspace, candidate) {
    return this.transact("candidate-discard", () => this.result(this.candidates().setStatus(workspace, candidate, "discarded"), ["local:candidates"]));
  }

  commitCandidate(workspace, candidate, message = undefined, options = {}) {
    this.storage.assertWriteAllowed();
    this.storage.assertSafeRoots();
    // Operations needing both locks always acquire candidate-git before write.
    return withLock(this.storage.lockPath("candidate-git"), () => {
      let publication;
      let preparedIndexSync;
      let indexSync;
      let result;
      try {
        result = this.transact("candidate-commit", () => this.result(this.candidates().commit(workspace, candidate, message, {
          ...options,
          deferIndexSync: true,
          afterVerifiedPublication: (prepared) => { preparedIndexSync = prepared; },
          beforeUpdateRef: (pending) => {
            if (pending.index_sync_guard) writeIndexSyncPublication(this.storage, {
              schema: 1,
              branch: pending.branch,
              commit: pending.commit,
              previous_head: pending.head,
              content_hash: pending.index_sync_guard.content_hash,
              index_tree: pending.index_sync_guard.tree,
              candidate_record: pending.candidate_record,
              candidate_patch: pending.candidate_patch,
            });
            options.beforeUpdateRef?.(pending);
          },
          afterUpdateRef: (published) => {
            publication = published;
            options.afterUpdateRef?.(published);
          },
        }), ["local:candidates"]), {
          afterCommit: (transactionResult) => {
            try { indexSync = synchronizePublishedIndex(this.storage.projectRoot, preparedIndexSync, options); }
            catch (error) { indexSync = { status: "failed", error: error.code || error.message }; }
            if (indexSync.status !== "failed") try { clearIndexSyncPublication(this.storage); } catch {}
            return transactionResult;
          },
        });
      } catch (error) {
        if (publication) {
          try { rollbackCommitRef(this.storage.projectRoot, publication); clearIndexSyncPublication(this.storage); }
          catch (rollbackError) {
            const head = repositoryState(this.storage.projectRoot).head;
            if (isCommitAncestor(this.storage.projectRoot, publication.commit, head)) {
              this.transact("candidate-commit-recovery", () => {
                this.candidates().write(publication.candidate_record, publication.patch);
                return this.result(publication.candidate_record, ["local:candidates"]);
              });
              enqueueCoverageNotices(this.storage, publication);
            }
            throw rollbackError;
          }
        } else clearIndexSyncPublication(this.storage);
        throw error;
      }
      result = { ...result, data: candidateCommitIndexResult(result.data, indexSync) };
      let noticeDelivery;
      try { noticeDelivery = enqueueCoverageNotices(this.storage, publication); }
      catch (error) {
        noticeDelivery = {
          status: "failed",
          queued: 0,
          skipped: publication?.candidate_record?.coverage?.entries?.length || 0,
          error: error.code || error.message,
        };
      }
      return publication?.candidate_record?.coverage ? { ...result, data: { ...result.data, notice_delivery: noticeDelivery } } : result;
    }, { session: this.options.sessionId, owner: actor(this.options) });
  }

  inspectCommitAll(workspace, options = {}) { return { ok: true, data: this.candidates().inspectAll(workspace, options) }; }

  commitAll(workspace, expectedFingerprint, confirmation, options = {}) {
    this.storage.assertWriteAllowed();
    this.storage.assertSafeRoots();
    return withLock(this.storage.lockPath("candidate-git"), () => {
      let publication;
      let preparedIndexSync;
      let indexSync;
      let result;
      try {
        result = this.transact("commit-all", () => this.result(this.candidates().commitAll(workspace, expectedFingerprint, confirmation, {
          ...options,
          deferIndexSync: true,
          afterVerifiedPublication: (prepared) => { preparedIndexSync = prepared; },
          beforeUpdateRef: (pending) => {
            if (pending.index_sync_guard) writeIndexSyncPublication(this.storage, {
              schema: 1,
              branch: pending.branch,
              commit: pending.commit,
              previous_head: pending.head,
              content_hash: pending.index_sync_guard.content_hash,
              index_tree: pending.index_sync_guard.tree,
              candidate_record: pending.candidate_record,
              candidate_patch: pending.candidate_patch,
            });
            options.beforeUpdateRef?.(pending);
          },
          afterUpdateRef: (published) => { publication = published; options.afterUpdateRef?.(published); },
        }), ["local:candidates"]), {
          afterCommit: (transactionResult) => {
            try { indexSync = synchronizePublishedIndex(this.storage.projectRoot, preparedIndexSync, options); }
            catch (error) { indexSync = { status: "failed", error: error.code || error.message }; }
            if (indexSync.status !== "failed") try { clearIndexSyncPublication(this.storage); } catch {}
            return transactionResult;
          },
        });
      } catch (error) {
        if (publication) {
          try { rollbackCommitRef(this.storage.projectRoot, publication); clearIndexSyncPublication(this.storage); }
          catch (rollbackError) {
            const head = repositoryState(this.storage.projectRoot).head;
            if (isCommitAncestor(this.storage.projectRoot, publication.commit, head)) {
              this.transact("commit-all-recovery", () => {
                this.candidates().write(publication.candidate_record, publication.patch);
                return this.result(publication.candidate_record, ["local:candidates"]);
              });
            }
            throw rollbackError;
          }
        } else clearIndexSyncPublication(this.storage);
        throw error;
      }
      return { ...result, data: commitAllIndexResult(result.data, indexSync) };
    }, { session: this.options.sessionId, owner: actor(this.options) });
  }

  readDelivery(workspace, options = {}) { return { ok: true, data: this.deliveries().readContext(workspace, options) }; }

  explainDelivery(workspace, from, to, findings = []) {
    return { ok: true, data: this.deliveries().explain(workspace, { from, to, findings }) };
  }

  doctorDelivery(options = {}) {
    return { ok: true, data: runDeliveryDoctor(this.storage.projectRoot, options) };
  }

  markDelivery(workspace, environment, commit, confirmation) {
    this.storage.assertWriteAllowed();
    this.storage.assertSafeRoots();
    return withLock(this.storage.lockPath("candidate-git"), () => this.transact("delivery-mark", () =>
      this.result(this.deliveries().mark(workspace, environment, commit, confirmation), ["local:delivery"])
    ), { session: this.options.sessionId, owner: actor(this.options) });
  }

  nextWorkspace() {
    const ids = this.listWorkspaces().data.map((workspace) => Number(workspace.workspace));
    return String(Math.max(0, ...ids) + 1).padStart(6, "0");
  }

  startSession(workspace, stage, options = {}) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    const sessionId = options.sessionId || randomUUID();
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const events = this.storage.readEvents();
      assertOpenCodeSessionAvailable(events, options.opencodeSessionId, workspace, stage);
      const stageRecord = this.storage.readStage(workspace, stage);
      this.assertDependenciesCompleted(workspace, stageRecord);
      const current = activeSession(events, workspace, stage);
      if (current) {
        const canTakeOver = options.takeover
          && current.session_id !== sessionId
          && nativeSessionId(current) !== options.opencodeSessionId;
        if (!canTakeOver) fail(ERROR_CODES.ACTIVE_SESSION_EXISTS, "Stage already has an active session");
        this.writeEvents([event("session.handed_off", workspace, stage, current.ordinal, current.session_id, actor(this.options), { reason: "resumed in a new OpenCode session" })]);
      }
      if (["completed", "cancelled", "archived"].includes(stageRecord.data.status)) fail(ERROR_CODES.INVALID_STATE, "Cannot start a session for a terminal stage");
      if (reduceSessions(events).some((session) => session.session_id === sessionId)) fail(ERROR_CODES.CONFLICT, "Session ID already exists");
      const previous = reduceSessions(events).filter((session) => session.workspace === workspace && session.stage === stage);
      const ordinal = previous.length + 1;
      if (stageRecord.data.status === "planned") {
        stageRecord.data.status = "in_progress";
        stageRecord.data.updated_at = new Date().toISOString();
        this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), stageRecord.data, stageRecord.body);
      }
       this.writeEvents([event("session.started", workspace, stage, ordinal, sessionId, actor(this.options), { summary: options.summary || "continued work", opencode_session_id: options.opencodeSessionId || null, branch: options.branch || null })]);
       initializeGitCheckpoint(this.storage, { workspace, stage, sessionId });
      generateProjections(this.storage);
      const previousSession = previous.at(-1) || null;
      const previousSessionSummary = previousSession?.summary && previousSession.summary !== "continued work"
        ? previousSession.summary
        : null;
      const firstResume = previous.length === 0;
      const hasPrompt = Boolean(stageRecord.data.prompt?.trim());
      const confirmationRequired = hasPrompt && resumeConfirmationRequired(stageRecord.data.prompt);
      const previousResult = preservedStageResult(stageRecord);
       const workspaceRecord = this.storage.readWorkspace(workspace).data;
       const workspaceTitle = workspaceRecord.title;
        const commitMode = effectiveCommitMode(workspaceRecord, stageRecord.data);
        const workflowPolicy = workspaceMode(workspaceRecord) === "startup" && options.opencodeSessionId ? startupWorkflowPolicy(commitMode) : null;
       const pendingCandidates = workflowPolicy ? this.candidates().activeProjection(workspace).by_stage[stage] || null : null;
       const committedCoverage = workflowPolicy ? this.candidates().committedCoverageProjection(workspace).by_stage[stage] || null : null;
       const deliveryContext = stage === "01" ? this.deliveries().projection(workspace) : null;
       const hasDeliveryContext = deliveryContext && (deliveryContext.committed.count || deliveryContext.environments.length || deliveryContext.unavailable);
        const workspaceKnowledge = activeKnowledge(this.listKnowledge(workspace).data);
        const execution = this.storage.readStageExecution(workspace, stage);
        const checklistRequired = mandatoryChecklist(workspaceRecord, stage, commitMode);
        const executionCurrent = execution ? executionReadModel(execution).current : null;
       const dependencyContext = stageRecord.data.depends_on.length ? this.handoffs().context(workspace, stage, this.listStages(workspace).data.stages) : null;
       const automaticFinish = automaticFinishAllowed(this.storage, workspace);
        const recommendations = capabilityRecommendations(this.storage, stageRecord.data, readCapabilityMappings(this.storage, { homeDir: this.options.capabilityProfilesHome }));
      return this.result({
        workspace,
        stage,
        session_id: sessionId,
        ordinal: `${stage}/${String(ordinal).padStart(2, "0")}`,
        title: stageRecord.data.title,
        description: stageRecord.data.goal,
        prompt: stageRecord.data.prompt || null,
        resume: {
          first: firstResume,
          summary: firstResume
             ? `Starting work on stage ${stage}: ${stageRecord.data.title}.`
             : `Continuing work on stage ${stage}: ${stageRecord.data.title}. Last recorded summary: ${previousSessionSummary || previousResult || "no saved report"}.`,
          last_session_summary: previousSession?.summary || null,
          presentation: {
            workspace_title: workspaceTitle,
            stage_title: stageRecord.data.title,
            goal: stageRecord.data.goal || stageRecord.data.title,
            scope: stageRecord.data.prompt || null,
            previous_result: previousResult,
             previous_session_summary: previousSessionSummary,
              commit_mode: commitMode,
              ...(execution ? { execution_state: executionReadModel(execution) } : {}),
             ...(recommendations ? { capability_profiles: recommendations } : {}),
          },
          context: {
            essence: stageRecord.data.goal || stageRecord.data.title,
            previous: previousSessionSummary || previousResult || "No previous progress was recorded.",
            now: hasPrompt ? stageRecord.data.prompt : "First clarify the task and work plan with the user.",
             workspace_knowledge: workspaceKnowledge,
              commit_mode: commitMode,
              ...(execution ? { execution_state: executionReadModel(execution) } : {}),
             ...(recommendations ? { capability_profiles: recommendations } : {}),
             ...(pendingCandidates ? { pending_candidates: pendingCandidates } : {}),
             ...(committedCoverage ? { committed_integration_coverage: committedCoverage } : {}),
             ...(stageRecord.data.delegation ? { delegation_contract: stageRecord.data.delegation } : {}),
             ...(dependencyContext ? { dependency_context: dependencyContext } : {}),
            ...(hasDeliveryContext ? { delivery_context: deliveryContext } : {}),
             ...(workflowPolicy ? { workflow_policy: workflowPolicy } : {}),
             lifecycle: { automatic_finish_allowed: automaticFinish },
          },
           next_action: checklistRequired && !executionCurrent ? "initialize_execution" : hasPrompt ? confirmationRequired ? "await_confirmation" : "start_work" : "ask_questions",
           instruction: `${hasPrompt
               ? `${resumePresentationInstruction({ confirmationRequired })}\n\nSaved working prompt:\n${stageRecord.data.prompt}${scopeDecisionInstruction}${executionInstruction(execution)}${startupWorkflowInstruction(workflowPolicy)}${researchLifecycleInstruction}${stage === "01" ? deliveryPlanningInstruction : ""}`
              : `This stage has no non-empty prompt. Give the user a concise plain-language summary of the stage title and goal, then ask focused questions needed to define the intended outcome and scope. Do not inspect or modify application code yet. Do not report raw operation metadata or identifiers.${scopeDecisionInstruction}`}${commitModeInstruction(commitMode)}${checklistRequired ? mandatoryChecklistInstruction(execution) : ""}\n\nDo not invoke stage finish unless the user explicitly requests the lifecycle command. Automatic completion is permitted only when lifecycle.automatic_finish_allowed is true, which requires the exact AUTO_STAGE_FINISH: allowed line in this workspace's Planning-stage prompt.`,
        },
      }, [workspace, stage]);
    });
  }

  acknowledgeCommit(workspace, stage, sessionId, sha) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    this.storage.assertWriteAllowed();
    this.storage.assertSafeRoots();
    return withLock(this.storage.lockPath("git-acknowledgement"), () => {
      assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      const workspaceRecord = this.storage.readWorkspace(workspace).data;
      const stageRecord = this.storage.readStage(workspace, stage).data;
      const commitMode = effectiveCommitMode(workspaceRecord, stageRecord);
      const execution = this.storage.readStageExecution(workspace, stage);
      const current = execution ? executionReadModel(execution).current : null;
      if (mandatoryChecklist(workspaceRecord, stage, commitMode) && !current) fail(ERROR_CODES.EXECUTION_CURRENT_REQUIRED, "A Current execution item is required before recording per-item publication");
      const publication = mandatoryChecklist(workspaceRecord, stage, commitMode)
        ? { schema: 1, workspace, stage, current_item_id: current.id, execution_revision: execution.revision }
        : null;
      return this.result(acknowledgeGitCommit(this.storage, { workspace, stage, sessionId, sha, publication }), ["local:git-checkpoint"]);
    }, { session: sessionId, owner: actor(this.options) });
  }

  addStage(workspace, title, options = {}) {
    workspace = normalizeWorkspaceId(workspace);
    if (!title?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Title is required");
    if (!Array.isArray(options.dependsOn || [])) fail(ERROR_CODES.INVALID_ARGUMENT, "dependsOn must contain unique stage IDs");
    const dependsOn = (options.dependsOn || []).map(normalizeStageId);
    if (new Set(dependsOn).size !== dependsOn.length) fail(ERROR_CODES.INVALID_ARGUMENT, "dependsOn must contain unique stage IDs");
    if (dependsOn.includes("01")) fail(ERROR_CODES.PLANNING_DEPENDENCY_FORBIDDEN, "Working stages cannot depend on Planning stage 01");
    assertCapabilityProfile(options.executionProfile, "executionProfile");
    assertCapabilityDepth(options.executionDepth, "executionDepth");
    assertCapabilityClassification(options.classification);
    assertCapabilityProfile(options.reviewProfile, "reviewProfile");
    if (Boolean(options.executionProfile) !== Boolean(options.executionDepth)) fail(ERROR_CODES.INVALID_ARGUMENT, "executionProfile and executionDepth must be provided together");
    return this.transact(`workspace-${workspace}`, () => {
      const stages = this.listStages(workspace).data.stages;
      if (stages.length >= 99) fail(ERROR_CODES.INVALID_STATE, "A workspace cannot contain more than 99 stages");
      const stage = String(Math.max(0, ...stages.map((item) => Number(item.stage))) + 1).padStart(2, "0");
      if (dependsOn.includes(stage)) fail(ERROR_CODES.INVALID_ARGUMENT, "A stage cannot depend on itself");
      if (dependsOn.some((dependency) => !stages.some((item) => item.stage === dependency))) fail(ERROR_CODES.INVALID_ARGUMENT, "dependsOn must reference existing stages");
      const now = new Date().toISOString();
      const prompt = options.prompt?.trim() || undefined;
      const metadata = { schema: 1, workspace, stage, title: title.trim(), status: "planned", goal: options.goal || title.trim(), ...(prompt ? { prompt } : {}), depends_on: dependsOn, owner: options.owner || actor(this.options), ...(options.executionProfile ? { execution_profile: options.executionProfile, execution_depth: options.executionDepth, execution_classification: options.classification || "explicit" } : {}), ...(options.reviewProfile ? { review_profile: options.reviewProfile } : {}), created_at: now, updated_at: now, tracker_links: [] };
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), metadata, body(title, options.goal || title, prompt));
      generateProjections(this.storage);
      const capabilityProfiles = metadata.execution_profile || metadata.review_profile
        ? { capability_profiles: capabilityData(this.storage, metadata) }
        : {};
      return this.result({ workspace, stage, status: "planned", session_started: false, resume_required: true, ...capabilityProfiles }, [stage]);
    });
  }

  delegateStage(workspace, delegatorStage, sessionId, title, requestedOutcome, options = {}) {
    workspace = normalizeWorkspaceId(workspace);
    delegatorStage = normalizeStageId(delegatorStage);
    if (delegatorStage === "01") fail(ERROR_CODES.PLANNING_DEPENDENCY_FORBIDDEN, "Planning stage 01 cannot depend on delegated working stages");
    if (!title?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Title is required");
    if (!requestedOutcome?.trim() || requestedOutcome.trim().length > 4000) fail(ERROR_CODES.INVALID_ARGUMENT, "requestedOutcome must be a bounded non-empty string");
    const dependsOn = (options.dependsOn || []).map(normalizeStageId);
    if (!Array.isArray(options.dependsOn || []) || new Set(dependsOn).size !== dependsOn.length) fail(ERROR_CODES.INVALID_ARGUMENT, "dependsOn must contain unique stage IDs");
    if (dependsOn.includes("01")) fail(ERROR_CODES.PLANNING_DEPENDENCY_FORBIDDEN, "Working stages cannot depend on Planning stage 01");
    assertCapabilityProfile(options.executionProfile, "executionProfile");
    assertCapabilityDepth(options.executionDepth, "executionDepth");
    assertCapabilityClassification(options.classification);
    assertCapabilityProfile(options.reviewProfile, "reviewProfile");
    if (Boolean(options.executionProfile) !== Boolean(options.executionDepth)) fail(ERROR_CODES.INVALID_ARGUMENT, "executionProfile and executionDepth must be provided together");
    return this.transact(`workspace-${workspace}`, () => {
      const stages = this.listStages(workspace).data.stages;
      const delegator = stages.find((item) => item.stage === delegatorStage);
      if (!delegator) fail(ERROR_CODES.NOT_FOUND, "Delegating stage not found");
      assertDependencyMutationStage(delegator, "Delegating");
      assertActive(this.storage.readEvents(), workspace, delegatorStage, sessionId);
      if (stages.length >= 99) fail(ERROR_CODES.INVALID_STATE, "A workspace cannot contain more than 99 stages");
      const stage = String(Math.max(0, ...stages.map((item) => Number(item.stage))) + 1).padStart(2, "0");
      if (dependsOn.includes(stage)) fail(ERROR_CODES.INVALID_ARGUMENT, "A stage cannot depend on itself");
      if (dependsOn.some((dependency) => !stages.some((item) => item.stage === dependency))) fail(ERROR_CODES.NOT_FOUND, "dependsOn must reference existing stages");
      if (dependsOn.some((dependency) => stages.find((item) => item.stage === dependency).status === "cancelled")) fail(ERROR_CODES.INVALID_STATE, "A delegated stage cannot depend on a cancelled stage");
      const now = new Date().toISOString();
      const prompt = options.prompt?.trim() || undefined;
      const metadata = { schema: 1, workspace, stage, title: title.trim(), status: "planned", goal: options.goal || title.trim(), ...(prompt ? { prompt } : {}), depends_on: dependsOn, delegation: { schema: 1, dependent_stage: delegatorStage, requested_outcome: requestedOutcome.trim(), created_at: now }, owner: options.owner || actor(this.options), ...(options.executionProfile ? { execution_profile: options.executionProfile, execution_depth: options.executionDepth, execution_classification: options.classification || "explicit" } : {}), ...(options.reviewProfile ? { review_profile: options.reviewProfile } : {}), created_at: now, updated_at: now, tracker_links: [] };
      const delegatorRecord = this.storage.readStage(workspace, delegatorStage);
      delegatorRecord.data.depends_on = [...delegatorRecord.data.depends_on, stage].sort();
      delegatorRecord.data.dependency_epochs = { ...dependencyEpochs(delegatorRecord.data, now), [stage]: { generation: 1, added_at: now } };
      delegatorRecord.data.updated_at = now;
      assertProspectiveDependencyGraph([...stages.filter((item) => item.stage !== delegatorStage), { ...delegator, depends_on: delegatorRecord.data.depends_on }, metadata]);
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), metadata, body(title, options.goal || title, prompt));
      this.storage.writeMarkdown(this.storage.stageFile(workspace, delegatorStage), delegatorRecord.data, delegatorRecord.body);
      generateProjections(this.storage);
      return this.result({ workspace, delegator_stage: delegatorStage, stage, status: "planned", dependency_added: true, delegation_contract: metadata.delegation, session_started: false, resume_required: true }, [workspace, delegatorStage, stage]);
    });
  }

  addStageDependency(workspace, stage, dependency) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    dependency = normalizeStageId(dependency);
    if (stage === "01") fail(ERROR_CODES.PLANNING_DEPENDENCY_FORBIDDEN, "Planning stage 01 cannot depend on working stages");
    if (dependency === "01") fail(ERROR_CODES.PLANNING_DEPENDENCY_FORBIDDEN, "Working stages cannot depend on Planning stage 01");
    if (stage === dependency) fail(ERROR_CODES.INVALID_ARGUMENT, "A stage cannot depend on itself");
    return this.transact(`workspace-${workspace}`, () => {
      const stages = this.listStages(workspace).data.stages;
      const dependent = stages.find((item) => item.stage === stage);
      const source = stages.find((item) => item.stage === dependency);
      if (!dependent || !source) fail(ERROR_CODES.NOT_FOUND, "Both dependency stages must exist");
      assertDependencyMutationStage(dependent, "Dependent");
      if (source.status === "cancelled") fail(ERROR_CODES.INVALID_STATE, "A cancelled stage cannot become a dependency", { stage: dependency, status: source.status });
      if (dependent.depends_on.includes(dependency)) fail(ERROR_CODES.DEPENDENCY_EDGE_EXISTS, "Stage dependency already exists", { stage, dependency });
      const nextDependencies = [...dependent.depends_on, dependency].sort();
      assertProspectiveDependencyGraph(stages.map((item) => item.stage === stage ? { ...item, depends_on: nextDependencies } : item));
      const record = this.storage.readStage(workspace, stage);
      const epochs = dependencyEpochs(record.data, new Date().toISOString());
      const previous = epochs[dependency];
      const addedAt = new Date().toISOString();
      record.data.depends_on = nextDependencies;
      record.data.dependency_epochs = { ...epochs, [dependency]: { generation: (previous?.generation || 0) + 1, added_at: addedAt } };
      record.data.updated_at = addedAt;
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, record.body);
      generateProjections(this.storage);
      return this.result({ workspace, stage, dependency, depends_on: nextDependencies, blocked: !isDependencySatisfied(source) }, [workspace, stage]);
    });
  }

  removeStageDependency(workspace, stage, dependency) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    dependency = normalizeStageId(dependency);
    return this.transact(`workspace-${workspace}`, () => {
      const stages = this.listStages(workspace).data.stages;
      const dependent = stages.find((item) => item.stage === stage);
      if (!dependent) fail(ERROR_CODES.NOT_FOUND, "Dependent stage not found");
      assertDependencyMutationStage(dependent, "Dependent");
      if (!dependent.depends_on.includes(dependency)) fail(ERROR_CODES.DEPENDENCY_EDGE_NOT_FOUND, "Stage dependency does not exist", { stage, dependency });
      const nextDependencies = dependent.depends_on.filter((item) => item !== dependency);
      const record = this.storage.readStage(workspace, stage);
      const removedAt = new Date().toISOString();
      const epochs = dependencyEpochs(record.data, removedAt);
      record.data.depends_on = nextDependencies;
      record.data.dependency_epochs = { ...epochs, [dependency]: { ...epochs[dependency], removed_at: removedAt } };
      record.data.updated_at = removedAt;
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, record.body);
      generateProjections(this.storage);
      return this.result({ workspace, stage, dependency, depends_on: nextDependencies, historical_handoffs_retained: true }, [workspace, stage]);
    });
  }

  handoffEvidence(workspace, input = {}) {
    const candidateIds = input.candidateIds || [];
    const commits = input.commits || [];
    if (!Array.isArray(candidateIds) || candidateIds.length > 20 || candidateIds.some((item) => typeof item !== "string" || !/^CC-\d{6}$/.test(item)) || new Set(candidateIds).size !== candidateIds.length) fail(ERROR_CODES.INVALID_ARGUMENT, "candidateIds must contain unique candidate IDs");
    if (!Array.isArray(commits) || commits.length > 20 || commits.some((item) => typeof item !== "string" || !/^[0-9a-f]{40,64}$/.test(item)) || new Set(commits).size !== commits.length) fail(ERROR_CODES.INVALID_ARGUMENT, "commits must contain unique full lowercase commit hashes");
    const committed = this.candidates().projectionRecords(workspace).filter((candidate) => candidateIds.includes(candidate.candidate));
    if (committed.length !== candidateIds.length || committed.some((candidate) => candidate.status !== "committed")) fail(ERROR_CODES.INVALID_STATE, "Handoff candidate evidence must reference committed candidates");
    if (commits.length || committed.length) {
      const repository = repositoryState(this.storage.projectRoot);
      const evidenceCommits = [...commits, ...committed.map((candidate) => candidate.commit_hash)];
      if (evidenceCommits.some((commit) => !isCommitAncestor(repository.root, commit, repository.head))) fail(ERROR_CODES.INVALID_STATE, "Handoff evidence must reference committed ancestors of HEAD");
    }
    return { candidates: committed.map((candidate) => ({ candidate: candidate.candidate, commit_hash: candidate.commit_hash })), commits };
  }

  publishDependencyHandoff(workspace, stage, sessionId, input = {}) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!input.outcome?.trim() || input.outcome.trim().length > 4000) fail(ERROR_CODES.INVALID_ARGUMENT, "outcome must be a bounded non-empty string");
    return this.transact(`workspace-${workspace}`, () => {
      const stages = this.listStages(workspace).data.stages;
      const source = stages.find((item) => item.stage === stage);
      if (!source) fail(ERROR_CODES.NOT_FOUND, "Source stage not found");
      assertDependencyMutationStage(source, "Source");
      assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      const targets = directDependents(stages, stage);
      if (!targets.length) fail(ERROR_CODES.DEPENDENCY_TARGET_REQUIRED, "The source stage has no formal direct dependents");
      const record = this.handoffs().append(workspace, { type: "handoff", kind: "intermediate", sourceStage: stage, targetStages: targets, targetGenerations: targetGenerations(stages, stage, targets), outcome: input.outcome, evidence: this.handoffEvidence(workspace, input), verification: boundedList(input.verification, "verification"), blockers: boundedList(input.blockers, "blockers"), actor: actor(this.options), sourceSessionId: sessionId });
      generateProjections(this.storage);
      return this.result({ workspace, stage, handoff: record }, [workspace, this.storage.dependencyHandoffsFile(workspace)]);
    });
  }

  readDependencyContext(workspace, stage) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    const stages = this.listStages(workspace).data.stages;
    return { ok: true, data: { workspace, stage, ...this.handoffs().context(workspace, stage, stages) } };
  }

  setStageProfiles(workspace, stage, profiles = {}) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    const hasExecution = Object.hasOwn(profiles, "executionProfile");
    const hasDepth = Object.hasOwn(profiles, "executionDepth");
    const hasReview = Object.hasOwn(profiles, "reviewProfile");
    if (!hasExecution && !hasDepth && !hasReview) fail(ERROR_CODES.INVALID_ARGUMENT, "At least one profile or depth must be set or cleared");
    assertCapabilityProfile(profiles.executionProfile, "executionProfile");
    assertCapabilityDepth(profiles.executionDepth, "executionDepth");
    assertCapabilityProfile(profiles.reviewProfile, "reviewProfile");
    if ((profiles.executionProfile === null) !== (profiles.executionDepth === null) && (profiles.executionProfile === null || profiles.executionDepth === null)) fail(ERROR_CODES.INVALID_ARGUMENT, "Clear executionProfile and executionDepth together");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const record = this.storage.readStage(workspace, stage);
      let changed = false;
      for (const [provided, input, key] of [[hasExecution, profiles.executionProfile, "execution_profile"], [hasDepth, profiles.executionDepth, "execution_depth"], [hasReview, profiles.reviewProfile, "review_profile"]]) {
        if (!provided) continue;
        if (input === null) {
          if (record.data[key] !== undefined) { delete record.data[key]; changed = true; }
        } else if (record.data[key] !== input) { record.data[key] = input; changed = true; }
      }
      if ((hasExecution || hasDepth) && record.data.execution_profile && record.data.execution_depth && record.data.execution_classification !== "explicit") { record.data.execution_classification = "explicit"; changed = true; }
      if ((hasExecution || hasDepth) && !record.data.execution_profile && !record.data.execution_depth && record.data.execution_classification !== undefined) { delete record.data.execution_classification; changed = true; }
      if (Boolean(record.data.execution_profile) !== Boolean(record.data.execution_depth)) fail(ERROR_CODES.INVALID_ARGUMENT, "executionProfile and executionDepth must both be set or cleared");
      if (changed) {
        record.data.updated_at = new Date().toISOString();
        this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, record.body);
        generateProjections(this.storage);
      }
      return this.result({ workspace, stage, capability_profiles: capabilityData(this.storage, record.data) }, changed ? [workspace, stage] : []);
    });
  }

  setStageCommitMode(workspace, stage, commitMode) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (commitMode !== null) assertCommitMode(commitMode, "commitMode");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const workspaceRecord = this.storage.readWorkspace(workspace).data;
      const record = this.storage.readStage(workspace, stage);
      let changed = false;
      if (commitMode === null) {
        if (record.data.commit_mode !== undefined) { delete record.data.commit_mode; changed = true; }
      } else if (record.data.commit_mode !== commitMode) { record.data.commit_mode = commitMode; changed = true; }
      if (changed) {
        record.data.updated_at = new Date().toISOString();
        this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, record.body);
        generateProjections(this.storage);
      }
      const effective = effectiveCommitMode(workspaceRecord, record.data);
      return this.result({ workspace, stage, commit_mode: record.data.commit_mode || null, effective_commit_mode: effective.mode, commit_mode_source: effective.source }, changed ? [workspace, stage] : []);
    });
  }

  refreshStageProfiles(workspace, recommendations, options = {}) {
    workspace = normalizeWorkspaceId(workspace);
    if (!Array.isArray(recommendations) || !recommendations.length || recommendations.length > 99) fail(ERROR_CODES.INVALID_ARGUMENT, "recommendations must contain 1 to 99 stage classifications");
    const normalized = recommendations.map((item) => {
      const stage = normalizeStageId(item.stage);
      assertCapabilityProfile(item.executionProfile, "executionProfile");
      assertCapabilityDepth(item.executionDepth, "executionDepth");
      if (!item.executionProfile || !item.executionDepth) fail(ERROR_CODES.INVALID_ARGUMENT, "Each recommendation requires executionProfile and executionDepth");
      return { stage, executionProfile: item.executionProfile, executionDepth: item.executionDepth };
    });
    if (new Set(normalized.map((item) => item.stage)).size !== normalized.length) fail(ERROR_CODES.INVALID_ARGUMENT, "recommendations must contain unique stage IDs");
    return this.transact(`workspace-${workspace}`, () => {
      const updated = [];
      const unchanged = [];
      const skipped = [];
      for (const recommendation of normalized) {
        const record = this.storage.readStage(workspace, recommendation.stage);
        if (["completed", "archived", "cancelled"].includes(record.data.status)) { skipped.push({ stage: recommendation.stage, reason: "terminal" }); continue; }
        if (record.data.execution_classification === "explicit" && !options.includeExplicit) { skipped.push({ stage: recommendation.stage, reason: "explicit" }); continue; }
        const before = { profile: record.data.execution_profile || null, depth: record.data.execution_depth || null, classification: record.data.execution_classification || null };
        const after = { profile: recommendation.executionProfile, depth: recommendation.executionDepth, classification: "inferred" };
        if (before.profile === after.profile && before.depth === after.depth && before.classification === after.classification) { unchanged.push(recommendation.stage); continue; }
        record.data.execution_profile = after.profile;
        record.data.execution_depth = after.depth;
        record.data.execution_classification = after.classification;
        record.data.updated_at = new Date().toISOString();
        this.storage.writeMarkdown(this.storage.stageFile(workspace, recommendation.stage), record.data, record.body);
        updated.push({ stage: recommendation.stage, before, after });
      }
      if (updated.length) generateProjections(this.storage);
      return this.result({ workspace, updated, unchanged, skipped }, updated.length ? [workspace, ...updated.map((item) => item.stage)] : []);
    });
  }

  showCapabilityProfiles() {
    const local = readCapabilityMappings(this.storage, { homeDir: this.options.capabilityProfilesHome });
    return this.result({ mode: capabilityProfileMode(this.storage), mappings: local.mappings, global: local.global.mappings, project: local.project?.mappings || {}, legacy: local.legacy.mappings, warnings: local.warnings }, []);
  }

  configureCapabilityProfiles(options = {}) {
    this.storage.assertWriteAllowed();
    if (options.mode === undefined && options.mappings === undefined) fail(ERROR_CODES.INVALID_ARGUMENT, "mode or mappings is required");
    if (options.mode !== undefined && options.mappings !== undefined) fail(ERROR_CODES.INVALID_ARGUMENT, "Configure mode and mappings in separate atomic calls");
    if (options.mode !== undefined && !["advisory", "off"].includes(options.mode)) fail(ERROR_CODES.INVALID_ARGUMENT, "mode must be advisory or off");
    if (options.mappings !== undefined && !validateCapabilityMappings(options.mappings)) fail(ERROR_CODES.INVALID_ARGUMENT, `mappings may contain only ${CAPABILITY_DEPTHS.join(", ")} with bounded non-empty string values`);
    return withLock(this.storage.lockPath("capability-profiles"), () => {
      this.storage.assertNoSymlinks();
      const changed = [];
      const configFile = path.join(this.storage.projectRoot, ".work-context", "config.yaml");
      const previousConfig = fs.readFileSync(configFile);
      try {
        if (options.mode !== undefined && options.mode !== capabilityProfileMode(this.storage)) {
          const current = fs.readFileSync(configFile, "utf8");
          const section = `capability_profiles:\n  mode: ${options.mode}\n`;
          const next = /^capability_profiles:\n(?:  .*\n)*/m.test(current)
            ? current.replace(/^capability_profiles:\n(?:  .*\n)*/m, section)
            : `${current.trimEnd()}\n${section}`;
          atomicWrite(configFile, next);
          changed.push(configFile);
        }
        if (options.mappings !== undefined) {
          const mappingFile = configureCapabilityMappings(this.storage, options.mappings, { scope: options.scope, homeDir: this.options.capabilityProfilesHome });
          changed.push(mappingFile);
        }
      } catch (error) {
        try { atomicWrite(configFile, previousConfig.toString("utf8")); } catch {}
        throw error;
      }
      if (options.mode !== undefined) this.storage.config.capability_profiles.mode = options.mode;
      const local = readCapabilityMappings(this.storage, { homeDir: this.options.capabilityProfilesHome });
      return this.result({ mode: capabilityProfileMode(this.storage), mappings: local.mappings, global: local.global.mappings, project: local.project?.mappings || {}, legacy: local.legacy.mappings, warnings: local.warnings }, changed);
    }, { owner: actor(this.options), session: this.options.sessionId || null });
  }

  resetCapabilityProfiles(confirmation, options = {}) {
    if (confirmation !== "RESET_PROFILES") fail(ERROR_CODES.CONFIRMATION_REQUIRED, "Reset requires RESET_PROFILES confirmation");
    return this.transact("capability-profiles", () => {
      const reset = resetCapabilityMappings(this.storage, { scope: options.scope, homeDir: this.options.capabilityProfilesHome });
      const local = readCapabilityMappings(this.storage, { homeDir: this.options.capabilityProfilesHome });
      return this.result({ mode: capabilityProfileMode(this.storage), mappings: local.mappings, global: local.global.mappings, project: local.project?.mappings || {}, legacy: local.legacy.mappings, warnings: local.warnings }, reset.removed ? [reset.file] : []);
    });
  }

  renameStage(workspace, stage, title) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!title?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Title is required");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const record = this.storage.readStage(workspace, stage);
      const nextTitle = title.trim();
      if (record.data.title === nextTitle) return this.result({ workspace, stage, title: nextTitle }, []);
      record.data.title = nextTitle;
      record.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, stageBody(record, nextTitle, record.data.goal));
      generateProjections(this.storage);
      return this.result({ workspace, stage, title: nextTitle }, [workspace, stage]);
    });
  }

  updateStage(workspace, stage, description) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!description?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Description is required");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const record = this.storage.readStage(workspace, stage);
      const nextDescription = description.trim();
      if (record.data.goal === nextDescription) return this.result({ workspace, stage, description: nextDescription }, []);
      record.data.goal = nextDescription;
      record.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, stageBody(record, record.data.title, nextDescription));
      generateProjections(this.storage);
      return this.result({ workspace, stage, description: nextDescription }, [workspace, stage]);
    });
  }

  updateStagePrompt(workspace, stage, prompt) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!prompt?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Prompt is required");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const record = this.storage.readStage(workspace, stage);
      const nextPrompt = prompt.trim();
      if (record.data.prompt === nextPrompt) return this.result({ workspace, stage, prompt: nextPrompt }, []);
      record.data.prompt = nextPrompt;
      record.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, stageBody(record, record.data.title, record.data.goal, nextPrompt));
      generateProjections(this.storage);
      return this.result({ workspace, stage, prompt: nextPrompt }, [workspace, stage]);
    });
  }

  updateStageResult(workspace, stage, result) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!result?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Result is required");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const record = this.storage.readStage(workspace, stage);
      if (record.data.status !== "completed") fail(ERROR_CODES.INVALID_STATE, "Cannot update the result of an unfinished stage");
      const currentResult = stageResult(record);
      if (currentResult === null) fail(ERROR_CODES.INVALID_STATE, "Stage has no result to update");
      const nextResult = result.trim();
      if (currentResult === nextResult) return this.result({ workspace, stage, result: nextResult }, []);
      record.data.updated_at = new Date().toISOString();
      const history = record.body.match(/\n## Reopen History[\s\S]*?(?=\n## (?:Result|Archive History)|$)/)?.[0] || "";
      const archiveHistory = record.body.match(/\n## Archive History[\s\S]*?(?=\n## (?:Result|Reopen History)|$)/)?.[0] || "";
      const nextBody = `${body(record.data.title, record.data.goal, record.data.prompt).trimEnd()}\n\n## Result\n\n${nextResult}${history}${archiveHistory}`;
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, nextBody);
      generateProjections(this.storage);
      return this.result({ workspace, stage, result: nextResult }, [workspace, stage]);
    });
  }

  readStageExecution(workspace, stage) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    this.storage.assertNoSymlinks();
    this.storage.readStage(workspace, stage);
    const record = this.storage.readStageExecution(workspace, stage);
    return { ok: true, data: record ? executionReadModel(record) : { schema: 1, workspace, stage, revision: 0, exists: false, ...normalizeExecutionState({}), items: Object.fromEntries(EXECUTION_SECTIONS.map((section) => [section, []])), current: null, queued: [] } };
  }

  replaceStageExecution(workspace, stage, sessionId, expectedRevision, input) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) fail(ERROR_CODES.INVALID_ARGUMENT, "expectedRevision must be a non-negative integer");
    return this.transact(`stage-execution-${workspace}-${stage}`, () => {
      const stageRecord = this.storage.readStage(workspace, stage);
      if (!["planned", "in_progress"].includes(stageRecord.data.status)) fail(ERROR_CODES.INVALID_STATE, "Execution state can only change for an actionable stage", { status: stageRecord.data.status });
      assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      const current = this.storage.readStageExecution(workspace, stage);
      const revision = current?.revision || 0;
      if (revision !== expectedRevision) fail(ERROR_CODES.EXECUTION_REVISION_CONFLICT, "Stage execution state changed since it was read", { expectedRevision, actualRevision: revision });
      const structured = executionInputUsesItems(input);
      const state = structured ? null : normalizeExecutionState(input);
      const items = structured ? normalizeExecutionItemState(input, current) : executionItemsFromState(state, current);
      if (current && JSON.stringify(executionItems(current)) === JSON.stringify(items)) return this.result(executionReadModel(current), []);
      const timestamp = new Date().toISOString();
      const record = { schema: executionSchemaFor(items, current), workspace, stage, revision: revision + 1, created_at: current?.created_at || timestamp, updated_at: timestamp, updated_by: actor(this.options), items };
      assertExecutionSize(record);
      this.storage.writeStageExecution(workspace, stage, record);
      return this.result(executionReadModel(record), [this.storage.stageExecutionFile(workspace, stage)]);
    });
  }

  updateStageExecution(workspace, stage, sessionId, expectedRevision, patch) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) fail(ERROR_CODES.INVALID_ARGUMENT, "expectedRevision must be a non-negative integer");
    return this.transact(`stage-execution-${workspace}-${stage}`, () => {
      const stageRecord = this.storage.readStage(workspace, stage);
      if (!["planned", "in_progress"].includes(stageRecord.data.status)) fail(ERROR_CODES.INVALID_STATE, "Execution state can only change for an actionable stage", { status: stageRecord.data.status });
      assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      const current = this.storage.readStageExecution(workspace, stage);
      const revision = current?.revision || 0;
      if (revision !== expectedRevision) fail(ERROR_CODES.EXECUTION_REVISION_CONFLICT, "Stage execution state changed since it was read", { expectedRevision, actualRevision: revision });
      const structured = executionPatchUsesItems(patch);
      const empty = { schema: 2, items: Object.fromEntries(EXECUTION_SECTIONS.map((section) => [section, []])) };
      const items = structured ? applyExecutionItemPatch(current || empty, patch) : applyExecutionTextPatchItems(current || empty, patch);
      if (current && JSON.stringify(executionItems(current)) === JSON.stringify(items)) return this.result(executionReadModel(current), []);
      const timestamp = new Date().toISOString();
      const record = { schema: executionSchemaFor(items, current), workspace, stage, revision: revision + 1, created_at: current?.created_at || timestamp, updated_at: timestamp, updated_by: actor(this.options), items };
      assertExecutionSize(record);
      this.storage.writeStageExecution(workspace, stage, record);
      return this.result(executionReadModel(record), [this.storage.stageExecutionFile(workspace, stage)]);
    });
  }

  completeCurrentExecution(workspace, stage, sessionId, expectedRevision, options = {}) {
    this.storage.assertWriteAllowed();
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) fail(ERROR_CODES.INVALID_ARGUMENT, "expectedRevision must be a non-negative integer");
    this.storage.assertSafeRoots();
    const execute = (gitLockHeld) => {
      let completionPublication;
      let indexSync;
      let recoveryCleanup = "cleared";
      const result = this.transact(`stage-execution-${workspace}-${stage}`, () => {
          const stageRecord = this.storage.readStage(workspace, stage);
          if (!["planned", "in_progress"].includes(stageRecord.data.status)) fail(ERROR_CODES.INVALID_STATE, "Execution state can only change for an actionable stage", { status: stageRecord.data.status });
          assertActive(this.storage.readEvents(), workspace, stage, sessionId);
          const current = this.storage.readStageExecution(workspace, stage);
          const revision = current?.revision || 0;
          if (revision !== expectedRevision) fail(ERROR_CODES.EXECUTION_REVISION_CONFLICT, "Stage execution state changed since it was read", { expectedRevision, actualRevision: revision });
          const items = current && executionItems(current);
          const currentItem = items?.remaining.shift();
          if (!currentItem) fail(ERROR_CODES.INVALID_STATE, "No current execution item to complete");
          const workspaceRecord = this.storage.readWorkspace(workspace).data;
          const commitMode = effectiveCommitMode(workspaceRecord, stageRecord.data);
          const requiresCompletionCommit = mandatoryChecklist(workspaceRecord, stage, commitMode);
          if (requiresCompletionCommit && !gitLockHeld) throw new WorkContextError(completionGitLockRequired, "Completion requires the candidate Git lock");
          let publication;
          if (requiresCompletionCommit) {
            const candidatePublication = this.candidates().publicationForCurrent(workspace, stage, currentItem.id, revision);
            const directPublication = gitPublicationReceipt(this.storage, sessionId);
            const matchingDirect = directPublication?.workspace === workspace && directPublication.stage === stage
              && directPublication.current_item_id === currentItem.id && directPublication.execution_revision === revision
              ? { commit_hash: directPublication.commit, source: "direct_commit" }
              : null;
            publication = candidatePublication || matchingDirect;
            if (!publication) fail(ERROR_CODES.EXECUTION_PUBLICATION_REQUIRED, "Current must have publication evidence bound to its exact item and revision before completion", { current_item_id: currentItem.id, execution_revision: revision });
            const repository = repositoryState(this.storage.projectRoot);
            if (!isCommitAncestor(repository.root, publication.commit_hash, repository.head)) fail(ERROR_CODES.EXECUTION_PUBLICATION_REQUIRED, "Current publication commit is not reachable from HEAD", { commit: publication.commit_hash, current_head: repository.head });
            const safety = gitPublicationSafety(repository.root);
            if (!safety.safe) fail(ERROR_CODES.EXECUTION_COMPLETION_UNSAFE_GIT_STATE, "Current completion is unavailable while the Git repository has an active operation or unresolved index", safety);
          }
          items.completed.push(currentItem);
          const nextItems = normalizeExecutionItemState(items, current);
          const timestamp = new Date().toISOString();
          const record = { schema: executionSchemaFor(nextItems, current), workspace, stage, revision: revision + 1, created_at: current.created_at, updated_at: timestamp, updated_by: actor(this.options), items: nextItems };
          assertExecutionSize(record);
          this.storage.writeStageExecution(workspace, stage, record);
          const executionFile = this.storage.stageExecutionFile(workspace, stage);
          const data = executionReadModel(record);
          if (!requiresCompletionCommit) return this.result(data, [executionFile]);

          let releaseIndexGuard;
          try {
            const repository = repositoryState(this.storage.projectRoot);
            const captured = capturePaths(repository.root, this.storage.personalRoot, repository.head, [executionFile]);
            const committed = commitPatch(repository.root, repository.head, captured.patch, completionCommitMessage({
              workspace,
              stage,
              currentItem,
              executionRevision: record.revision,
              publicationCommit: publication.commit_hash,
            }), {
              indexSyncMode: "deferred_paths",
              beforeUpdateRef: (pending) => {
                releaseIndexGuard = acquireGitIndexGuard(repository.root, {
                  code: ERROR_CODES.EXECUTION_COMPLETION_UNSAFE_GIT_STATE,
                  message: "Current completion is unavailable while the Git index is locked",
                });
                if (!isCommitAncestor(repository.root, publication.commit_hash, pending.head)) {
                  fail(ERROR_CODES.EXECUTION_PUBLICATION_REQUIRED, "Current publication commit is not reachable from the completion commit parent", { commit: publication.commit_hash, current_head: pending.head });
                }
                const safety = gitPublicationSafety(repository.root);
                if (!safety.safe) fail(ERROR_CODES.EXECUTION_COMPLETION_UNSAFE_GIT_STATE, "Current completion is unavailable while the Git repository has an active operation or unresolved index", safety);
                writeCompletionPublication(this.storage, {
                  schema: 1,
                  workspace,
                  stage,
                  record,
                  publication: { branch: pending.branch, commit: pending.commit, previous_head: pending.head },
                });
                options.beforeCompletionUpdateRef?.(pending);
              },
              afterUpdateRef: (published) => {
                completionPublication = { ...published, current_item_id: currentItem.id, execution_revision: record.revision, publication_commit: publication.commit_hash };
                releaseIndexGuard?.();
                releaseIndexGuard = null;
                options.afterCompletionUpdateRef?.(completionPublication);
              },
            });
            const completion = completionPublication || { ...committed, current_item_id: currentItem.id, execution_revision: record.revision, publication_commit: publication.commit_hash };
            return this.result({ ...data, completion_commit: completion }, [executionFile]);
          } catch (error) {
            releaseIndexGuard?.();
            throw completionGitError(error);
          }
        }, {
          onFailure: (error) => {
            if (!completionPublication) {
              clearCompletionPublication(this.storage);
              return { error: completionGitError(error) };
            }
            try {
              rollbackCommitRef(this.storage.projectRoot, completionPublication);
              clearCompletionPublication(this.storage);
              return { error: completionGitError(error) };
            } catch (rollbackError) {
              const reachable = isCommitReachableFromRef(this.storage.projectRoot, completionPublication.commit, completionPublication.branch);
              clearCompletionPublication(this.storage);
              return { preserve: reachable, error: completionGitError(rollbackError) };
            }
          },
          afterCommit: (transactionResult) => {
            if (!completionPublication) return transactionResult;
            try {
              options.beforeCompletionIndexSync?.(completionPublication);
              indexSync = syncIndexPaths(this.storage.projectRoot, [this.storage.stageExecutionFile(workspace, stage)], {
                expectedHead: completionPublication.previous_head,
                targetHead: completionPublication.commit,
                expectedBranch: completionPublication.branch,
              });
            }
            catch (error) { indexSync = { status: "blocked", code: error.code || "UNKNOWN", message: error.message }; }
            if (["synced", "not_needed"].includes(indexSync.status)) {
              try { clearCompletionPublication(this.storage); }
              catch { recoveryCleanup = "pending"; }
            } else recoveryCleanup = "pending";
            return transactionResult;
          },
        });
      if (!completionPublication) return result;
      return {
        ...result,
        data: {
          ...result.data,
          completion_commit: { ...result.data.completion_commit, index_sync: indexSync, recovery_cleanup: recoveryCleanup },
        }
      };
    };
    try { return execute(false); }
    catch (error) {
      if (error?.code !== completionGitLockRequired) throw error;
      return withLock(this.storage.lockPath("candidate-git"), () => execute(true), { session: sessionId, owner: actor(this.options) });
    }
  }

  archiveStage(workspace, stage) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const record = this.storage.readStage(workspace, stage);
      if (record.data.status === "archived") return this.result({ workspace, stage, status: "archived" }, []);
      if (activeSession(this.storage.readEvents(), workspace, stage)) fail(ERROR_CODES.ACTIVE_SESSION_EXISTS, "Cannot archive a stage with an active session");
      const stages = this.listStages(workspace).data.stages;
      const wasSatisfied = isDependencySatisfied(record.data);
      const targets = directDependents(stages, stage);
      const archivedAt = new Date().toISOString();
      const entry = { action: "archived", at: archivedAt, actor: actor(this.options), previous_status: record.data.status };
      record.data.status = "archived";
      record.data.archive_history = [...(record.data.archive_history || []), entry];
      record.data.updated_at = archivedAt;
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, appendHistory(record.body, "Archive History", `${archivedAt}: archived from ${entry.previous_status}`));
      const dependencyStatus = !wasSatisfied && targets.length ? this.handoffs().append(workspace, { type: "status", sourceStage: stage, targetStages: targets, targetGenerations: targetGenerations(stages, stage, targets), satisfied: true, reason: "archived", createdAt: archivedAt, actor: actor(this.options) }) : null;
      generateProjections(this.storage);
      return this.result({ workspace, stage, status: "archived", ...(dependencyStatus ? { dependency_status: dependencyStatus } : {}) }, [workspace, stage, ...(dependencyStatus ? [this.storage.dependencyHandoffsFile(workspace)] : [])]);
    });
  }

  restoreStage(workspace, stage, reason) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!reason?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Restore reason is required");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const workspaceRecord = this.storage.readWorkspace(workspace);
      if (workspaceRecord.data.status === "cancelled") fail(ERROR_CODES.INVALID_STATE, "Cannot restore a stage in a cancelled workspace");
      const record = this.storage.readStage(workspace, stage);
      const active = activeSession(this.storage.readEvents(), workspace, stage);
      if (active) fail(ERROR_CODES.ACTIVE_SESSION_EXISTS, "Cannot restore a stage with an active session", { session_id: active.session_id });
      if (record.data.status !== "archived") fail(ERROR_CODES.INVALID_STATE, "Only archived stages can be restored", { status: record.data.status });
      const archived = [...(record.data.archive_history || [])].reverse().find((item) => item.action === "archived");
      const restoredStatus = archived?.previous_status || "in_progress";
      const restoredAt = new Date().toISOString();
      const entry = { action: "restored", at: restoredAt, reason: reason.trim(), actor: actor(this.options), restored_status: restoredStatus };
      record.data.status = restoredStatus;
      record.data.archive_history = [...(record.data.archive_history || []), entry];
      record.data.updated_at = restoredAt;
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, appendHistory(record.body, "Archive History", `${restoredAt}: restored to ${restoredStatus}; ${reason.trim()}`));
      const stages = this.listStages(workspace).data.stages;
      const targets = directDependents(stages, stage);
      const dependencyStatus = !isDependencySatisfied(record.data) && targets.length ? this.handoffs().append(workspace, { type: "status", sourceStage: stage, targetStages: targets, targetGenerations: targetGenerations(stages, stage, targets), satisfied: false, reason: "restored", createdAt: restoredAt, actor: actor(this.options) }) : null;
      if (workspaceRecord.data.status === "completed" && ["planned", "in_progress"].includes(restoredStatus)) {
        workspaceRecord.data.status = "in_progress";
        workspaceRecord.data.updated_at = restoredAt;
        this.storage.writeMarkdown(this.storage.workspaceFile(workspace), workspaceRecord.data, workspaceRecord.body);
      }
      generateProjections(this.storage);
      return this.result({ workspace, stage, status: restoredStatus, restore: entry, session_started: false, resume_required: ["planned", "in_progress"].includes(restoredStatus), ...(dependencyStatus ? { dependency_status: dependencyStatus } : {}) }, [workspace, stage, ...(dependencyStatus ? [this.storage.dependencyHandoffsFile(workspace)] : [])]);
    });
  }

  listKnowledge(workspace) {
    workspace = normalizeWorkspaceId(workspace);
    this.storage.assertNoSymlinks();
    this.storage.readWorkspace(workspace);
    const text = this.storage.readKnowledge(workspace);
    return { ok: true, data: text ? parseKnowledge(text) : [] };
  }

  addKnowledge(workspace, input) {
    workspace = normalizeWorkspaceId(workspace);
    validateKnowledgeInput(input);
    return this.transact(`workspace-${workspace}`, () => {
      const records = this.listKnowledge(workspace).data;
      const timestamp = new Date().toISOString();
      const record = { id: nextKnowledgeId(records), title: input.title.trim(), kind: input.kind || "fact", status: "active", created: timestamp, updated: timestamp, sources: input.sources || [], text: input.text.trim() };
      atomicWrite(this.storage.knowledgeFile(workspace), renderKnowledge([...records, record]));
      return this.result(record, [this.storage.knowledgeFile(workspace)]);
    });
  }

  updateKnowledge(workspace, knowledgeId, input) {
    workspace = normalizeWorkspaceId(workspace);
    validateKnowledgeInput(input, true);
    return this.transact(`workspace-${workspace}`, () => {
      const records = this.listKnowledge(workspace).data;
      const record = records.find((item) => item.id === knowledgeId);
      if (!record) fail(ERROR_CODES.NOT_FOUND, `Knowledge entry not found: ${knowledgeId}`);
      Object.assign(record, input.title === undefined ? {} : { title: input.title.trim() }, input.kind === undefined ? {} : { kind: input.kind }, input.status === undefined ? {} : { status: input.status, ...(input.status === "active" ? { replacement: null } : {}) }, input.text === undefined ? {} : { text: input.text.trim() }, input.sources === undefined ? {} : { sources: input.sources }, input.replacement === undefined ? {} : { replacement: input.replacement }, { updated: new Date().toISOString() });
      validateKnowledgeRecords(records);
      const rendered = renderKnowledge(records);
      parseKnowledge(rendered);
      atomicWrite(this.storage.knowledgeFile(workspace), rendered);
      return this.result(record, [this.storage.knowledgeFile(workspace)]);
    });
  }

  supersedeKnowledge(workspace, knowledgeId, replacement = null) {
    if (replacement === knowledgeId) fail(ERROR_CODES.INVALID_ARGUMENT, "Knowledge cannot supersede itself");
    return this.updateKnowledge(workspace, knowledgeId, { status: "superseded", ...(replacement ? { replacement } : {}) });
  }

  prepareResearch(workspace, stage, sessionId, task) {
    workspace = normalizeWorkspaceId(workspace); stage = normalizeStageId(stage); sessionId = normalizeResearchSession(sessionId);
    return this.transact(`research-prepare-${workspace}-${stage}`, () => {
      assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      const records = this.listKnowledge(workspace).data;
      const result = this.research().prepare(workspace, stage, sessionId, task, records);
      validateKnowledgeRecords(records);
      atomicWrite(this.storage.knowledgeFile(workspace), renderKnowledge(records));
      return this.result(result, [this.storage.knowledgeFile(workspace), this.storage.researchReceiptsFile()]);
    });
  }

  closeResearch(workspace, stage, sessionId, input) {
    workspace = normalizeWorkspaceId(workspace); stage = normalizeStageId(stage); sessionId = normalizeResearchSession(sessionId);
    const closed = this.transact(`research-close-${workspace}-${stage}`, () => {
      assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      const records = this.listKnowledge(workspace).data;
      const result = this.research().close(workspace, stage, sessionId, input, records);
      if (result.expired) return this.result(result, [this.storage.researchReceiptsFile()]);
      atomicWrite(this.storage.knowledgeFile(workspace), renderKnowledge(records));
      return this.result(result, [this.storage.knowledgeFile(workspace), this.storage.researchOutcomesFile(workspace), this.storage.researchReceiptsFile()]);
    });
    if (closed.data.expired) fail(ERROR_CODES.RESEARCH_RECEIPT_EXPIRED, "Research receipt has expired");
    return closed;
  }

  linkIssue(workspace, url, stage = null) {
    const normalizedWorkspace = normalizeWorkspaceId(workspace);
    const normalizedStage = stage === null || stage === undefined ? null : normalizeStageId(stage);
    const parsed = parseIssue(url);
    return this.transact(`link-${normalizedWorkspace}-${normalizedStage || "workspace"}`, () => {
      const file = normalizedStage ? this.storage.stageFile(normalizedWorkspace, normalizedStage) : this.storage.workspaceFile(normalizedWorkspace);
      const current = normalizedStage ? this.storage.readStage(normalizedWorkspace, normalizedStage) : this.storage.readWorkspace(normalizedWorkspace);
      const links = current.data.tracker_links || [];
      if (links.some((link) => link.url === parsed.url)) return this.result({ workspace: normalizedWorkspace, stage: normalizedStage, issue: parsed }, []);
      links.push(parsed);
      current.data.tracker_links = links;
      current.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(file, current.data, current.body);
      generateProjections(this.storage);
      return this.result({ workspace: normalizedWorkspace, stage: normalizedStage, issue: parsed }, [file]);
    });
  }

  unlinkIssue(workspace, url, stage = null) {
    const normalizedWorkspace = normalizeWorkspaceId(workspace);
    const normalizedStage = stage === null || stage === undefined ? null : normalizeStageId(stage);
    const parsed = parseIssue(url);
    return this.transact(`link-${normalizedWorkspace}-${normalizedStage || "workspace"}`, () => {
      const file = normalizedStage ? this.storage.stageFile(normalizedWorkspace, normalizedStage) : this.storage.workspaceFile(normalizedWorkspace);
      const current = normalizedStage ? this.storage.readStage(normalizedWorkspace, normalizedStage) : this.storage.readWorkspace(normalizedWorkspace);
      const links = current.data.tracker_links || [];
      const remaining = links.filter((link) => link.url !== parsed.url);
      if (remaining.length === links.length) return this.result({ workspace: normalizedWorkspace, stage: normalizedStage, issue: parsed }, []);
      current.data.tracker_links = remaining;
      current.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(file, current.data, current.body);
      generateProjections(this.storage);
      return this.result({ workspace: normalizedWorkspace, stage: normalizedStage, issue: parsed }, [file]);
    });
  }

  renameSession(workspace, stage, sessionId, summary) {
    if (!summary?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Summary is required");
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const session = assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      if (session.summary === summary.trim()) return this.result({ session_id: sessionId, summary: summary.trim() }, []);
      this.writeEvents([event("session.renamed", workspace, stage, session.ordinal, sessionId, actor(this.options), { summary: summary.trim() })]);
      return this.result({ session_id: sessionId, summary: summary.trim() }, []);
    });
  }

  closeSession(workspace, stage, sessionId, reason = "closed", state = "closed") {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const session = assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      this.writeEvents([event(`session.${state}`, workspace, stage, session.ordinal, sessionId, actor(this.options), { reason })]);
      return this.result({ session_id: sessionId, state }, []);
    });
  }

  forceCloseSession(workspace, stage, sessionId, reason, confirmation) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!sessionId?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Session ID is required");
    if (!reason?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Force-close reason is required");
    if (confirmation !== "FORCE_CLOSE") fail(ERROR_CODES.CONFIRMATION_REQUIRED, "Force close requires confirmation FORCE_CLOSE", { expected: "FORCE_CLOSE" });
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const session = this.storage.readEvents().length
        ? this.sessionById(sessionId)
        : null;
      if (!session || session.workspace !== workspace || session.stage !== stage) fail(ERROR_CODES.NOT_FOUND, "Session not found", { session_id: sessionId, workspace, stage });
      if (session.state === "closed") return this.result({ session_id: sessionId, state: "closed", idempotent: true }, []);
      if (session.state !== "active") fail(ERROR_CODES.SESSION_NOT_ACTIVE, "Session is not active", { session_id: sessionId, state: session.state });
      this.writeEvents([event("session.closed", workspace, stage, session.ordinal, sessionId, actor(this.options), { reason: reason.trim(), forced: true })]);
      generateProjections(this.storage);
      return this.result({ session_id: sessionId, state: "closed", forced: true, reason: reason.trim() }, []);
    });
  }

  handoff(workspace, stage, sessionId, options = {}) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const session = assertActive(this.storage.readEvents(), workspace, stage, sessionId);
      this.writeEvents([event("session.handed_off", workspace, stage, session.ordinal, sessionId, actor(this.options), { reason: options.reason || "handoff" })]);
      generateProjections(this.storage);
      return this.result({ session_id: sessionId, state: "handed_off" }, []);
    });
  }

  abandon(workspace, stage, sessionId, reason = "abandoned") {
    return this.closeSession(workspace, stage, sessionId, reason, "abandoned");
  }

  reopenStage(workspace, stage, reason) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    if (!reason?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Reopen reason is required");
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const workspaceRecord = this.storage.readWorkspace(workspace);
      if (workspaceRecord.data.status === "cancelled") fail(ERROR_CODES.INVALID_STATE, "Cannot reopen a stage in a cancelled workspace");
      const record = this.storage.readStage(workspace, stage);
      const active = activeSession(this.storage.readEvents(), workspace, stage);
      if (active) fail(ERROR_CODES.ACTIVE_SESSION_EXISTS, "Cannot reopen a stage with an active session", { session_id: active.session_id });
      if (record.data.status !== "completed") fail(ERROR_CODES.INVALID_STATE, "Only completed stages can be reopened", { status: record.data.status });
      const reopenedAt = new Date().toISOString();
      const previousResult = stageResult(record);
      const stages = this.listStages(workspace).data.stages;
      const targets = directDependents(stages, stage);
      const entry = { at: reopenedAt, reason: reason.trim(), actor: actor(this.options), ...(previousResult ? { previous_result: previousResult } : {}) };
      record.data.status = "in_progress";
      record.data.reopen_history = [...(record.data.reopen_history || []), entry];
      record.data.updated_at = reopenedAt;
      const history = record.body.match(/\n## Reopen History[\s\S]*?(?=\n## (?:Result|Archive History)|$)/)?.[0]
        || "\n\n## Reopen History\n";
      const priorResult = previousResult ? `\n  Previous result: ${previousResult}` : "";
      const archiveHistory = record.body.match(/\n## Archive History[\s\S]*?(?=\n## (?:Result|Reopen History)|$)/)?.[0] || "";
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), record.data, `${body(record.data.title, record.data.goal, record.data.prompt).trimEnd()}${history}\n- ${reopenedAt}: ${reason.trim()}${priorResult}\n${archiveHistory}`);
      const dependencyStatus = targets.length ? this.handoffs().append(workspace, { type: "status", sourceStage: stage, targetStages: targets, targetGenerations: targetGenerations(stages, stage, targets), satisfied: false, reason: "reopened", createdAt: reopenedAt, actor: actor(this.options) }) : null;
      if (workspaceRecord.data.status === "completed") {
        workspaceRecord.data.status = "in_progress";
        workspaceRecord.data.updated_at = reopenedAt;
        this.storage.writeMarkdown(this.storage.workspaceFile(workspace), workspaceRecord.data, workspaceRecord.body);
      }
      generateProjections(this.storage);
      return this.result({ workspace, stage, status: "in_progress", reopen: entry, session_started: false, resume_required: true, ...(dependencyStatus ? { dependency_status: dependencyStatus } : {}) }, [workspace, stage, ...(dependencyStatus ? [this.storage.dependencyHandoffsFile(workspace)] : [])]);
    });
  }

  finish(workspace, stage, sessionId, options = {}) {
    workspace = normalizeWorkspaceId(workspace);
    stage = normalizeStageId(stage);
    return this.transact(`stage-${workspace}-${stage}`, () => {
      const events = this.storage.readEvents();
      const current = this.storage.readStage(workspace, stage);
      this.assertDependenciesCompleted(workspace, current);
      const known = reduceSessions(events).find((item) => item.session_id === sessionId && item.workspace === workspace && item.stage === stage);
      if (current.data.status === "completed") {
        if (known?.state === "closed") return this.result({ session_id: sessionId, workspace, stage, state: "closed", status: "completed" }, []);
        fail(ERROR_CODES.SESSION_NOT_ACTIVE, "Session did not complete this stage");
      }
      const knowledgeReview = options.knowledgeReview || "auto";
      if (!['auto', 'added', 'none'].includes(knowledgeReview)) fail(ERROR_CODES.INVALID_ARGUMENT, "Knowledge review must be 'auto', 'added' or 'none'");
      const knowledgeEntries = this.listKnowledge(workspace).data;
      const execution = this.storage.readStageExecution(workspace, stage);
      const executionData = execution ? executionReadModel(execution) : null;
      const executionWarnings = executionData ? [
        ...(executionData.remaining.length ? [`${executionData.remaining.length} remaining item(s)`] : []),
        ...(executionData.blockers.length ? [`${executionData.blockers.length} blocker(s) or open question(s)`] : []),
        ...(executionData.verification.length ? [`${executionData.verification.length} pending verification item(s)`] : []),
      ] : [];
      const active = activeSession(events, workspace, stage);
      if (!active || active.session_id !== sessionId) fail(active ? ERROR_CODES.ACTIVE_SESSION_EXISTS : ERROR_CODES.SESSION_NOT_ACTIVE, active ? "Another active session owns this stage" : "Session is not active");
      const stages = this.listStages(workspace).data.stages;
      const targets = directDependents(stages, stage);
      const result = options.result?.trim() || "Stage completed.";
      const handoffOutcome = options.handoffOutcome?.trim() || result;
      if (targets.length && (!handoffOutcome || handoffOutcome.length > 4000)) fail(ERROR_CODES.INVALID_ARGUMENT, "handoffOutcome must be a bounded non-empty summary when the final result exceeds the handoff limit");
      const evidence = this.handoffEvidence(workspace, options);
      const verification = boundedList(options.verification, "verification");
      const blockers = boundedList(options.blockers, "blockers");
      this.writeEvents([event("session.closed", workspace, stage, active.ordinal, sessionId, actor(this.options), { reason: "stage_completed" })]);
      current.data.status = "completed";
      current.data.updated_at = new Date().toISOString();
      this.storage.writeMarkdown(this.storage.stageFile(workspace, stage), current.data, `${current.body}\n\n## Result\n\n${result}`);
      const finalHandoff = targets.length ? this.handoffs().append(workspace, { type: "handoff", kind: "final", sourceStage: stage, targetStages: targets, targetGenerations: targetGenerations(stages, stage, targets), outcome: handoffOutcome, evidence, verification, blockers, createdAt: current.data.updated_at, actor: actor(this.options), sourceSessionId: sessionId }) : null;
      generateProjections(this.storage);
      const promptReview = this.listStages(workspace).data.stages
        .filter((item) => Number(item.stage) > Number(stage) && !["completed", "archived"].includes(item.status))
        .map(({ stage: id, title, description, prompt, status }) => ({ stage: id, title, description, prompt: prompt || null, status }));
      const data = { session_id: sessionId, workspace, stage, state: "closed", status: "completed", next_stage_started: false, knowledge_review: knowledgeReview, knowledge_entries: knowledgeEntries.length, active_knowledge_entries: activeKnowledge(knowledgeEntries).length, prompt_review: promptReview, ...(finalHandoff ? { final_handoff: finalHandoff } : {}), ...(executionData ? { execution_state: executionData, execution_warnings: executionWarnings } : {}) };
      const incompleteStages = this.listStages(workspace).data.stages.filter((item) => !["completed", "archived"].includes(item.status));
      const next = incompleteStages.length ? null : {
        action: "workspace_finish",
        workspace,
        command: `/wc workspace finish ${workspace}`,
        reason: "All workspace stages are completed",
      };
      return this.result(data, [workspace, stage, ...(finalHandoff ? [this.storage.dependencyHandoffsFile(workspace)] : [])], next);
    });
  }

  help(command = "") {
    return this.result(commandHelp(command), []);
  }

  result(data, changed, next = null) {
    return { ok: true, data, changed, next };
  }
}
