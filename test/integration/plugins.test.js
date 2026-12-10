import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { readStagesSnapshot, renderStagesPanel } from "../../src/index.js";
import serverPlugin from "../../plugin/work-context.js";
import tools from "../../src/tool-definitions.js";
import { event } from "../../src/sessions.js";
import { createFixture, createSessionHost } from "../helpers/integration.js";

const rewriteStartedSessionAsLegacy = (context, sessionId) => {
  const events = context.storage.readEvents();
  const started = events.find((item) => item.event === "session.started" && item.session_id === sessionId);
  delete started.data.opencode_session_id;
  fs.writeFileSync(context.storage.sessionFile(), `${events.map(JSON.stringify).join("\n")}\n`);
};

const waitFor = async (predicate, message = "condition was not satisfied") => {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
};

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

const within = (promise, timeout = 250) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error("operation did not complete in time")), timeout)),
]);

test("new OpenCode session resumes a stage and updates its session title", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Integration workspace", { workspace: "999900", sessionId: "oc-create" });
    context.finish("999900", "01", "oc-create", { knowledgeReview: "none" });
    context.addStage("999900", "Integration stage", { goal: "Exercise both plugin boundaries" });

    const host = createSessionHost(root, "oc-resume");
    const hooks = await serverPlugin(host);
    const result = context.startSession("999900", "02", { sessionId: "oc-resume" });
    assert.equal(result.data.ordinal, "02/01");

    await hooks["tool.execute.after"]({ tool: "work_context_start_session", sessionID: "oc-resume" });
    await waitFor(() => host.title === "Integration stage\n999900 02/01", "session title was not refreshed");
    assert.equal(host.title, "Integration stage\n999900 02/01");

    const snapshot = readStagesSnapshot({ projectRoot: root, sessionId: "oc-resume" });
    assert.equal(snapshot.data.workspace.id, "999900");
    assert.equal(snapshot.data.currentStage, "02");
    assert.match(renderStagesPanel(snapshot), /\[•\] 02\. Integration stage/);
  } finally {
    fixture.cleanup();
  }
});

test("title refresh never delays work-context tool completion", async () => {
  const fixture = createFixture();
  let releaseGet;
  try {
    fixture.context.createWorkspace("Non-blocking title", { workspace: "999920", sessionId: "internal", opencodeSessionId: "oc-title-blocked" });
    const getStarted = deferred();
    const getReleased = deferred();
    releaseGet = getReleased.resolve;
    const updates = [];
    const hooks = await serverPlugin({
      directory: fixture.root,
      worktree: fixture.root,
      client: { session: {
        get: async () => { getStarted.resolve(); await getReleased.promise; return { data: { id: "oc-title-blocked", title: "" } }; },
        update: async ({ body }) => { updates.push(body.title); },
      } },
    });

    let completed = false;
    await within(hooks["tool.execute.after"]({ tool: "work_context_start_session", sessionID: "oc-title-blocked" }).then(() => { completed = true; }));
    assert.equal(completed, true);
    await getStarted.promise;
    assert.deepEqual(updates, []);

    releaseGet();
    await waitFor(() => updates.length === 1, "deferred session title was not refreshed");
    assert.equal(updates[0], "Planning\n999920 01/01");
  } finally {
    releaseGet?.();
    fixture.cleanup();
  }
});

test("title-neutral work-context tools do not call the session API", async () => {
  const fixture = createFixture();
  try {
    let calls = 0;
    const hooks = await serverPlugin({
      directory: fixture.root,
      worktree: fixture.root,
      client: { session: {
        get: async () => { calls += 1; return { data: { title: "" } }; },
        update: async () => { calls += 1; },
      } },
    });

    for (const tool of [
      "work_context_list_workspaces",
      "work_context_read_dependency_context",
      "work_context_update_stage_execution",
      "work_context_acknowledge_commit",
      "work_context_complete_current",
    ]) {
      await hooks["tool.execute.after"]({ tool, sessionID: "oc-neutral" });
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 0);
  } finally {
    fixture.cleanup();
  }
});

test("title refresh coalesces follow-up state and stops updating after disposal", async () => {
  const fixture = createFixture();
  let releaseFirst;
  try {
    const { context, root } = fixture;
    context.createWorkspace("Coalesced title", { workspace: "999921", sessionId: "internal", opencodeSessionId: "oc-title-coalesced" });
    const firstGet = deferred();
    const firstReleased = deferred();
    releaseFirst = firstReleased.resolve;
    let gets = 0;
    const updates = [];
    const hooks = await serverPlugin({
      directory: root,
      worktree: root,
      client: { session: {
        get: async () => {
          gets += 1;
          if (gets === 1) { firstGet.resolve(); await firstReleased.promise; }
          return { data: { id: "oc-title-coalesced", title: updates.at(-1) || "" } };
        },
        update: async ({ body }) => { updates.push(body.title); },
      } },
    });

    await hooks["tool.execute.after"]({ tool: "work_context_rename_stage", sessionID: "oc-title-coalesced" });
    await firstGet.promise;
    context.renameStage("999921", "01", "Latest title");
    await hooks["tool.execute.after"]({ tool: "work_context_rename_stage", sessionID: "oc-title-coalesced" });
    releaseFirst();
    await waitFor(() => updates.at(-1) === "Latest title\n999921 01/01", "coalesced refresh did not publish latest title");
    assert.equal(gets, 2);

    const blockedGet = deferred();
    const blockedRelease = deferred();
    const disposedUpdates = [];
    const disposable = await serverPlugin({
      directory: root,
      worktree: root,
      client: { session: {
        get: async () => { blockedGet.resolve(); await blockedRelease.promise; return { data: { id: "oc-title-coalesced", title: "" } }; },
        update: async ({ body }) => { disposedUpdates.push(body.title); },
      } },
    });
    await disposable["tool.execute.after"]({ tool: "work_context_rename_stage", sessionID: "oc-title-coalesced" });
    await blockedGet.promise;
    await disposable.dispose();
    blockedRelease.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(disposedUpdates, []);
  } finally {
    releaseFirst?.();
    fixture.cleanup();
  }
});

test("delivery doctor does not update session title metadata", async () => {
  const fixture = createFixture();
  try {
    const host = createSessionHost(fixture.root, "doctor-session");
    const hooks = await serverPlugin(host);
    await hooks["tool.execute.after"]({ tool: "work_context_doctor_delivery", sessionID: "doctor-session" });
    assert.deepEqual(host.updates, []);
    assert.equal(typeof hooks.tool.work_context_doctor_delivery.execute, "function");
  } finally { fixture.cleanup(); }
});

test("server plugin registers both commit-all phases", async () => {
  const fixture = createFixture();
  try {
    const hooks = await serverPlugin(createSessionHost(fixture.root, "commit-all-session"));
    assert.equal(typeof hooks.tool.work_context_inspect_commit_all.execute, "function");
    assert.equal(typeof hooks.tool.work_context_commit_all.execute, "function");
  } finally { fixture.cleanup(); }
});

test("resume tool exposes the stage prompt to the OpenCode agent", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Prompt integration workspace", { workspace: "999902", sessionId: "oc-create" });
    context.handoff("999902", "01", "oc-create");
    context.addKnowledge("999902", { title: "Shared constraint", kind: "contract", text: "Preserve the structured tool contract.", sources: ["stage:01"] });
    context.addStage("999902", "Prompted stage", { prompt: "Start by inspecting the existing tests, then implement the change." });

    const executeContext = {
      directory: fixture.root,
      worktree: fixture.root,
      sessionID: "oc-resume",
      metadata: async () => {},
    };
    const result = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999902", stage: "02" }, executeContext)).output);
    assert.equal(result.ok, true);
    assert.equal(result.data.prompt, "Start by inspecting the existing tests, then implement the change.");
    assert.equal(result.data.resume.first, true);
    assert.equal(result.data.resume.next_action, "start_work");
    assert.equal(result.data.resume.presentation.workspace_title, "Prompt integration workspace");
    assert.equal(result.data.resume.presentation.stage_title, "Prompted stage");
    assert.equal(result.data.resume.presentation.scope, "Start by inspecting the existing tests, then implement the change.");
    assert.match(result.data.resume.instruction, /Start by inspecting the existing tests, then implement the change/);
    assert.match(result.data.resume.instruction, /Do not ask for generic confirmation/);
    assert.match(result.data.resume.instruction, /without reporting workspace IDs, stage IDs, session UUIDs/);
    assert.match(result.data.resume.instruction, /Do not invoke stage finish unless the user explicitly requests/);
    assert.equal(result.data.resume.context.workspace_knowledge[0].text, "Preserve the structured tool contract.");
  } finally {
    fixture.cleanup();
  }
});

test("start A, add B, then start B in the same OpenCode session fails atomically", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Association integration", { workspace: "999898", sessionId: "internal-a", opencodeSessionId: "oc-current" });
    const executeContext = { directory: root, worktree: root, sessionID: "oc-current", metadata: async () => {} };

    const added = JSON.parse((await tools.work_context_add_stage.execute({
      workspace: "999898",
      title: "Stage B",
      prompt: "Resume this stage only in a separate OpenCode session.",
    }, executeContext)).output);
    assert.deepEqual(added.data, { workspace: "999898", stage: "02", status: "planned", session_started: false, resume_required: true });
    const eventsBefore = context.storage.readEvents();

    const rejected = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999898", stage: "02" }, executeContext)).output);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED");
    assert.deepEqual(rejected.error.details, {
      current_workspace: "999898",
      current_stage: "01",
      current_stage_session_id: "internal-a",
      requested_workspace: "999898",
      requested_stage: "02",
      next_action: "Open a separate OpenCode session for the requested stage. Handoff, close, finish, abandon, and archive do not transfer this session's stage affinity.",
    });
    assert.deepEqual(context.storage.readEvents(), eventsBefore);
    assert.equal(context.storage.readStage("999898", "02").data.status, "planned");
    assert.equal(context.sessionById("internal-a").state, "active");
    assert.equal(readStagesSnapshot({ projectRoot: root, sessionId: "oc-current" }).data.currentStage, "01");

    const handedOff = JSON.parse((await tools.work_context_handoff_stage.execute({}, executeContext)).output);
    assert.equal(handedOff.ok, true);
    const stillRejected = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999898", stage: "02" }, executeContext)).output);
    assert.equal(stillRejected.ok, false);
    assert.equal(stillRejected.error.code, "CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED");
    assert.equal(readStagesSnapshot({ projectRoot: root, sessionId: "oc-current" }).data.currentStage, "01");

    const separateContext = { ...executeContext, sessionID: "oc-stage-b" };
    const resumed = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999898", stage: "02" }, separateContext)).output);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.data.stage, "02");
    assert.equal(readStagesSnapshot({ projectRoot: root, sessionId: "oc-stage-b" }).data.currentStage, "02");
  } finally { fixture.cleanup(); }
});

test("contextual mutations fail closed during split-brain recovery", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Recovery workspace", { workspace: "999897", sessionId: "internal-a", opencodeSessionId: "oc-conflicted" });
    context.addStage("999897", "Incorrect association");
    context.writeEvents([event("session.started", "999897", "02", 1, "internal-b", "test", { summary: "incorrect association", opencode_session_id: "oc-conflicted" })]);
    const executeContext = { directory: root, worktree: root, sessionID: "oc-conflicted", metadata: async () => {} };

    const ambiguous = JSON.parse((await tools.work_context_handoff_stage.execute({}, executeContext)).output);
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.error.code, "SESSION_ASSOCIATION_SPLIT_BRAIN");
    assert.equal(context.sessionById("internal-a").state, "active");
    assert.equal(context.sessionById("internal-b").state, "active");

    const partial = JSON.parse((await tools.work_context_handoff_stage.execute({ workspace: "999897" }, executeContext)).output);
    assert.equal(partial.ok, false);
    assert.equal(partial.error.code, "SESSION_ASSOCIATION_SPLIT_BRAIN");
    assert.equal(context.sessionById("internal-b").state, "active");

    const recovered = JSON.parse((await tools.work_context_handoff_stage.execute({ workspace: "999897", stage: "02" }, executeContext)).output);
    assert.equal(recovered.ok, true);
    assert.equal(context.sessionById("internal-a").state, "active");
    assert.equal(context.sessionById("internal-b").state, "handed_off");

    const renamed = JSON.parse((await tools.work_context_rename_stage.execute({ title: "Canonical stage" }, executeContext)).output);
    assert.equal(renamed.ok, true);
    assert.equal(renamed.data.stage, "01");
    assert.equal(context.storage.readStage("999897", "01").data.title, "Canonical stage");
    assert.equal(context.storage.readStage("999897", "02").data.title, "Incorrect association");
  } finally { fixture.cleanup(); }
});

test("capability profile tools create, update, clear, and advise without switching sessions", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Capability integration", { workspace: "999899", sessionId: "planning" });
    context.handoff("999899", "01", "planning");
    const executeContext = { directory: root, worktree: root, sessionID: "oc-profile-stage", metadata: async () => {} };

    const added = JSON.parse((await tools.work_context_add_stage.execute({
      workspace: "999899",
      title: "Profiled stage",
      prompt: "Implement it.",
      executionProfile: "implementation",
      executionDepth: "standard",
      classification: "inferred",
      reviewProfile: "review",
    }, executeContext)).output);
    assert.deepEqual(added.data.capability_profiles, { mode: "advisory", execution_profile: "implementation", execution_depth: "standard", execution_classification: "inferred", review_profile: "review" });

    const configured = JSON.parse((await tools.work_context_configure_capability_profiles.execute({ mappings: { light: "Luna", standard: "Terra", deep: "Sol" } }, executeContext)).output);
    assert.equal(configured.data.mappings.standard, "Terra");
    const refreshed = JSON.parse((await tools.work_context_refresh_stage_profiles.execute({ workspace: "999899", recommendations: [{ stage: "02", executionProfile: "architecture", executionDepth: "deep" }] }, executeContext)).output);
    assert.equal(refreshed.data.updated[0].after.depth, "deep");
    const updated = JSON.parse((await tools.work_context_set_stage_profiles.execute({ workspace: "999899", stage: "02", executionDepth: "standard", reviewProfile: null }, executeContext)).output);
    assert.deepEqual(updated.data.capability_profiles, { mode: "advisory", execution_profile: "architecture", execution_depth: "standard", execution_classification: "explicit" });
    const resumed = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999899", stage: "02" }, executeContext)).output);
    assert.equal(resumed.data.resume.context.capability_profiles.execution.target, "Terra");
    assert.equal(context.storage.readEvents().filter((event) => event.event === "session.started").length, 2);
  } finally {
    fixture.cleanup();
  }
});

test("resume tool exposes startup policy without changing standard-mode instructions", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Startup integration", { workspace: "999909", sessionId: "startup-create", mode: "startup" });
    context.handoff("999909", "01", "startup-create");
    context.createWorkspace("Standard integration", { workspace: "999910", sessionId: "standard-create" });
    context.handoff("999910", "01", "standard-create");
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-policy", metadata: async () => {} };

    const startup = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999909", stage: "01" }, executeContext)).output);
    assert.equal(startup.data.resume.context.workflow_policy.mode, "startup");
    assert.match(startup.data.resume.instruction, /stages do not own files or commits/);
    assert.match(startup.data.resume.instruction, /shared foundation candidate/);
    assert.match(startup.data.resume.instruction, /complete files containing unrelated stage work are not reasons to stop/);
    context.handoff("999909", "01", startup.data.session_id);

    const standardContext = { ...executeContext, sessionID: "oc-standard-policy" };
    const standard = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999910", stage: "01" }, standardContext)).output);
    assert.equal(standard.data.resume.context.workflow_policy, undefined);
    assert.doesNotMatch(standard.data.resume.instruction, /Startup workflow policy/);
  } finally {
    fixture.cleanup();
  }
});

test("startup create tool associates the planning session and returns its policy", async () => {
  const fixture = createFixture();
  try {
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-startup-create", metadata: async () => {} };
    const created = JSON.parse((await tools.work_context_create_workspace.execute({ title: "Created startup", mode: "startup", enterCurrentSession: true }, executeContext)).output);

    assert.equal(created.data.mode, "startup");
    assert.equal(created.data.resume.context.workflow_policy.mode, "startup");
    assert.match(created.data.resume.instruction, /Capture ready work promptly/);
    assert.equal(fixture.context.sessionByOpenCodeId("oc-startup-create").workspace, created.data.workspace);
  } finally {
    fixture.cleanup();
  }
});

test("structured tools use the OpenCode directory for a global root worktree", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Global project workspace", { workspace: "999903", sessionId: "oc-create" });
    const executeContext = {
      directory: fixture.root,
      worktree: "/",
      sessionID: "oc-global-project",
      metadata: async () => {},
    };

    const result = JSON.parse((await tools.work_context_workspace_list.execute({ workspace: "999903" }, executeContext)).output);
    assert.equal(result.ok, true);
    assert.equal(result.data.workspace, "999903");
    assert.equal(result.data.mode, "standard");
  } finally {
    fixture.cleanup();
  }
});

test("workspace mode tool persists an explicit workflow mode", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Mode tool workspace", { workspace: "999904", sessionId: "oc-create" });
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-mode", metadata: async () => {} };

    const result = JSON.parse((await tools.work_context_set_workspace_mode.execute({ workspace: "999904", mode: "startup" }, executeContext)).output);
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, { workspace: "999904", mode: "startup" });
    assert.equal(context.listWorkspaces().data[0].mode, "startup");
  } finally {
    fixture.cleanup();
  }
});

test("commit-mode tools persist workspace policy and clear a stage override", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Commit mode tool workspace", { workspace: "999905", sessionId: "oc-create" });
    context.handoff("999905", "01", "oc-create");
    context.addStage("999905", "Implementation", { prompt: "Implement and verify." });
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-mode", metadata: async () => {} };

    const workspace = JSON.parse((await tools.work_context_set_workspace_commit_mode.execute({ workspace: "999905", commitMode: "per_item" }, executeContext)).output);
    const effective = JSON.parse((await tools.work_context_read_effective_commit_mode.execute({ workspace: "999905", stage: "02" }, executeContext)).output);
    const override = JSON.parse((await tools.work_context_set_stage_commit_mode.execute({ workspace: "999905", stage: "02", commitMode: "manual" }, executeContext)).output);
    const cleared = JSON.parse((await tools.work_context_set_stage_commit_mode.execute({ workspace: "999905", stage: "02", commitMode: null }, executeContext)).output);

    assert.deepEqual(workspace.data, { workspace: "999905", commit_mode: "per_item" });
    assert.deepEqual(effective.data, { workspace: "999905", stage: "02", mode: "per_item", source: "workspace" });
    assert.equal(override.data.commit_mode_source, "stage");
    assert.deepEqual(cleared.data, { workspace: "999905", stage: "02", commit_mode: null, effective_commit_mode: "per_item", commit_mode_source: "workspace" });
  } finally {
    fixture.cleanup();
  }
});

test("structured tools accept unpadded IDs and return canonical IDs", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Short tool IDs", { workspace: "000008", sessionId: "planning" });
    context.finish("000008", "01", "planning", { knowledgeReview: "none" });
    context.addStage("000008", "Implementation", { prompt: "Implement and verify." });
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-short", metadata: async () => {} };

    const resumed = JSON.parse((await tools.work_context_start_session.execute({ workspace: "8", stage: "2" }, executeContext)).output);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.data.workspace, "000008");
    assert.equal(resumed.data.stage, "02");

    const handedOff = JSON.parse((await tools.work_context_handoff_stage.execute({ workspace: "8", stage: "2" }, executeContext)).output);
    assert.equal(handedOff.ok, true);
    const archived = JSON.parse((await tools.work_context_archive_stage.execute({ workspace: "8", stage: "2" }, executeContext)).output);
    assert.deepEqual(archived.data, { workspace: "000008", stage: "02", status: "archived" });

    const listed = JSON.parse((await tools.work_context_workspace_list.execute({ workspace: "8" }, executeContext)).output);
    assert.equal(listed.data.workspace, "000008");
  } finally {
    fixture.cleanup();
  }
});

test("stage execution tools replace, update, read, and return stable revision errors", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Execution tools", { workspace: "999911", sessionId: "internal", opencodeSessionId: "oc-execution" });
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-execution", metadata: async () => {} };

    const replaced = JSON.parse((await tools.work_context_replace_stage_execution.execute({
      expectedRevision: 0,
      state: { scope: ["Ship the feature"], remaining: ["Implement it", "Verify it"] },
    }, executeContext)).output);
    assert.equal(replaced.ok, true);
    assert.equal(replaced.data.revision, 1);

    const updated = JSON.parse((await tools.work_context_update_stage_execution.execute({
      expectedRevision: 1,
      add: { decisions: ["Keep compatibility"] },
    }, executeContext)).output);
    assert.equal(updated.data.revision, 2);

    const completed = JSON.parse((await tools.work_context_complete_current.execute({
      expectedRevision: 2,
    }, executeContext)).output);
    assert.equal(completed.ok, true);
    assert.equal(completed.data.current.text, "Verify it");
    assert.deepEqual(completed.data.completed, ["Implement it"]);

    const edited = JSON.parse((await tools.work_context_update_stage_execution.execute({
      expectedRevision: 3,
      edit: { remaining: [{ id: completed.data.current.id, text: "Verify compatibility" }] },
    }, executeContext)).output);
    assert.equal(edited.ok, true);
    assert.equal(edited.data.current.id, completed.data.current.id);
    assert.equal(edited.data.current.text, "Verify compatibility");

    const detailed = JSON.parse((await tools.work_context_update_stage_execution.execute({
      expectedRevision: 4,
      edit: { remaining: [{ id: completed.data.current.id, details: "Run the compatibility suite and inspect the result." }] },
    }, executeContext)).output);
    assert.equal(detailed.ok, true);
    assert.equal(detailed.data.current.details, "Run the compatibility suite and inspect the result.");

    const cleared = JSON.parse((await tools.work_context_update_stage_execution.execute({
      expectedRevision: 5,
      edit: { remaining: [{ id: completed.data.current.id, details: null }] },
    }, executeContext)).output);
    assert.equal(cleared.ok, true);
    assert.equal(Object.hasOwn(cleared.data.current, "details"), false);

    const read = JSON.parse((await tools.work_context_read_stage_execution.execute({}, executeContext)).output);
    assert.deepEqual(read.data.completed, ["Implement it"]);
    const stale = JSON.parse((await tools.work_context_update_stage_execution.execute({ expectedRevision: 1, add: { remaining: ["Stale"] } }, executeContext)).output);
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, "EXECUTION_REVISION_CONFLICT");
  } finally { fixture.cleanup(); }
});

test("recovery tools require reasons and return canonical recovery results", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Recovery tools", { workspace: "000009", sessionId: "planning" });
    context.finish("000009", "01", "planning", { knowledgeReview: "none" });
    context.archiveStage("000009", "01");
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-recovery", metadata: async () => {} };

    const missingReason = JSON.parse((await tools.work_context_restore_stage.execute({ workspace: "9", stage: "1", reason: "" }, executeContext)).output);
    assert.equal(missingReason.ok, false);
    assert.equal(missingReason.error.code, "INVALID_ARGUMENT");
    const restored = JSON.parse((await tools.work_context_restore_stage.execute({ workspace: "9", stage: "1", reason: "Recover completed stage" }, executeContext)).output);
    assert.equal(restored.ok, true);
    assert.equal(restored.data.workspace, "000009");
    assert.equal(restored.data.stage, "01");

    context.finishWorkspace("000009");
    const reopened = JSON.parse((await tools.work_context_reopen_workspace.execute({ workspace: "9", reason: "Resume workspace" }, executeContext)).output);
    assert.equal(reopened.ok, true);
    assert.equal(reopened.data.workspace, "000009");
    assert.equal(reopened.data.status, "in_progress");
  } finally { fixture.cleanup(); }
});

test("structured tools return stable errors for malformed and missing shorthand IDs", async () => {
  const fixture = createFixture();
  try {
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-invalid", metadata: async () => {} };
    const malformed = JSON.parse((await tools.work_context_workspace_list.execute({ workspace: " 8" }, executeContext)).output);
    assert.equal(malformed.ok, false);
    assert.equal(malformed.error.code, "INVALID_ARGUMENT");

    const missing = JSON.parse((await tools.work_context_workspace_list.execute({ workspace: "8" }, executeContext)).output);
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, "NOT_FOUND");
  } finally {
    fixture.cleanup();
  }
});

test("force-close tool returns a stable confirmation error and closes a stale session", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Force tool workspace", { workspace: "999904", sessionId: "oc-create" });
    context.handoff("999904", "01", "oc-create");
    context.addStage("999904", "Stale stage");
    const session = context.startSession("999904", "02", { sessionId: "stale-session" });
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-force", metadata: async () => {} };

    const missingConfirmation = JSON.parse((await tools.work_context_force_close_session.execute({
      workspace: "999904", stage: "02", sessionId: session.data.session_id, reason: "stale OpenCode session", confirmation: "no",
    }, executeContext)).output);
    assert.equal(missingConfirmation.ok, false);
    assert.equal(missingConfirmation.error.code, "CONFIRMATION_REQUIRED");

    const closed = JSON.parse((await tools.work_context_force_close_session.execute({
      workspace: "999904", stage: "02", sessionId: session.data.session_id, reason: "stale OpenCode session", confirmation: "FORCE_CLOSE",
    }, executeContext)).output);
    assert.equal(closed.ok, true);
    assert.equal(closed.data.forced, true);
  } finally {
    fixture.cleanup();
  }
});

test("finishing a stage refreshes the OpenCode title with its terminal state", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Finished workspace", { workspace: "999903", sessionId: "oc-create" });
    context.finish("999903", "01", "oc-create", { knowledgeReview: "none" });
    context.addStage("999903", "Finished stage");
    const session = context.startSession("999903", "02", { sessionId: "internal-2", opencodeSessionId: "oc-finish" });

    const host = createSessionHost(root, "oc-finish");
    const hooks = await serverPlugin(host);
    await hooks["tool.execute.after"]({ tool: "work_context_start_session", sessionID: "oc-finish" });
    await waitFor(() => host.title === "Finished stage\n999903 02/01", "active session title was not refreshed");
    assert.equal(host.title, "Finished stage\n999903 02/01");

    context.finish("999903", "02", session.data.session_id, { knowledgeReview: "none" });
    await hooks["tool.execute.after"]({ tool: "work_context_finish_stage", sessionID: "oc-finish" });
    await waitFor(() => host.title === "Finished stage\n999903 02/01 (closed)", "finished session title was not refreshed");
    assert.equal(host.title, "Finished stage\n999903 02/01 (closed)");
  } finally {
    fixture.cleanup();
  }
});

test("create tool does not switch from an existing workspace", async () => {
  const fixture = createFixture();
  try {
    const executeContext = {
      directory: fixture.root,
      worktree: fixture.root,
      sessionID: "oc-shared",
      metadata: async () => {},
    };

    const first = JSON.parse((await tools.work_context_create_workspace.execute({ title: "First", enterCurrentSession: true }, executeContext)).output);
    const second = JSON.parse((await tools.work_context_create_workspace.execute({ title: "Second", enterCurrentSession: true }, executeContext)).output);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.data.session_id, null);
    assert.equal(second.data.started, false);
    assert.equal(second.data.next_action, "start_new_opencode_session_and_resume");
    assert.equal(fixture.context.listStages(second.data.workspace).data.sessions.length, 0);
    assert.equal(fixture.context.sessionByOpenCodeId("oc-shared").workspace, first.data.workspace);
    assert.equal(fixture.context.sessionByOpenCodeId("oc-shared", second.data.workspace), null);

    fixture.context.handoff(first.data.workspace, "01", first.data.session_id);
    const third = JSON.parse((await tools.work_context_create_workspace.execute({ title: "Third", enterCurrentSession: true }, executeContext)).output);
    assert.equal(third.ok, true);
    assert.equal(third.data.session_id, null);
    assert.equal(fixture.context.listStages(third.data.workspace).data.sessions.length, 0);
    assert.equal(fixture.context.sessionByOpenCodeId("oc-shared", third.data.workspace, null, null), null);
    assert.equal(fixture.context.sessionByOpenCodeId("oc-shared", first.data.workspace, "01", null).session_id, first.data.session_id);
  } finally {
    fixture.cleanup();
  }
});

test("autonomous create tool calls remain session-neutral", async () => {
  const fixture = createFixture();
  try {
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-agent", metadata: async () => {} };
    const created = JSON.parse((await tools.work_context_create_workspace.execute({ title: "Agent workspace" }, executeContext)).output);

    assert.equal(created.ok, true);
    assert.equal(created.data.started, false);
    assert.equal(created.data.session_id, null);
    assert.equal(fixture.context.sessionAffinityByOpenCodeId("oc-agent"), null);
  } finally { fixture.cleanup(); }
});

test("create tool preserves legacy direct-ID affinity without rebinding", async () => {
  const fixture = createFixture();
  try {
    fixture.context.createWorkspace("Legacy workspace", { workspace: "999915", sessionId: "oc-legacy" });
    rewriteStartedSessionAsLegacy(fixture.context, "oc-legacy");
    fixture.context.handoff("999915", "01", "oc-legacy");
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-legacy", metadata: async () => {} };

    const created = JSON.parse((await tools.work_context_create_workspace.execute({ title: "Separate workspace" }, executeContext)).output);
    assert.equal(created.ok, true);
    assert.equal(fixture.context.sessionAffinityByOpenCodeId("oc-legacy").workspace, "999915");
    assert.equal(fixture.context.sessionByOpenCodeId("oc-legacy", created.data.workspace, null, null), null);
  } finally { fixture.cleanup(); }
});

test("active-session tools target a resumed legacy affinity continuation", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Legacy continuation", { workspace: "999916", sessionId: "oc-legacy" });
    rewriteStartedSessionAsLegacy(context, "oc-legacy");
    context.handoff("999916", "01", "oc-legacy");
    context.startSession("999916", "01", { sessionId: "internal-resumed", opencodeSessionId: "oc-legacy" });
    const executeContext = { directory: root, worktree: root, sessionID: "oc-legacy", metadata: async () => {} };

    const renamed = JSON.parse((await tools.work_context_rename_session.execute({ summary: "Resumed legacy session" }, executeContext)).output);
    assert.equal(renamed.ok, true);
    assert.equal(context.sessionById("internal-resumed").summary, "Resumed legacy session");
    assert.equal(context.sessionById("oc-legacy").state, "handed_off");
  } finally { fixture.cleanup(); }
});

test("title refresh uses the active continuation of an immutable affinity", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Title continuation", { workspace: "999918", sessionId: "internal-a", opencodeSessionId: "oc-title" });
    context.handoff("999918", "01", "internal-a");
    context.startSession("999918", "01", { sessionId: "internal-b", opencodeSessionId: "oc-title" });
    const host = createSessionHost(root, "oc-title");
    const hooks = await serverPlugin(host);

    await hooks["tool.execute.after"]({ tool: "work_context_start_session", sessionID: "oc-title" });
    await waitFor(() => host.title === "Planning\n999918 01/02", "continuation title was not refreshed");
    assert.equal(host.title, "Planning\n999918 01/02");
  } finally { fixture.cleanup(); }
});

test("stage add creates one or several planned stages without switching the current session", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Stage add workspace", { workspace: "999905", sessionId: "internal-create", opencodeSessionId: "oc-current" });
    const executeContext = {
      directory: fixture.root,
      worktree: fixture.root,
      sessionID: "oc-current",
      metadata: async () => {},
    };
    const result = JSON.parse((await tools.work_context_add_stage.execute({ title: "New current stage", prompt: "Implement the stage and verify it." }, executeContext)).output);
    const second = JSON.parse((await tools.work_context_add_stage.execute({ title: "Another planned stage", prompt: "Implement this only after explicit resume." }, executeContext)).output);

    assert.equal(result.ok, true);
    assert.deepEqual(result.data, { workspace: "999905", stage: "02", status: "planned", session_started: false, resume_required: true });
    assert.deepEqual(second.data, { workspace: "999905", stage: "03", status: "planned", session_started: false, resume_required: true });
    assert.equal(context.sessionByOpenCodeId("oc-current", "999905", "02"), null);
    assert.equal(context.sessionByOpenCodeId("oc-current", "999905", "03"), null);
    const snapshot = readStagesSnapshot({ projectRoot: fixture.root, sessionId: "oc-current" });
    assert.equal(snapshot.data.currentStage, "01");
  } finally {
    fixture.cleanup();
  }
});

test("stage add from an unassociated session stays planned until explicit resume", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Explicit stage workspace", { workspace: "999906", sessionId: "oc-create" });
    context.handoff("999906", "01", "oc-create");
    const executeContext = {
      directory: fixture.root,
      worktree: fixture.root,
      sessionID: "oc-unassociated",
      metadata: async () => {},
    };
    const result = JSON.parse((await tools.work_context_add_stage.execute({ workspace: "999906", title: "Entered explicit stage", prompt: "Implement and verify." }, executeContext)).output);

    assert.equal(result.ok, true);
    assert.deepEqual(result.data, { workspace: "999906", stage: "02", status: "planned", session_started: false, resume_required: true });
    assert.equal(context.sessionByOpenCodeId("oc-unassociated", "999906", "02"), null);
    const host = createSessionHost(fixture.root, "oc-unassociated");
    const hooks = await serverPlugin(host);
    await hooks["tool.execute.after"]({ tool: "work_context_add_stage", sessionID: "oc-unassociated" });
    assert.equal(host.title, "");
    const plannedSnapshot = readStagesSnapshot({ projectRoot: fixture.root, sessionId: "oc-unassociated" });
    assert.equal(plannedSnapshot.data.workspace.id, "999906");
    assert.equal(plannedSnapshot.data.currentStage, null);

    const resumed = JSON.parse((await tools.work_context_start_session.execute({ workspace: "999906", stage: "02" }, executeContext)).output);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.data.resume.next_action, "start_work");
    assert.equal(context.sessionByOpenCodeId("oc-unassociated", "999906", "02").state, "active");
    await hooks["tool.execute.after"]({ tool: "work_context_start_session", sessionID: "oc-unassociated" });
    await waitFor(() => host.title === "Entered explicit stage\n999906 02/01", "resumed session title was not refreshed");
    assert.equal(host.title, "Entered explicit stage\n999906 02/01");
    assert.equal(readStagesSnapshot({ projectRoot: fixture.root, sessionId: "oc-unassociated" }).data.currentStage, "02");
  } finally {
    fixture.cleanup();
  }
});

test("explicit user stage add enters the new stage from an unassociated native session", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Explicit entry workspace", { workspace: "999919", sessionId: "planning" });
    context.handoff("999919", "01", "planning");
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-new", metadata: async () => {} };

    const result = JSON.parse((await tools.work_context_add_stage.execute({
      workspace: "999919",
      title: "Entered stage",
      prompt: "Implement and verify.",
      enterCurrentSession: true,
    }, executeContext)).output);

    assert.equal(result.ok, true);
    assert.equal(result.data.created, true);
    assert.equal(result.data.session_started, true);
    assert.equal(result.data.resume_required, false);
    assert.equal(result.data.resume.next_action, "start_work");
    assert.equal(context.sessionByOpenCodeId("oc-new", "999919", "02").state, "active");
  } finally { fixture.cleanup(); }
});

test("stage finish reports downstream plans without switching the OpenCode session", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Finish boundary workspace", { workspace: "999908", sessionId: "planning" });
    context.finish("999908", "01", "planning", { knowledgeReview: "none" });
    context.addStage("999908", "Current stage", { prompt: "Complete the current stage." });
    context.addStage("999908", "Downstream stage", { prompt: "Start only after explicit resume." });
    context.startSession("999908", "02", { sessionId: "internal-current", opencodeSessionId: "oc-current" });
    const executeContext = { directory: fixture.root, worktree: fixture.root, sessionID: "oc-current", metadata: async () => {} };

    const result = JSON.parse((await tools.work_context_finish_stage.execute({ knowledgeReview: "none" }, executeContext)).output);

    assert.equal(result.ok, true);
    assert.equal(result.data.state, "closed");
    assert.equal(result.data.next_stage_started, false);
    assert.deepEqual(result.data.prompt_review.map(({ stage, status }) => ({ stage, status })), [{ stage: "03", status: "planned" }]);
    assert.equal(context.sessionByOpenCodeId("oc-current", "999908", "02", null).state, "closed");
    assert.equal(context.sessionByOpenCodeId("oc-current", "999908", "03", null), null);
  } finally {
    fixture.cleanup();
  }
});

test("stage lifecycle tools can resolve workspace from the current OpenCode session", async () => {
  const fixture = createFixture();
  try {
    const { context } = fixture;
    context.createWorkspace("Contextual lifecycle workspace", { workspace: "999907", sessionId: "internal-create", opencodeSessionId: "oc-current" });
    const executeContext = {
      directory: fixture.root,
      worktree: fixture.root,
      sessionID: "oc-current",
      metadata: async () => {},
    };

    const renamed = JSON.parse((await tools.work_context_rename_stage.execute({ title: "Renamed current stage" }, executeContext)).output);
    assert.equal(renamed.ok, true);
    assert.deepEqual(renamed.data, { workspace: "999907", stage: "01", title: "Renamed current stage" });
    const finished = JSON.parse((await tools.work_context_finish_stage.execute({ stage: "01", knowledgeReview: "none" }, executeContext)).output);
    assert.equal(finished.ok, true);
    assert.equal(finished.data.workspace, "999907");
    const updatedResult = JSON.parse((await tools.work_context_update_stage_result.execute({ result: "Updated completion result" }, executeContext)).output);
    assert.equal(updatedResult.ok, true);
    assert.deepEqual(updatedResult.data, { workspace: "999907", stage: "01", result: "Updated completion result" });

    context.addStage("999907", "Archive me");
    const archived = JSON.parse((await tools.work_context_archive_stage.execute({ stage: "02" }, executeContext)).output);
    assert.equal(archived.ok, true);
    assert.deepEqual(archived.data, { workspace: "999907", stage: "02", status: "archived" });

    const reopened = JSON.parse((await tools.work_context_reopen_stage.execute({ workspace: "999907", stage: "01", reason: "Correct the completion" }, executeContext)).output);
    assert.equal(reopened.ok, true);
    assert.equal(reopened.data.status, "in_progress");
    assert.equal(reopened.data.session_started, false);
    assert.equal(reopened.data.resume_required, true);
  } finally {
    fixture.cleanup();
  }
});

test("stage tracker link is preferred over workspace tracker link in the session title", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Tracked workspace", { workspace: "999901", sessionId: "oc-create" });
    context.linkIssue("999901", "https://gitlab.example/group/project/-/issues/10");
    context.finish("999901", "01", "oc-create", { knowledgeReview: "none" });
    context.addStage("999901", "Tracked stage");
    context.linkIssue("999901", "https://gitlab.example/group/project/-/issues/11", "02");
    context.startSession("999901", "02", { sessionId: "oc-resume" });

    const host = createSessionHost(root, "oc-resume");
    const hooks = await serverPlugin(host);
    await hooks["tool.execute.after"]({ tool: "work_context_start_session", sessionID: "oc-resume" });
    await waitFor(() => host.title === "Tracked stage\nGL#11 | 999901 02/01", "tracked session title was not refreshed");
    assert.equal(host.title, "Tracked stage\nGL#11 | 999901 02/01");
  } finally {
    fixture.cleanup();
  }
});

test("unlink issue tool removes a workspace tracker link", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Tracked workspace", { workspace: "999899", sessionId: "oc-create" });
    context.linkIssue("999899", "https://gitlab.example/group/project/-/issues/10");

    const tools = (await import("../../src/tool-definitions.js")).default;
    const result = JSON.parse((await tools.work_context_unlink_issue.execute({ workspace: "999899", url: "https://gitlab.example/group/project/-/issues/10" }, createSessionHost(root, "oc-unlink"))).output);

    assert.equal(result.ok, true);
    assert.deepEqual(context.storage.readWorkspace("999899").data.tracker_links, []);
  } finally {
    fixture.cleanup();
  }
});

test("session title lists stage tracker links when dependency mode is enabled", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Tracked workspace", { workspace: "999900", sessionId: "oc-create" });
    context.linkIssue("999900", "https://gitlab.example/group/project/-/issues/10");
    context.finish("999900", "01", "oc-create", { knowledgeReview: "none" });
    context.addStage("999900", "Current stage");
    context.startSession("999900", "02", { sessionId: "oc-resume" });
    context.linkIssue("999900", "https://gitlab.example/group/project/-/issues/12", "02");
    context.addStage("999900", "Linked later stage");
    context.linkIssue("999900", "https://gitlab.example/group/project/-/work_items/11", "03");
    fs.writeFileSync(path.join(root, ".work-context", "local", "tui-state.json"), '{"schema":1,"sidebar_dependencies":true}\n');

    const host = createSessionHost(root, "oc-resume");
    const hooks = await serverPlugin(host);
    await hooks["tool.execute.after"]({ tool: "work_context_start_session", sessionID: "oc-resume" });
    await waitFor(() => host.title === "Current stage\nGL#12 | 999900 02/01\nTasks: GL#11", "dependency title was not refreshed");
    assert.equal(host.title, "Current stage\nGL#12 | 999900 02/01\nTasks: GL#11");
  } finally {
    fixture.cleanup();
  }
});
