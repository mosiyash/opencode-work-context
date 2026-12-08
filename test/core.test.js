import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeStageId, normalizeWorkspaceId, WorkContext } from "../src/index.js";
import { ERROR_CODES, WorkContextError } from "../src/errors.js";
import { event } from "../src/sessions.js";
import { renderTitle } from "../src/title.js";
import { WORK_CONTEXT_COMMAND_ROUTES } from "../src/command-help.js";
import { createToolDefinitions } from "../src/tool-definitions.js";

const makeRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "work-context-test-"));
const removeRoot = (root) => fs.rmSync(root, { recursive: true, force: true });

test("create writes canonical metadata, events and projections", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test", sessionId: "session-1" });
    const result = context.createWorkspace("Test workspace", { workspace: "999997", sessionId: "session-1" });

    assert.equal(result.ok, true);
    assert.equal(result.data.ordinal, "01/01");
    assert.equal(context.storage.readWorkspace("999997").data.status, "in_progress");
    assert.equal(context.storage.readWorkspace("999997").data.mode, "standard");
    assert.match(fs.readFileSync(path.join(root, ".work-context", "INDEX.md"), "utf8"), /999997/);
    assert.equal(context.storage.readEvents().length, 1);
  } finally {
    removeRoot(root);
  }
});

test("workspace mode defaults safely for legacy records and can be changed explicitly", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Startup mode workspace", { workspace: "999990", sessionId: "startup-session", mode: "startup" });
    assert.equal(context.storage.readWorkspace("999990").data.mode, "startup");
    assert.throws(() => context.createWorkspace("Invalid mode workspace", { workspace: "999989", sessionId: "invalid-session", mode: "invalid" }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);

    context.createWorkspace("Legacy mode workspace", { workspace: "999991", sessionId: "session-1" });
    const record = context.storage.readWorkspace("999991");
    delete record.data.mode;
    context.storage.writeMarkdown(context.storage.workspaceFile("999991"), record.data, record.body);

    assert.equal(context.listWorkspaces().data.find((workspace) => workspace.workspace === "999991").mode, "standard");
    assert.equal(context.listStages("999991").data.mode, "standard");
    assert.equal(context.storage.readWorkspace("999991").data.mode, undefined);

    const changed = context.setWorkspaceMode("999991", "startup");
    assert.deepEqual(changed.data, { workspace: "999991", mode: "startup" });
    assert.equal(context.storage.readWorkspace("999991").data.mode, "startup");
    assert.throws(() => context.setWorkspaceMode("999991", "invalid"), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);

    record.data.mode = "invalid";
    context.storage.writeMarkdown(context.storage.workspaceFile("999991"), record.data, record.body);
    assert.throws(() => context.storage.readWorkspace("999991"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
  } finally { removeRoot(root); }
});

test("checklist commit mode defaults, overrides, clears, and preserves legacy records", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Commit mode workspace", { workspace: "999988", sessionId: "planning" });
    context.handoff("999988", "01", "planning");
    context.addStage("999988", "Implementation", { prompt: "Implement and verify the change." });

    const workspace = context.storage.readWorkspace("999988");
    const stage = context.storage.readStage("999988", "02");
    assert.equal(workspace.data.commit_mode, "manual");
    assert.equal(stage.data.commit_mode, undefined);
    assert.equal(context.listWorkspaces().data.find((item) => item.workspace === "999988").commit_mode, "manual");

    assert.deepEqual(context.setWorkspaceCommitMode("999988", "per_item").data, { workspace: "999988", commit_mode: "per_item" });
    assert.deepEqual(context.readEffectiveCommitMode("999988", "02").data, { workspace: "999988", stage: "02", mode: "per_item", source: "workspace" });
    assert.deepEqual(context.setStageCommitMode("999988", "02", "manual").data, { workspace: "999988", stage: "02", commit_mode: "manual", effective_commit_mode: "manual", commit_mode_source: "stage" });
    assert.deepEqual(context.setStageCommitMode("999988", "02", null).data, { workspace: "999988", stage: "02", commit_mode: null, effective_commit_mode: "per_item", commit_mode_source: "workspace" });
    assert.equal(context.storage.readStage("999988", "02").data.commit_mode, undefined);
    assert.throws(() => context.setWorkspaceCommitMode("999988", "coherent"), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    assert.throws(() => context.setStageCommitMode("999988", "02", "coherent"), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);

    delete workspace.data.commit_mode;
    context.storage.writeMarkdown(context.storage.workspaceFile("999988"), workspace.data, workspace.body);
    delete stage.data.commit_mode;
    context.storage.writeMarkdown(context.storage.stageFile("999988", "02"), stage.data, stage.body);
    assert.equal(context.listStages("999988").data.commit_mode, "manual");
    assert.equal(context.storage.readWorkspace("999988").data.commit_mode, undefined);
    assert.equal(context.storage.readStage("999988", "02").data.commit_mode, undefined);

    workspace.data.commit_mode = "coherent";
    context.storage.writeMarkdown(context.storage.workspaceFile("999988"), workspace.data, workspace.body);
    assert.throws(() => context.storage.readWorkspace("999988"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
    workspace.data.commit_mode = "manual";
    context.storage.writeMarkdown(context.storage.workspaceFile("999988"), workspace.data, workspace.body);
    stage.data.commit_mode = "coherent";
    context.storage.writeMarkdown(context.storage.stageFile("999988", "02"), stage.data, stage.body);
    assert.throws(() => context.storage.readStage("999988", "02"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
  } finally { removeRoot(root); }
});

test("workspace creation cannot reuse an associated OpenCode session ID", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("First workspace", { workspace: "999992", sessionId: "internal-1", opencodeSessionId: "oc-shared" });
    const eventsBefore = context.storage.readEvents();

    assert.throws(
      () => context.createWorkspace("Second workspace", { workspace: "999993", sessionId: "internal-2", opencodeSessionId: "oc-shared" }),
      (error) => error.code === ERROR_CODES.CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED,
    );
    assert.deepEqual(context.storage.readEvents(), eventsBefore);
    assert.equal(fs.existsSync(context.storage.workspaceDir("999993")), false);
    assert.equal(context.sessionByOpenCodeId("oc-shared").workspace, "999992");
  } finally {
    removeRoot(root);
  }
});

test("workspace list includes stage descriptions", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Described workspace", { workspace: "999990", sessionId: "session-1" });

    const stage = context.listStages("999990").data.stages[0];
    assert.equal(stage.title, "Planning");
    assert.equal(stage.description, stage.goal);
    assert.equal(stage.description, "Clarify the work goal and constraints");
    assert.match(stage.prompt, /decompose the work into the following stages/);
    assert.match(stage.prompt, /continuously available coordination surface/);
  } finally {
    removeRoot(root);
  }
});

test("unpadded identifiers normalize once and remain canonical in storage and results", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    const created = context.createWorkspace("Short IDs", { workspace: "8", sessionId: "planning" });
    assert.equal(created.data.workspace, "000008");

    context.finish("8", "1", "planning", { knowledgeReview: "none" });
    const added = context.addStage("8", "Implementation", { prompt: "Implement it." });
    assert.equal(added.data.workspace, "000008");
    assert.equal(added.data.stage, "02");
    assert.deepEqual(context.storage.readStage("000008", "02").data.depends_on, []);

    const resumed = context.startSession("8", "2", { sessionId: "implementation" });
    assert.equal(resumed.data.workspace, "000008");
    assert.equal(resumed.data.stage, "02");
    assert.equal(context.storage.readEvents().at(-1).workspace, "000008");
    assert.equal(context.storage.readEvents().at(-1).stage, "02");

    context.handoff("8", "2", "implementation");
    assert.equal(context.archiveStage("8", "2").data.stage, "02");
    assert.equal(context.listStages("8").data.workspace, "000008");
  } finally {
    removeRoot(root);
  }
});

test("identifier normalization rejects ambiguous and out-of-range forms", () => {
  assert.equal(normalizeWorkspaceId("1"), "000001");
  assert.equal(normalizeWorkspaceId("000001"), "000001");
  assert.equal(normalizeWorkspaceId("999999"), "999999");
  assert.equal(normalizeStageId("1"), "01");
  assert.equal(normalizeStageId("01"), "01");
  assert.equal(normalizeStageId("99"), "99");

  for (const value of ["0", "000000", "-1", "+1", "1.0", " 1", "1 ", "0000001", "1000000", 1, null, undefined]) {
    assert.throws(() => normalizeWorkspaceId(value), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
  }
  for (const value of ["0", "00", "-1", "+1", "1.0", " 1", "1 ", "001", "100", 1, null, undefined]) {
    assert.throws(() => normalizeStageId(value), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
  }
});

test("normalized nonexistent identifiers return NOT_FOUND", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    assert.throws(() => context.listStages("9"), (error) => error.code === ERROR_CODES.NOT_FOUND);
  } finally {
    removeRoot(root);
  }
});

test("workspace finish requires all stages to be completed", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Incomplete workspace", { workspace: "999989", sessionId: "session-1" });

    assert.throws(
      () => context.finishWorkspace("999989"),
      (error) => error instanceof WorkContextError
        && error.code === ERROR_CODES.INVALID_STATE
        && error.details.incompleteStages[0].stage === "01",
    );
    assert.equal(context.storage.readWorkspace("999989").data.status, "in_progress");
  } finally {
    removeRoot(root);
  }
});

test("stage prompt is optional but preserved separately from its description", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Prompt workspace", { workspace: "999986", sessionId: "session-1" });
    context.handoff("999986", "01", "session-1");

    context.addStage("999986", "Without prompt");
    const created = context.addStage("999986", "With prompt", {
      goal: "Short stage description",
      prompt: "Inspect the existing implementation, implement the agreed change, and verify it with regression tests.",
    });

    const stages = context.listStages("999986").data.stages;
    assert.equal(stages[1].prompt, undefined);
    assert.equal(stages[2].description, "Short stage description");
    assert.match(stages[2].prompt, /Inspect the existing implementation/);
    assert.match(context.storage.readStage("999986", "03").body, /## Prompt/);
    assert.deepEqual(created.data, { workspace: "999986", stage: "03", status: "planned", session_started: false, resume_required: true });
  } finally {
    removeRoot(root);
  }
});

test("resume returns the saved prompt and a continuation summary", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Resume workspace", { workspace: "999985", sessionId: "session-1" });
    context.handoff("999985", "01", "session-1");
    context.addStage("999985", "Implementation", {
      goal: "Ship a reliable user-facing feature",
      prompt: "Implement the feature and add regression coverage.",
    });

    const first = context.startSession("999985", "02", { sessionId: "session-2" });
    assert.equal(first.data.resume.first, true);
    assert.equal(first.data.prompt, "Implement the feature and add regression coverage.");
    assert.equal(first.data.resume.next_action, "start_work");
    assert.match(first.data.resume.instruction, /Implement the feature and add regression coverage/);
    assert.match(first.data.resume.instruction, /Use the user's language/);
    assert.match(first.data.resume.instruction, /plain, non-technical language/);
    assert.match(first.data.resume.instruction, /In this stage we will/);
    assert.match(first.data.resume.instruction, /Do not ask for generic confirmation/);
    assert.match(first.data.resume.instruction, /Do not invoke stage finish unless the user explicitly requests/);
    assert.deepEqual(first.data.resume.presentation, {
      workspace_title: "Resume workspace",
      stage_title: "Implementation",
      goal: "Ship a reliable user-facing feature",
      scope: "Implement the feature and add regression coverage.",
      previous_result: null,
      previous_session_summary: null,
      commit_mode: { mode: "manual", source: "workspace" },
    });
    assert.deepEqual(first.data.resume.context, {
      essence: "Ship a reliable user-facing feature",
      previous: "No previous progress was recorded.",
      now: "Implement the feature and add regression coverage.",
      workspace_knowledge: [],
      commit_mode: { mode: "manual", source: "workspace" },
      lifecycle: { automatic_finish_allowed: false },
    });

    context.renameSession("999985", "02", "session-2", "Implemented the main logic; verification remains.");
    context.handoff("999985", "02", "session-2");
    const second = context.startSession("999985", "02", { sessionId: "session-3" });
    assert.equal(second.data.resume.first, false);
    assert.equal(second.data.resume.next_action, "start_work");
    assert.match(second.data.resume.summary, /verification remains/);
    assert.equal(second.data.resume.last_session_summary, "Implemented the main logic; verification remains.");
    assert.equal(second.data.resume.context.previous, "Implemented the main logic; verification remains.");
    assert.doesNotMatch(second.data.resume.instruction, /wait for the user's confirmation/);
    assert.match(second.data.resume.instruction, /continue with the work immediately/);
  } finally {
    removeRoot(root);
  }
});

test("resume guidance treats broad decomposable scope as a focused decision without changing start_work semantics", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Scope decision workspace", { workspace: "999958", sessionId: "planning" });
    context.handoff("999958", "01", "planning");
    context.addStage("999958", "Coherent vertical slice", {
      prompt: "Add the migration, persistence, use case, authorization, audit, UI, tests, and documentation for one account-scoped person-card outcome.",
    });
    context.addStage("999958", "Decomposable product scope", {
      prompt: "Deliver a person card, self-service profile, confirmed user-person linking, sensitive-change approval, property rights, billing accounts, and transport workflows.",
    });

    const coherent = context.startSession("999958", "02", { sessionId: "coherent" });
    const broad = context.startSession("999958", "03", { sessionId: "broad" });

    assert.equal(coherent.data.resume.next_action, "start_work");
    assert.match(coherent.data.resume.instruction, /may all be necessary parts of one outcome/);
    assert.match(coherent.data.resume.instruction, /does not make a stage too broad/);
    assert.equal(broad.data.resume.next_action, "start_work");
    assert.match(broad.data.resume.instruction, /several materially independent user outcomes/);
    assert.match(broad.data.resume.instruction, /group the actual workload into 3-7 outcome-oriented blocks/);
    assert.match(broad.data.resume.instruction, /implement the full scope, or accept the minimal slice/);
    assert.match(broad.data.resume.instruction, /not a generic approval gate/);
    assert.match(broad.data.resume.instruction, /never authorizes automatic simplification/);
    assert.match(broad.data.resume.instruction, /Do not ask again.*recorded execution decision/s);

    context.replaceStageExecution("999958", "03", "broad", 0, {
      remaining: ["Implement the confirmed full scope"],
      decisions: ["The user confirmed the full scope as intentional and coherent."],
    });
    context.handoff("999958", "03", "broad");
    const confirmed = context.startSession("999958", "03", { sessionId: "confirmed" });
    assert.equal(confirmed.data.resume.next_action, "start_work");
    assert.deepEqual(confirmed.data.resume.context.execution_state.decisions, ["The user confirmed the full scope as intentional and coherent."]);
    assert.match(confirmed.data.resume.instruction, /Do not ask again when.*recorded execution decision/s);
  } finally { removeRoot(root); }
});

test("scope narrowing contract uses execution decisions and planned stages while exposing partial persistence", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Narrowed scope workspace", { workspace: "999957", sessionId: "planning" });
    context.handoff("999957", "01", "planning");
    context.addStage("999957", "Broad implementation", { prompt: "Deliver the complete account administration product." });
    const resumed = context.startSession("999957", "02", { sessionId: "implementation" });
    context.replaceStageExecution("999957", "02", "implementation", 0, {
      scope: ["Current outcome: create and edit an account-scoped person card"],
      remaining: ["Implement the accepted person-card slice"],
      decisions: [
        "The user selected the minimal slice.",
        "Non-goals: self-service profiles and user-person linking.",
      ],
    });

    const deferred = context.addStage("999957", "Profile and self-service", {
      prompt: "Implement the confirmed deferred profile and self-service outcome.",
    });
    assert.equal(deferred.data.status, "planned");
    assert.equal(deferred.data.session_started, false);
    assert.throws(
      () => context.addStage("999957", "Invalid deferred dependency", { dependsOn: ["01"] }),
      (error) => error.code === ERROR_CODES.PLANNING_DEPENDENCY_FORBIDDEN,
    );

    const stages = context.listStages("999957").data.stages;
    assert.deepEqual(stages.map((stage) => stage.title), ["Planning", "Broad implementation", "Profile and self-service"]);
    assert.equal(stages[2].status, "planned");
    assert.deepEqual(stages[2].depends_on, []);
    assert.equal(context.sessionById("implementation").stage, "02");
    assert.match(resumed.data.resume.instruction, /Never create stages for rejected or merely speculative work/);
    assert.match(resumed.data.resume.instruction, /individually transactional, not batch-atomic/);
    assert.match(resumed.data.resume.instruction, /do not claim the backlog is saved or start implementation/);

    const executionHelp = context.help("stage execution update").data.note;
    const stageHelp = context.help("stage add").data.note;
    const resumeHelp = context.help("resume").data.note;
    assert.match(executionHelp, /accepted narrowed outcome/);
    assert.match(stageHelp, /Rejected and speculative work must not become stages/);
    assert.match(stageHelp, /partial failure/);
    assert.match(resumeHelp, /cross-layer coherent vertical slice/);
    assert.match(resumeHelp, /planned session-neutral stage/);
  } finally { removeRoot(root); }
});

test("per-item resume policy authorizes bounded commits without changing ledger completion", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Per-item workspace", { workspace: "999984", sessionId: "planning", mode: "startup" });
    context.handoff("999984", "01", "planning");
    context.addStage("999984", "Implementation", { prompt: "Implement and verify the change." });
    context.setWorkspaceCommitMode("999984", "per_item");
    context.startSession("999984", "02", { sessionId: "implementation-1" });
    context.replaceStageExecution("999984", "02", "implementation-1", 0, { remaining: ["Implement change"], scope: [], completed: [], decisions: [], blockers: [], verification: ["Run focused tests"] });
    context.handoff("999984", "02", "implementation-1");
    const resumed = context.startSession("999984", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation" });

    assert.deepEqual(resumed.data.resume.context.commit_mode, { mode: "per_item", source: "workspace" });
    assert.match(resumed.data.resume.instruction, /explicit patch boundary/);
    assert.match(resumed.data.resume.instruction, /read_effective_commit_mode/);
    assert.match(resumed.data.resume.instruction, /acknowledge_commit to bind publication to Current/);
    assert.match(resumed.data.resume.instruction, /Only a ready exact candidate explicitly related to this stage/);
    assert.match(resumed.data.resume.instruction, /Shared foundation and unconfirmed integration candidates do not satisfy Current completion/);
    assert.match(resumed.data.resume.instruction, /do not complete Current/);
    assert.match(resumed.data.resume.instruction, /continue that promoted Current immediately in the same turn/);
    assert.match(resumed.data.resume.instruction, /Never treat complete-current itself as a stop boundary/);
    context.setWorkspaceCommitMode("999984", "manual");
    assert.deepEqual(context.readEffectiveCommitMode("999984", "02").data, { workspace: "999984", stage: "02", mode: "manual", source: "workspace" });
    const completed = context.completeCurrentExecution("999984", "02", "implementation", 1);
    assert.equal(completed.data.completed[0], "Implement change");
  } finally { removeRoot(root); }
});

test("startup per-item working stages require Current before implementation", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Mandatory checklist", { workspace: "999961", sessionId: "planning", mode: "startup" });
    context.handoff("999961", "01", "planning");
    context.addStage("999961", "Implementation", { prompt: "Implement the bounded change." });
    context.setWorkspaceCommitMode("999961", "per_item");

    const resumed = context.startSession("999961", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation" });
    assert.equal(resumed.data.resume.next_action, "initialize_execution");
    assert.match(resumed.data.resume.instruction, /no Current item exists/);
    assert.match(resumed.data.resume.instruction, /Do not inspect or modify application code/);
    assert.match(context.mandatoryChecklistReminder("999961", "02"), /no Current item exists/);

    context.replaceStageExecution("999961", "02", "implementation", 0, { remaining: ["Implement change"] });
    assert.match(context.mandatoryChecklistReminder("999961", "02"), /work only on Current \(Implement change\)/);
    assert.equal(context.mandatoryChecklistReminder("999961", "01"), null);
  } finally { removeRoot(root); }
});

test("promptless per-item resume retains questions-first behavior and commit preflight policy", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Promptless policy", { workspace: "999962", sessionId: "planning" });
    context.handoff("999962", "01", "planning");
    context.addStage("999962", "Implementation");
    context.setWorkspaceCommitMode("999962", "per_item");
    const resumed = context.startSession("999962", "02", { sessionId: "implementation" });

    assert.equal(resumed.data.resume.next_action, "ask_questions");
    assert.match(resumed.data.resume.instruction, /Do not inspect or modify application code yet/);
    assert.match(resumed.data.resume.instruction, /read_effective_commit_mode/);
  } finally { removeRoot(root); }
});

test("resume exposes startup policy only to associated OpenCode sessions", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Startup policy", { workspace: "999964", sessionId: "startup-planning", mode: "startup" });
    context.handoff("999964", "01", "startup-planning");

    const unassociated = context.startSession("999964", "01", { sessionId: "startup-core" });
    assert.equal(unassociated.data.resume.context.workflow_policy, undefined);
    assert.doesNotMatch(unassociated.data.resume.instruction, /Startup workflow policy/);
    context.handoff("999964", "01", "startup-core");

    const associated = context.startSession("999964", "01", { sessionId: "startup-associated", opencodeSessionId: "oc-startup" });
    assert.equal(associated.data.resume.context.workflow_policy.mode, "startup");
    assert.match(associated.data.resume.instruction, /shared dirty worktree and concurrent stages are expected/i);
    assert.match(associated.data.resume.instruction, /Capture ready work promptly/);
    assert.match(associated.data.resume.instruction, /exact candidate.*shared foundation candidate.*integration candidate/);
    assert.match(associated.data.resume.instruction, /complete files containing unrelated stage work are not reasons to stop/);
    assert.match(associated.data.resume.instruction, /concrete patch conflict.*incoherent candidate boundary.*failed required verification/);

    context.createWorkspace("Standard policy", { workspace: "999963", sessionId: "standard-planning" });
    context.handoff("999963", "01", "standard-planning");
    const standard = context.startSession("999963", "01", { sessionId: "standard-associated", opencodeSessionId: "oc-standard" });
    assert.equal(standard.data.resume.context.workflow_policy, undefined);
    assert.doesNotMatch(standard.data.resume.instruction, /Startup workflow policy/);
  } finally { removeRoot(root); }
});

test("resume accepts archived working-stage dependencies and continues a handed-off stage", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Archived dependency workspace", { workspace: "999968", sessionId: "session-1" });
    context.handoff("999968", "01", "session-1");
    context.addStage("999968", "Preparation", { prompt: "Prepare the change." });
    context.startSession("999968", "02", { sessionId: "session-2" });
    context.handoff("999968", "02", "session-2");
    context.archiveStage("999968", "02");
    context.addStage("999968", "Implementation", { dependsOn: ["02"], prompt: "Implement the change." });

    context.startSession("999968", "3", { sessionId: "session-3" });
    context.handoff("999968", "03", "session-3");
    const resumed = context.startSession("999968", "3", { sessionId: "session-4" });

    assert.equal(resumed.data.resume.next_action, "start_work");
    assert.equal(resumed.data.ordinal, "03/02");
  } finally {
    removeRoot(root);
  }
});

test("working stages cannot depend on Planning and resume honors working-stage dependencies", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Dependency state workspace", { workspace: "999967", sessionId: "session-1" });
    context.handoff("999967", "01", "session-1");
    assert.throws(
      () => context.addStage("999967", "Invalid dependency", { dependsOn: ["01"], prompt: "Do not start." }),
      (error) => error instanceof WorkContextError && error.code === ERROR_CODES.PLANNING_DEPENDENCY_FORBIDDEN,
    );
    context.addStage("999967", "Preparation", { prompt: "Prepare the change." });
    context.addStage("999967", "Permitted", { dependsOn: ["02"], prompt: "Implement the change." });
    context.addStage("999967", "Blocked", { dependsOn: ["03"], prompt: "Wait for the dependency." });

    assert.equal(context.startSession("999967", "02", { sessionId: "session-2" }).data.resume.next_action, "start_work");
    context.finish("999967", "02", "session-2", { knowledgeReview: "none" });
    assert.equal(context.startSession("999967", "03", { sessionId: "session-3" }).data.resume.next_action, "start_work");
    assert.throws(
      () => context.startSession("999967", "04", { sessionId: "session-4" }),
      (error) => error instanceof WorkContextError && error.code === ERROR_CODES.INVALID_STATE,
    );
  } finally {
    removeRoot(root);
  }
});

test("resume waits only for an explicit confirmation directive", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Confirmation workspace", { workspace: "999978", sessionId: "session-1" });
    context.handoff("999978", "01", "session-1");
    context.addStage("999978", "Approval gate", {
      prompt: "Prepare the migration plan.\nRESUME_CONFIRMATION: required",
    });

    const result = context.startSession("999978", "02", { sessionId: "session-2" });

    assert.equal(result.data.resume.next_action, "await_confirmation");
    assert.match(result.data.resume.instruction, /Ask for the explicitly required confirmation/);

    context.addStage("999978", "Lowercase is not a directive", {
      prompt: "Prepare the migration plan.\nresume_confirmation: required",
    });
    context.addStage("999978", "Extra spacing is not a directive", {
      prompt: "Prepare the migration plan.\nRESUME_CONFIRMATION:  required",
    });
    assert.equal(context.startSession("999978", "03", { sessionId: "session-3" }).data.resume.next_action, "start_work");
    assert.equal(context.startSession("999978", "04", { sessionId: "session-4" }).data.resume.next_action, "start_work");
  } finally { removeRoot(root); }
});

test("resume exposes a preserved stage result as previous progress", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Result workspace", { workspace: "999979", sessionId: "session-1" });
    context.handoff("999979", "01", "session-1");
    context.addStage("999979", "Implementation", { prompt: "Complete the remaining verification." });
    context.startSession("999979", "02", { sessionId: "session-2" });
    context.finish("999979", "02", "session-2", { result: "Core implementation is complete; browser verification remains.", knowledgeReview: "none" });
    context.reopenStage("999979", "02", "Verification was incomplete");

    const resumed = context.startSession("999979", "02", { sessionId: "session-3" });

    assert.equal(resumed.data.resume.presentation.previous_result, "Core implementation is complete; browser verification remains.");
    assert.equal(resumed.data.resume.presentation.previous_session_summary, null);
    assert.equal(resumed.data.resume.context.previous, "Core implementation is complete; browser verification remains.");
  } finally { removeRoot(root); }
});

test("resume blocks implementation when a stage has no prompt", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Unspecified resume workspace", { workspace: "999977", sessionId: "session-1" });
    context.handoff("999977", "01", "session-1");
    context.addStage("999977", "Unspecified implementation");

    const result = context.startSession("999977", "02", { sessionId: "session-2" });

    assert.equal(result.data.resume.next_action, "ask_questions");
    assert.match(result.data.resume.instruction, /Do not inspect or modify application code/);
  } finally {
    removeRoot(root);
  }
});

test("resume exposes automatic completion only from the Planning-stage agreement", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Completion agreement workspace", { workspace: "999969", sessionId: "session-1" });
    context.updateStagePrompt("999969", "01", "Plan the work.\nAUTO_STAGE_FINISH: allowed");
    context.handoff("999969", "01", "session-1");
    context.addStage("999969", "Implementation", { prompt: "Implement the change." });

    const resumed = context.startSession("999969", "02", { sessionId: "session-2" });

    assert.equal(resumed.data.resume.context.lifecycle.automatic_finish_allowed, true);
    assert.match(resumed.data.resume.instruction, /AUTO_STAGE_FINISH: allowed/);
  } finally { removeRoot(root); }
});

test("resume includes active workspace knowledge and excludes superseded entries", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Shared knowledge workspace", { workspace: "999976", sessionId: "session-1" });
    context.handoff("999976", "01", "session-1");
    context.addKnowledge("999976", { title: "Old decision", kind: "decision", text: "Use the old adapter.", sources: ["stage:01"] });
    context.addKnowledge("999976", { title: "Current decision", kind: "decision", text: "Use the structured adapter.", sources: ["stage:01"] });
    context.supersedeKnowledge("999976", "KC-0001", "KC-0002");
    context.addStage("999976", "Implementation", { prompt: "Implement the structured adapter." });

    const result = context.startSession("999976", "02", { sessionId: "session-2" });

    assert.deepEqual(result.data.resume.context.workspace_knowledge, [{
      id: "KC-0002",
      title: "Current decision",
      kind: "decision",
      text: "Use the structured adapter.",
      sources: ["stage:01"],
    }]);
  } finally {
    removeRoot(root);
  }
});

test("force close requires confirmation, closes stale active sessions, and is idempotent", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Force close workspace", { workspace: "999981", sessionId: "session-1" });
    context.handoff("999981", "01", "session-1");
    context.addStage("999981", "Stale stage");
    const session = context.startSession("999981", "02", { sessionId: "stale-session" });

    assert.throws(
      () => context.forceCloseSession("999981", "02", session.data.session_id, "stale", "no"),
      (error) => error instanceof WorkContextError && error.code === ERROR_CODES.CONFIRMATION_REQUIRED,
    );
    const result = context.forceCloseSession("999981", "02", session.data.session_id, "OpenCode session is unavailable", "FORCE_CLOSE");
    assert.deepEqual(result.data, {
      session_id: session.data.session_id,
      state: "closed",
      forced: true,
      reason: "OpenCode session is unavailable",
    });
    const repeated = context.forceCloseSession("999981", "02", session.data.session_id, "same reason", "FORCE_CLOSE");
    assert.deepEqual(repeated.data, { session_id: session.data.session_id, state: "closed", idempotent: true });
    assert.equal(context.sessionById(session.data.session_id).state, "closed");
    assert.equal(context.storage.readEvents().at(-1).data.forced, true);
  } finally {
    removeRoot(root);
  }
});

test("new events remain ordered when the system clock moves backwards", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Clock workspace", { workspace: "999978", sessionId: "session-1" });
    const first = context.storage.readEvents()[0];
    context.storage.appendEvents([{
      ...first,
      event_id: "manual-event",
      occurred_at: "2000-01-01T00:00:00.000Z",
      event: "session.closed",
      data: { reason: "clock test" },
    }]);
    assert.doesNotThrow(() => context.storage.readEvents());
    assert.ok(Date.parse(context.storage.readEvents().at(-1).occurred_at) > Date.parse(first.occurred_at));
  } finally {
    removeRoot(root);
  }
});

test("stage finish returns downstream stages for prompt review", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Review workspace", { workspace: "999982", sessionId: "session-1" });
    context.finish("999982", "01", "session-1", { knowledgeReview: "none" });
    context.addStage("999982", "Second", { prompt: "Original second plan" });
    context.addStage("999982", "Third", { goal: "Third description", prompt: "Original third plan" });
    context.startSession("999982", "02", { sessionId: "session-2" });
    const result = context.finish("999982", "02", "session-2", { knowledgeReview: "none" });
    assert.deepEqual(result.data.prompt_review, [{ stage: "03", title: "Third", description: "Third description", prompt: "Original third plan", status: "planned" }]);
    assert.equal(result.data.next_stage_started, false);
    assert.equal(context.sessionById("session-2").state, "closed");
    assert.equal(context.listStages("999982").data.sessions.some((session) => session.stage === "03"), false);
  } finally {
    removeRoot(root);
  }
});

test("workspace rename updates the canonical title and index", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Old workspace", { workspace: "999983", sessionId: "session-1" });

    const result = context.renameWorkspace("999983", "English workspace");
    assert.deepEqual(result.data, { workspace: "999983", title: "English workspace" });
    assert.equal(context.storage.readWorkspace("999983").data.title, "English workspace");
    assert.match(fs.readFileSync(path.join(root, ".work-context", "INDEX.md"), "utf8"), /\| 999983 \| English workspace \|/);
  } finally { removeRoot(root); }
});

test("workspace finish marks a workspace completed after all stages", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Complete workspace", { workspace: "999988", sessionId: "session-1" });
    context.finish("999988", "01", "session-1", { knowledgeReview: "none" });
    context.addStage("999988", "Implementation", { goal: "Implement the change" });
    context.startSession("999988", "02", { sessionId: "session-2" });
    context.finish("999988", "02", "session-2", { knowledgeReview: "none" });

    const result = context.finishWorkspace("999988");
    assert.equal(result.data.status, "completed");
    assert.equal(context.storage.readWorkspace("999988").data.status, "completed");
    assert.match(fs.readFileSync(path.join(root, ".work-context", "INDEX.md"), "utf8"), /\| 999988 \| Complete workspace \| completed \|/);
  } finally {
    removeRoot(root);
  }
});

test("reopening a completed workspace requires a reason and preserves durable history", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Workspace recovery", { workspace: "999966", sessionId: "session-1" });
    context.finish("999966", "01", "session-1", { knowledgeReview: "none" });
    context.finishWorkspace("999966");

    assert.throws(() => context.reopenWorkspace("999966", ""), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    const reopened = context.reopenWorkspace("999966", "Resume follow-up work");
    assert.deepEqual(reopened.data, {
      workspace: "999966", status: "in_progress", reopen: reopened.data.reopen,
    });
    assert.equal(reopened.data.reopen.reason, "Resume follow-up work");
    assert.equal(context.storage.readWorkspace("999966").data.status, "in_progress");
    assert.deepEqual(context.storage.readWorkspace("999966").data.reopen_history.map(({ reason }) => reason), ["Resume follow-up work"]);
    assert.match(context.storage.readWorkspace("999966").body, /## Reopen History\n\n- .*Resume follow-up work/);
    assert.throws(() => context.reopenWorkspace("999966", "Already open"), (error) => error.code === ERROR_CODES.INVALID_STATE);
    const cancelled = context.storage.readWorkspace("999966");
    cancelled.data.status = "cancelled";
    context.storage.writeMarkdown(context.storage.workspaceFile("999966"), cancelled.data, cancelled.body);
    assert.throws(() => context.reopenWorkspace("999966", "Do not reopen cancelled work"), (error) => error.code === ERROR_CODES.INVALID_STATE);
  } finally { removeRoot(root); }
});

test("stage finish automatically reviews the knowledge ledger by default", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Automatic review workspace", { workspace: "999987", sessionId: "session-1" });

    const result = context.finish("999987", "01", "session-1");
    assert.equal(result.data.knowledge_review, "auto");
    assert.equal(result.data.knowledge_entries, 0);
    assert.equal(result.data.active_knowledge_entries, 0);
    assert.deepEqual(result.next, {
      action: "workspace_finish",
      workspace: "999987",
      command: "/wc workspace finish 999987",
      reason: "All workspace stages are completed",
    });
    assert.equal(context.storage.readStage("999987", "01").data.status, "completed");
  } finally {
    removeRoot(root);
  }
});

test("stage finish validates knowledge and reports active entries for explicit review modes", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Explicit review workspace", { workspace: "999973", sessionId: "session-1" });
    context.addKnowledge("999973", { title: "Established fact", text: "The adapter is structured." });

    const result = context.finish("999973", "01", "session-1", { knowledgeReview: "added" });

    assert.equal(result.data.knowledge_review, "added");
    assert.equal(result.data.knowledge_entries, 1);
    assert.equal(result.data.active_knowledge_entries, 1);
  } finally {
    removeRoot(root);
  }
});

test("explicit knowledge review modes cannot bypass ledger validation", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Invalid review workspace", { workspace: "999972", sessionId: "session-1" });
    fs.writeFileSync(path.join(root, ".work-context", "999972", "KNOWLEDGE.md"), "invalid ledger\n");

    assert.throws(
      () => context.finish("999972", "01", "session-1", { knowledgeReview: "none" }),
      (error) => error.code === ERROR_CODES.STORAGE_ERROR,
    );
    assert.equal(context.storage.readStage("999972", "01").data.status, "in_progress");
  } finally {
    removeRoot(root);
  }
});

test("only one active session is allowed and terminal stages cannot resume", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Invariant workspace", { workspace: "999996", sessionId: "session-1" });

    assert.throws(
      () => context.startSession("999996", "01", { sessionId: "session-2" }),
      (error) => error instanceof WorkContextError && error.code === ERROR_CODES.ACTIVE_SESSION_EXISTS,
    );

    context.handoff("999996", "01", "session-1");
    context.startSession("999996", "01", { sessionId: "session-2" });
    context.finish("999996", "01", "session-2", { knowledgeReview: "none" });
    assert.equal(context.finish("999996", "01", "session-2").data.status, "completed");

    assert.throws(
      () => context.startSession("999996", "01", { sessionId: "session-3" }),
      (error) => error instanceof WorkContextError && error.code === ERROR_CODES.INVALID_STATE,
    );
  } finally {
    removeRoot(root);
  }
});

test("a new OpenCode session takes over an active stage session", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Takeover workspace", { workspace: "999995", sessionId: "internal-1", opencodeSessionId: "oc-old" });

    const result = context.startSession("999995", "01", { sessionId: "internal-2", opencodeSessionId: "oc-new", takeover: true });

    assert.equal(result.data.session_id, "internal-2");
    assert.equal(context.sessionById("internal-1").state, "handed_off");
    assert.equal(context.sessionById("internal-2").state, "active");
  } finally {
    removeRoot(root);
  }
});

test("an associated OpenCode session cannot be rebound to another stage", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Association workspace", { workspace: "999994", sessionId: "internal-a", opencodeSessionId: "oc-current" });
    context.addStage("999994", "Stage B");
    const eventsBefore = context.storage.readEvents();
    const stageBefore = context.storage.readStage("999994", "02");

    assert.throws(
      () => context.startSession("999994", "02", { sessionId: "internal-b", opencodeSessionId: "oc-current", takeover: true }),
      (error) => {
        assert.equal(error.code, ERROR_CODES.CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED);
        assert.deepEqual(error.details, {
          current_workspace: "999994",
          current_stage: "01",
          current_stage_session_id: "internal-a",
          requested_workspace: "999994",
          requested_stage: "02",
          next_action: "Open a separate OpenCode session for the requested stage. Handoff, close, finish, abandon, and archive do not transfer this session's stage affinity.",
        });
        return true;
      },
    );

    assert.deepEqual(context.storage.readEvents(), eventsBefore);
    assert.deepEqual(context.storage.readStage("999994", "02"), stageBefore);
    assert.equal(context.sessionByOpenCodeId("oc-current").stage, "01");
    assert.equal(context.sessionById("internal-a").state, "active");
    assert.equal(context.sessionById("internal-b"), null);

    context.handoff("999994", "01", "internal-a");
    assert.throws(
      () => context.startSession("999994", "02", { sessionId: "internal-b", opencodeSessionId: "oc-current", takeover: true }),
      (error) => error.code === ERROR_CODES.CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED,
    );
    assert.equal(context.sessionById("internal-b"), null);

    const continued = context.startSession("999994", "01", { sessionId: "internal-a-continued", opencodeSessionId: "oc-current", takeover: true });
    assert.equal(continued.data.stage, "01");
    context.handoff("999994", "01", "internal-a-continued");
    const resumed = context.startSession("999994", "02", { sessionId: "internal-b", opencodeSessionId: "oc-stage-b", takeover: true });
    assert.equal(resumed.data.stage, "02");
    assert.equal(context.sessionById("internal-b").state, "active");

    assert.throws(
      () => context.startSession("999994", "02", { sessionId: "internal-b-duplicate", opencodeSessionId: "oc-stage-b", takeover: true }),
      (error) => error.code === ERROR_CODES.ACTIVE_SESSION_EXISTS,
    );
    assert.equal(context.storage.readEvents().filter((item) => item.event === "session.started" && item.stage === "02").length, 1);
  } finally {
    removeRoot(root);
  }
});

test("terminal lifecycle states do not transfer OpenCode session affinity", () => {
  const lifecycles = ["close", "abandon", "finish", "force-close"];
  for (const [index, lifecycle] of lifecycles.entries()) {
    const root = makeRoot();
    try {
      const workspace = `9999${String(10 + index).padStart(2, "0")}`;
      const context = WorkContext.open(root, { actor: "test" });
      context.createWorkspace(`${lifecycle} affinity`, { workspace, sessionId: "internal-a", opencodeSessionId: "oc-current" });
      context.addStage(workspace, "Stage B");
      if (lifecycle === "close") context.closeSession(workspace, "01", "internal-a");
      if (lifecycle === "abandon") context.abandon(workspace, "01", "internal-a");
      if (lifecycle === "finish") context.finish(workspace, "01", "internal-a", { knowledgeReview: "none" });
      if (lifecycle === "force-close") context.forceCloseSession(workspace, "01", "internal-a", "stale session", "FORCE_CLOSE");

      const eventsBefore = context.storage.readEvents();
      assert.throws(
        () => context.startSession(workspace, "02", { sessionId: "internal-b", opencodeSessionId: "oc-current", takeover: true }),
        (error) => error.code === ERROR_CODES.CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED,
        lifecycle,
      );
      assert.deepEqual(context.storage.readEvents(), eventsBefore, lifecycle);
      assert.equal(context.storage.readStage(workspace, "02").data.status, "planned", lifecycle);
    } finally { removeRoot(root); }
  }
});

test("legacy direct native session IDs retain immutable stage affinity", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Legacy affinity", { workspace: "999914", sessionId: "oc-legacy" });
    const legacyEvents = context.storage.readEvents();
    delete legacyEvents[0].data.opencode_session_id;
    fs.writeFileSync(context.storage.sessionFile(), `${legacyEvents.map(JSON.stringify).join("\n")}\n`);
    context.handoff("999914", "01", "oc-legacy");
    context.addStage("999914", "Stage B");
    const eventsBefore = context.storage.readEvents();

    assert.throws(
      () => context.startSession("999914", "02", { sessionId: "internal-b", opencodeSessionId: "oc-legacy" }),
      (error) => error.code === ERROR_CODES.CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED
        && error.details.current_workspace === "999914"
        && error.details.current_stage === "01",
    );
    assert.deepEqual(context.storage.readEvents(), eventsBefore);
    assert.equal(context.storage.readStage("999914", "02").data.status, "planned");
  } finally { removeRoot(root); }
});

test("an active legacy direct session cannot be replaced by a repeated resume", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Legacy active", { workspace: "999917", sessionId: "oc-legacy" });
    const legacyEvents = context.storage.readEvents();
    delete legacyEvents[0].data.opencode_session_id;
    fs.writeFileSync(context.storage.sessionFile(), `${legacyEvents.map(JSON.stringify).join("\n")}\n`);
    const eventsBefore = context.storage.readEvents();
    assert.throws(
      () => context.startSession("999917", "01", { sessionId: "internal-new", opencodeSessionId: "oc-legacy", takeover: true }),
      (error) => error.code === ERROR_CODES.ACTIVE_SESSION_EXISTS,
    );
    assert.deepEqual(context.storage.readEvents(), eventsBefore);
    assert.equal(context.sessionById("oc-legacy").state, "active");
  } finally { removeRoot(root); }
});

test("an associated OpenCode session cannot be rebound across workspaces", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Workspace A", { workspace: "999982", sessionId: "internal-a", opencodeSessionId: "oc-current" });
    context.createWorkspace("Workspace B", { workspace: "999983", sessionId: "workspace-b-planning" });
    context.handoff("999983", "01", "workspace-b-planning");
    context.addStage("999983", "Stage B");
    const eventsBefore = context.storage.readEvents();

    assert.throws(
      () => context.startSession("999983", "02", { sessionId: "internal-b", opencodeSessionId: "oc-current", takeover: true }),
      (error) => error.code === ERROR_CODES.CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED
        && error.details.current_workspace === "999982"
        && error.details.requested_workspace === "999983",
    );
    assert.deepEqual(context.storage.readEvents(), eventsBefore);
    assert.equal(context.storage.readStage("999983", "02").data.status, "planned");
    assert.equal(context.sessionByOpenCodeId("oc-current").workspace, "999982");
  } finally { removeRoot(root); }
});

test("abandoning a stage session preserves the stage as resumable", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Abandon workspace", { workspace: "999984", sessionId: "session-1" });

    const result = context.abandon("999984", "01", "session-1");
    assert.deepEqual(result.data, { session_id: "session-1", state: "abandoned" });
    assert.equal(context.sessionById("session-1").state, "abandoned");
    assert.equal(context.startSession("999984", "01", { sessionId: "session-2" }).data.ordinal, "01/02");
  } finally { removeRoot(root); }
});

test("help exposes the command catalog and exact scoped contracts", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root);
    const syntax = context.help().data.syntax;
    assert.match(syntax, /stage handoff/);
    assert.match(syntax, /stage abandon/);
    assert.match(syntax, /stage reopen/);
    assert.match(syntax, /stage restore/);
    assert.match(syntax, /workspace rename/);
    assert.match(syntax, /workspace mode/);
    assert.match(syntax, /candidate capture/);
    assert.match(syntax, /workspace reopen/);
    assert.match(syntax, /stage update/);
    assert.doesNotMatch(syntax, /session close|handoff\|knowledge/);

    const restore = context.help("stage restore").data;
    assert.equal(restore.matched, true);
    assert.equal(restore.selector, "stage restore");
    assert.equal(restore.tool, "work_context_restore_stage");
    assert.match(restore.syntax, /reason/);
    assert.match(restore.note, /saved pre-archive status/);

    const unknown = context.help("stage restore 000001 02").data;
    assert.equal(unknown.matched, false);
    assert.match(unknown.note, /Do not perform a mutating operation/);

    for (const [selector, token, contract] of [
      ["candidate confirm-coverage", "INTEGRATION_COVERAGE_CONFIRMED", /CANDIDATE_COVERAGE_STALE/],
      ["commit all confirm", "COMMIT_ALL_CONFIRMED", /COMMIT_ALL_STALE_PLAN/],
      ["delivery mark", "DELIVERY_CONFIRMED", /never deploy/],
      ["stage force-close", "FORCE_CLOSE", /stale active association/],
      ["stage finish", "stage finish", /explicit user lifecycle request/],
      ["resume", "resume", /without exposing raw IDs/],
    ]) {
      const scoped = context.help(selector).data;
      assert.match(scoped.syntax, new RegExp(token));
      assert.match(scoped.note, contract);
    }
    assert.match(context.help("profiles reset").data.note, /exact RESET_PROFILES confirmation token/);
  } finally { removeRoot(root); }
});

test("every scoped help route resolves to a registered structured tool", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root);
    const tools = createToolDefinitions();
    assert.equal(new Set(WORK_CONTEXT_COMMAND_ROUTES.map((route) => route.selector)).size, WORK_CONTEXT_COMMAND_ROUTES.length);
    for (const route of WORK_CONTEXT_COMMAND_ROUTES) {
      const help = context.help(route.selector).data;
      assert.equal(help.matched, true, route.selector);
      assert.equal(help.tool, route.tool, route.selector);
      assert.ok(tools[route.tool], `${route.selector} maps to missing ${route.tool}`);
      assert.ok(help.guidance.length > 3, `${route.selector} must include scoped guidance`);
    }
  } finally { removeRoot(root); }
});

test("archiving preserves the stage ID, hides it from the TUI snapshot and ignores it when finishing a workspace", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Archive workspace", { workspace: "999979", sessionId: "session-1" });
    context.handoff("999979", "01", "session-1");
    context.addStage("999979", "Keep this stage");
    context.addStage("999979", "Archive this stage");

    const result = context.archiveStage("999979", "03");
    assert.deepEqual(result.data, { workspace: "999979", stage: "03", status: "archived" });
    assert.equal(context.storage.readStage("999979", "03").data.status, "archived");
    assert.deepEqual(context.listStages("999979").data.stages.map((stage) => stage.stage), ["01", "02", "03"]);
    assert.throws(() => context.startSession("999979", "03", { sessionId: "session-3" }), (error) => error.code === ERROR_CODES.INVALID_STATE);
  } finally { removeRoot(root); }
});

test("restoring an archived stage preserves its saved status, body, result, and recovery history", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Stage recovery", { workspace: "999965", sessionId: "session-1" });
    context.finish("999965", "01", "session-1", { result: "Completed result", knowledgeReview: "none" });
    context.archiveStage("999965", "01");

    assert.throws(() => context.restoreStage("999965", "01", ""), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    const restored = context.restoreStage("999965", "1", "Restore the completed record");
    assert.equal(restored.data.workspace, "999965");
    assert.equal(restored.data.stage, "01");
    assert.equal(restored.data.status, "completed");
    assert.equal(restored.data.restore.restored_status, "completed");
    assert.equal(restored.data.session_started, false);
    assert.equal(restored.data.resume_required, false);
    const record = context.storage.readStage("999965", "01");
    assert.equal(record.data.status, "completed");
    assert.match(record.body, /## Result\n\nCompleted result/);
    assert.match(record.body, /## Archive History\n\n- .*archived from completed\n- .*restored to completed; Restore the completed record/);
    assert.deepEqual(record.data.archive_history.map(({ action }) => action), ["archived", "restored"]);
    assert.throws(() => context.restoreStage("999965", "01", "Not archived"), (error) => error.code === ERROR_CODES.INVALID_STATE);
  } finally { removeRoot(root); }
});

test("restoring actionable and legacy archived stages remains subject to session constraints", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Actionable stage recovery", { workspace: "999964", sessionId: "session-1" });
    context.handoff("999964", "01", "session-1");
    context.addStage("999964", "Planned stage", { prompt: "Implement recovery." });
    context.archiveStage("999964", "02");
    const restored = context.restoreStage("999964", "02", "Restore planned work");
    assert.equal(restored.data.status, "planned");
    assert.equal(restored.data.resume_required, true);
    context.startSession("999964", "02", { sessionId: "session-2" });
    context.handoff("999964", "02", "session-2");

    context.archiveStage("999964", "02");
    context.writeEvents([event("session.started", "999964", "02", 2, "session-active", "test", { summary: "Unexpected active session", opencode_session_id: null, branch: null })]);
    assert.throws(() => context.restoreStage("999964", "02", "Active session blocks restore"), (error) => error.code === ERROR_CODES.ACTIVE_SESSION_EXISTS);
    context.handoff("999964", "02", "session-active");
    const legacy = context.storage.readStage("999964", "02");
    delete legacy.data.archive_history;
    context.storage.writeMarkdown(context.storage.stageFile("999964", "02"), legacy.data, legacy.body);
    assert.equal(context.restoreStage("999964", "02", "Restore legacy archive").data.status, "in_progress");
    assert.throws(() => context.restoreStage("999964", "02", "Not archived"), (error) => error.code === ERROR_CODES.INVALID_STATE);
  } finally { removeRoot(root); }
});

test("an active stage cannot be archived", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Active archive workspace", { workspace: "999978", sessionId: "session-1" });
    assert.throws(() => context.archiveStage("999978", "01"), (error) => error.code === ERROR_CODES.ACTIVE_SESSION_EXISTS);
  } finally { removeRoot(root); }
});

test("renaming a stage preserves its ID and goal", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Rename workspace", { workspace: "999976", sessionId: "session-1" });
    const result = context.renameStage("999976", "01", "Renamed stage");
    assert.deepEqual(result.data, { workspace: "999976", stage: "01", title: "Renamed stage" });
    const stage = context.storage.readStage("999976", "01").data;
    assert.equal(stage.stage, "01");
    assert.equal(stage.title, "Renamed stage");
    assert.equal(stage.goal, "Clarify the work goal and constraints");
  } finally { removeRoot(root); }
});

test("stage description can be updated without changing its ID or title", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Stage update workspace", { workspace: "999975", sessionId: "session-1" });

    const result = context.updateStage("999975", "01", "Clarify the project goal and constraints");
    assert.deepEqual(result.data, { workspace: "999975", stage: "01", description: "Clarify the project goal and constraints" });
    const stage = context.listStages("999975").data.stages[0];
    assert.equal(stage.stage, "01");
    assert.equal(stage.title, "Planning");
    assert.equal(stage.goal, "Clarify the project goal and constraints");
    assert.equal(stage.description, "Clarify the project goal and constraints");
  } finally { removeRoot(root); }
});

test("stage updates preserve the result section", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Result workspace", { workspace: "999974", sessionId: "session-1" });
    context.finish("999974", "01", "session-1", { result: "The stage result", knowledgeReview: "none" });

    context.renameStage("999974", "01", "Renamed planning");
    context.updateStage("999974", "01", "Clarify the project goal");
    assert.match(context.storage.readStage("999974", "01").body, /## Result\n\nThe stage result/);
  } finally { removeRoot(root); }
});

test("an existing stage result can be updated without changing stage metadata", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Result update workspace", { workspace: "999971", sessionId: "session-1" });
    assert.throws(
      () => context.updateStageResult("999971", "01", "Too early"),
      (error) => error.code === ERROR_CODES.INVALID_STATE,
    );
    context.finish("999971", "01", "session-1", { result: "Original result", knowledgeReview: "none" });
    const before = context.storage.readStage("999971", "01").data;

    const updated = context.updateStageResult("999971", "01", "Translated result");
    assert.deepEqual(updated.data, { workspace: "999971", stage: "01", result: "Translated result" });
    assert.deepEqual(updated.changed, ["999971", "01"]);
    const after = context.storage.readStage("999971", "01");
    assert.equal(after.data.title, before.title);
    assert.equal(after.data.goal, before.goal);
    assert.equal(after.data.prompt, before.prompt);
    assert.equal(after.data.status, "completed");
    assert.match(after.body, /## Result\n\nTranslated result\n$/);
    assert.deepEqual(context.updateStageResult("999971", "01", "Translated result").changed, []);
  } finally { removeRoot(root); }
});

test("reopening a completed stage preserves its result and requires explicit resume", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Reopen workspace", { workspace: "999970", sessionId: "session-1" });
    context.finish("999970", "01", "session-1", { result: "Completed result", knowledgeReview: "none" });
    context.addStage("999970", "Downstream stage");

    const reopened = context.reopenStage("999970", "01", "Missing regression coverage");

    assert.equal(reopened.data.status, "in_progress");
    assert.equal(reopened.data.session_started, false);
    assert.equal(reopened.data.resume_required, true);
    assert.equal(reopened.data.reopen.reason, "Missing regression coverage");
    assert.equal(context.storage.readWorkspace("999970").data.status, "in_progress");
    assert.equal(context.storage.readStage("999970", "01").data.status, "in_progress");
    assert.deepEqual(context.storage.readStage("999970", "01").data.reopen_history.map(({ reason }) => reason), ["Missing regression coverage"]);
    assert.match(context.storage.readStage("999970", "01").body, /## Reopen History\n\n- .*Missing regression coverage\n  Previous result: Completed result/);
    assert.equal(context.storage.readStage("999970", "02").data.status, "planned");
    assert.equal(context.sessionByOpenCodeId(null, "999970", "01"), null);
    context.startSession("999970", "01", { sessionId: "session-2" });
    context.finish("999970", "01", "session-2", { result: "Revised result", knowledgeReview: "none" });
    assert.match(context.storage.readStage("999970", "01").body, /Previous result: Completed result/);
    assert.match(context.storage.readStage("999970", "01").body, /## Result\n\nRevised result/);
    assert.throws(() => context.reopenStage("999970", "02", "Not completed"), (error) => error.code === ERROR_CODES.INVALID_STATE);
  } finally { removeRoot(root); }
});

test("session ordinal is scoped to the stage", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Ordinal workspace", { workspace: "999980", sessionId: "session-1" });
    context.handoff("999980", "01", "session-1");
    context.addStage("999980", "Second stage");
    const result = context.startSession("999980", "02", { sessionId: "session-2" });
    assert.equal(result.data.ordinal, "02/01");
  } finally { removeRoot(root); }
});

test("knowledge is a canonical workspace ledger with structured operations", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Knowledge workspace", { workspace: "999995", sessionId: "session-1" });
    const added = context.addKnowledge("999995", { title: "A decision", kind: "decision", text: "Keep the ledger in Markdown.", sources: ["ADR-0021"] });
    assert.equal(added.data.id, "KC-0001");
    assert.equal(context.listKnowledge("999995").data[0].status, "active");
    context.updateKnowledge("999995", "KC-0001", { text: "Keep the canonical ledger in Markdown." });
    context.addKnowledge("999995", { title: "Replacement decision", kind: "decision", text: "Keep the canonical ledger in Markdown.", sources: ["ADR-0021"] });
    context.supersedeKnowledge("999995", "KC-0001", "KC-0002");
    assert.equal(context.listKnowledge("999995").data[0].status, "superseded");
    assert.match(fs.readFileSync(path.join(root, ".work-context", "999995", "KNOWLEDGE.md"), "utf8"), /KC-0001/);
  } finally {
    removeRoot(root);
  }
});

test("session IDs are unique across workspaces", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("First", { workspace: "999994", sessionId: "session-1" });
    assert.throws(() => context.createWorkspace("Second", { workspace: "999993", sessionId: "session-1" }), (error) => error.code === ERROR_CODES.CONFLICT);
    assert.equal(context.listWorkspaces().data.length, 1);
  } finally {
    removeRoot(root);
  }
});

test("knowledge rejects nonexistent workspaces and non-canonical ledgers", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    assert.throws(() => context.addKnowledge("999992", { title: "Invalid", text: "No workspace" }), (error) => error.code === ERROR_CODES.NOT_FOUND);
    context.createWorkspace("Ledger", { workspace: "999991", sessionId: "session-1" });
    fs.writeFileSync(path.join(root, ".work-context", "999991", "KNOWLEDGE.md"), "# Durable Knowledge\n\n## KC-0001: Broken\n\n- Kind: fact\n- Status: active\n- Created: yesterday\n- Updated: yesterday\n- Sources: not-json\n\nBody\n");
    assert.throws(() => context.listKnowledge("999991"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
  } finally {
    removeRoot(root);
  }
});

test("read-only adapter discovery does not create storage", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.openExisting(root, { actor: "test" });
    assert.deepEqual(context.listWorkspaces().data, []);
    assert.equal(fs.existsSync(path.join(root, ".work-context")), false);
  } finally {
    removeRoot(root);
  }
});

test("title renderer applies tracker prefix and inactive suffix", () => {
  assert.equal(
    renderTitle({
      workspace: "000005",
      stageTitle: "Stage title",
      stage: "02",
      ordinal: 3,
      state: "closed",
      trackerLinks: [{ project: "group/project", iid: 42 }],
    }),
    "Stage title\nGL#42 | 000005 02/03 (closed)",
  );
});

test("title renderer lists unique stage tracker links below the session identifier", () => {
  assert.equal(
    renderTitle({
      workspace: "000005",
      stageTitle: "Stage title",
      stage: "02",
      ordinal: 3,
      stageTrackerLinks: [
        { url: "https://gitlab.example/group/project/-/issues/42", provider: "gitlab", iid: 42 },
        { url: "https://github.com/acme/project/issues/7", provider: "github", iid: 7 },
        { url: "https://gitlab.example/group/project/-/issues/42", provider: "gitlab", iid: 42 },
      ],
    }),
    "Stage title\n000005 02/03\nTasks: GL#42, GH#7",
  );
});

test("tracker links support GitLab issues and work items, GitHub and Jira issue URLs", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Tracker workspace", { workspace: "999975", sessionId: "session-1" });
    context.linkIssue("999975", "https://gitlab.example/group/project/-/issues/41");
    context.linkIssue("999975", "https://github.com/acme/project/issues/42");
    context.linkIssue("999975", "https://jira.example.com/browse/PROJ-123", "01");
    context.linkIssue("999975", "https://gitlab.example/group/project/-/work_items/43", "01");

    assert.deepEqual(context.storage.readWorkspace("999975").data.tracker_links[0], {
      url: "https://gitlab.example/group/project/-/issues/41",
      provider: "gitlab",
      project: "group/project",
      iid: 41,
    });
    assert.deepEqual(context.storage.readWorkspace("999975").data.tracker_links[1], {
      url: "https://github.com/acme/project/issues/42",
      provider: "github",
      project: "acme/project",
      iid: 42,
    });
    assert.deepEqual(context.storage.readStage("999975", "01").data.tracker_links[0], {
      url: "https://jira.example.com/browse/PROJ-123",
      provider: "jira",
      project: "PROJ",
      key: "PROJ-123",
    });
    assert.deepEqual(context.storage.readStage("999975", "01").data.tracker_links[1], {
      url: "https://gitlab.example/group/project/-/work_items/43",
      provider: "gitlab",
      project: "group/project",
      iid: 43,
    });
    const reloaded = WorkContext.open(root, { actor: "test" });
    assert.deepEqual(reloaded.storage.readStage("999975", "01").data.tracker_links[1], {
      url: "https://gitlab.example/group/project/-/work_items/43",
      provider: "gitlab",
      project: "group/project",
      iid: 43,
    });
    assert.throws(() => context.linkIssue("999975", "https://jira.example.com/browse/PROJ-abc"), (error) => error.code === ERROR_CODES.INVALID_ISSUE_URL);
    assert.throws(() => context.linkIssue("999975", "https://gitlab.example/group/project/-/work_items/not-a-number"), (error) => error.code === ERROR_CODES.INVALID_ISSUE_URL);
    assert.throws(() => context.linkIssue("999975", "https://gitlab.example/group/project/-/work_items/43/details"), (error) => error.code === ERROR_CODES.INVALID_ISSUE_URL);
  } finally { removeRoot(root); }
});

test("tracker links can be unlinked from workspaces and stages", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Tracker workspace", { workspace: "999974", sessionId: "session-1" });
    context.linkIssue("999974", "https://gitlab.example/group/project/-/issues/41");
    context.linkIssue("999974", "https://github.com/acme/project/issues/42");
    context.linkIssue("999974", "https://jira.example.com/browse/PROJ-123", "01");

    const workspaceResult = context.unlinkIssue("999974", "https://gitlab.example/group/project/-/issues/41");
    const stageResult = context.unlinkIssue("999974", "https://jira.example.com/browse/PROJ-123", "01");
    const repeatedResult = context.unlinkIssue("999974", "https://gitlab.example/group/project/-/issues/41");

    assert.deepEqual(workspaceResult.changed, [context.storage.workspaceFile("999974")]);
    assert.deepEqual(stageResult.changed, [context.storage.stageFile("999974", "01")]);
    assert.deepEqual(repeatedResult.changed, []);
    assert.deepEqual(context.storage.readWorkspace("999974").data.tracker_links, [{
      url: "https://github.com/acme/project/issues/42",
      provider: "github",
      project: "acme/project",
      iid: 42,
    }]);
    assert.deepEqual(context.storage.readStage("999974", "01").data.tracker_links, []);
    assert.throws(() => context.unlinkIssue("999974", "https://gitlab.example/group/project/-/issues/not-a-number"), (error) => error.code === ERROR_CODES.INVALID_ISSUE_URL);
  } finally { removeRoot(root); }
});
