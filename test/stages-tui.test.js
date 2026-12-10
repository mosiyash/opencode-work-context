import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { formatStageIds, WorkContext, readStagesSnapshot, readWorkContextSnapshot, renderDependencyTree, renderStagesPanel } from "../src/index.js";
import { event } from "../src/sessions.js";
import tuiModule, { checklistDetailsOptions, checklistOptions, checklistSummaryText, createStagesTuiController, dependencyTreeOptions, openChecklistDialog, openDependencyTreeDialog, renderStagesElement, resolveProjectRoot, sessionIdForSlot } from "../plugin/stages-tui.js";
import { withProjectRoot } from "../plugin/project-root.js";
import realTuiLoader from "../.opencode/tui-plugins/work-context-stages.js";
import { appendPromptCommand, buildWorkContextActionCommand, createWorkContextActionFlow, createWorkContextModalController, filterWorkspaces, insertPromptCommand, prepareWorkContextCommand, registerWorkContextModal, renderWorkContextModal, WORK_CONTEXT_ACTIONS } from "../plugin/work-context-modal.js";
import { createStageSwitcherFlow, readStageSwitcherSnapshot, recentStageIds, rememberRecentStage, selectStageSession, startStageSession, switchToStage } from "../plugin/stage-switcher.js";
import { createWorkspaceSwitcherFlow, selectWorkspaceSession, sortWorkspaceSwitcherEntries, switchToWorkspace } from "../plugin/workspace-switcher.js";
import { createSessionSwitcherFlow, selectSession, sortSessionSwitcherEntries, switchToSession } from "../plugin/session-switcher.js";
import { createAttentionTuiController } from "../plugin/attention.js";
import { capabilitySummaryText, sessionModelLabel } from "../plugin/session-model.js";

const makeRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "stages-tui-test-"));
const removeRoot = (root) => fs.rmSync(root, { recursive: true, force: true });
const packageManifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const tuiSmokeEnabled = process.env.OPENCODE_TUI_SMOKE === "1";
const renderedText = (value) => {
  if (value == null || typeof value === "boolean") return "";
  if (["string", "number"].includes(typeof value)) return String(value);
  if (typeof value === "function") return renderedText(value());
  if (Array.isArray(value)) return value.map(renderedText).join(" ");
  return renderedText(value.props?.children);
};

test("stage ID display compacts only runs of three or more", () => {
  assert.equal(formatStageIds(["02", "03", "04", "05", "06"]), "02—06");
  assert.equal(formatStageIds(["01", "02"]), "01, 02");
  assert.equal(formatStageIds(["01", "03", "04", "05", "07"]), "01, 03—05, 07");
});

test("snapshot is read-only when storage is absent", () => {
  const root = makeRoot();
  try {
    const result = readStagesSnapshot({ projectRoot: root, sessionId: "missing" });
    assert.equal(result.ok, true);
    assert.equal(result.data.workspace, null);
    assert.equal(fs.existsSync(path.join(root, ".work-context")), false);
  } finally { removeRoot(root); }
});

test("work-context snapshot lists every workspace without initializing absent storage", () => {
  const root = makeRoot();
  try {
    const result = readWorkContextSnapshot({ projectRoot: root, sessionId: "missing" });
    assert.deepEqual(result.data.workspaces, []);
    assert.equal(fs.existsSync(path.join(root, ".work-context")), false);
  } finally { removeRoot(root); }
});

test("work-context snapshot includes stages and session metadata for all workspaces", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("First workspace", { workspace: "999970", sessionId: "oc-first" });
    context.createWorkspace("Second workspace", { workspace: "999971", sessionId: "oc-second" });
    context.addStage("999970", "Implementation", { goal: "Build the read model" });
    const result = readWorkContextSnapshot({ projectRoot: root, sessionId: "oc-first" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.data.workspaces.map((workspace) => workspace.id), ["999970", "999971"]);
    assert.equal(result.data.currentWorkspace, "999970");
    assert.equal(result.data.workspaces[0].currentStage, "01");
    assert.equal(result.data.workspaces[0].activeSession.session_id, "oc-first");
    assert.equal(result.data.workspaces[0].stages[1].description, "Build the read model");
    assert.deepEqual(result.data.workspaces[0].stages.map((stage) => stage.depends_on), [[], []]);
    assert.deepEqual(result.data.workspaces[0].stages.map((stage) => stage.tracker_links), [[], []]);
  } finally { removeRoot(root); }
});

test("snapshots consistently diagnose cross-workspace split-brain OpenCode session associations", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Split-brain workspace", { workspace: "999969", sessionId: "internal-a", opencodeSessionId: "oc-conflicted" });
    context.createWorkspace("Other workspace", { workspace: "999968", sessionId: "other-planning" });
    context.handoff("999968", "01", "other-planning");
    context.addStage("999968", "Incorrect later association");
    context.writeEvents([event("session.started", "999968", "02", 1, "internal-b", "test", { summary: "incorrect later association", opencode_session_id: "oc-conflicted" })]);

    const diagnostic = context.diagnoseSessionAssociations("oc-conflicted").data;
    assert.equal(diagnostic.status, "conflict");
    assert.equal(diagnostic.findings[0].code, "SESSION_ASSOCIATION_SPLIT_BRAIN");
    assert.equal(diagnostic.findings[0].presumed_original_association.workspace, "999969");
    assert.deepEqual(diagnostic.findings[0].conflicting_associations.map(({ workspace, stage }) => [workspace, stage]), [["999968", "02"]]);
    assert.match(diagnostic.findings[0].recovery.steps.join(" "), /Do not force-close the presumed original/);
    assert.equal(context.diagnoseSessionAssociations("unrelated-session").data.status, "ok");

    const stages = readStagesSnapshot({ projectRoot: root, sessionId: "oc-conflicted" });
    const workspaces = readWorkContextSnapshot({ projectRoot: root, sessionId: "oc-conflicted" });
    assert.equal(stages.data.sessionDiagnostics.status, "conflict");
    assert.equal(workspaces.data.sessionDiagnostics.status, "conflict");
    assert.equal(stages.data.workspace.id, "999969");
    assert.equal(stages.data.currentStage, "01");
    assert.equal(workspaces.data.currentWorkspace, "999969");
    assert.equal(workspaces.data.currentStage, "01");

    context.handoff("999968", "02", "internal-b");
    assert.equal(context.diagnoseSessionAssociations("oc-conflicted").data.status, "ok");
    assert.equal(readStagesSnapshot({ projectRoot: root, sessionId: "oc-conflicted" }).data.currentStage, "01");
  } finally { removeRoot(root); }
});

test("a later active association cannot replace an earlier terminal OpenCode session affinity", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Original affinity", { workspace: "999967", sessionId: "internal-original", opencodeSessionId: "oc-conflicted" });
    context.handoff("999967", "01", "internal-original");
    context.createWorkspace("Incorrect workspace", { workspace: "999966", sessionId: "other-planning" });
    context.handoff("999966", "01", "other-planning");
    context.addStage("999966", "Incorrect active association");
    context.writeEvents([event("session.started", "999966", "02", 1, "internal-incorrect", "test", { summary: "incorrect association", opencode_session_id: "oc-conflicted" })]);

    const diagnostic = context.diagnoseSessionAssociations("oc-conflicted").data;
    assert.equal(diagnostic.status, "conflict");
    assert.equal(diagnostic.findings[0].presumed_original_association.workspace, "999967");
    assert.deepEqual(diagnostic.findings[0].conflicting_associations.map(({ workspace, stage }) => [workspace, stage]), [["999966", "02"]]);
    const snapshot = readStagesSnapshot({ projectRoot: root, sessionId: "oc-conflicted" });
    assert.equal(snapshot.data.workspace.id, "999967");
    assert.equal(snapshot.data.currentStage, "01");

    context.handoff("999966", "02", "internal-incorrect");
    assert.equal(context.diagnoseSessionAssociations("oc-conflicted").data.status, "ok");
    assert.equal(readStagesSnapshot({ projectRoot: root, sessionId: "oc-conflicted" }).data.workspace.id, "999967");
    assert.equal(readWorkContextSnapshot({ projectRoot: root, sessionId: "oc-conflicted" }).data.currentWorkspace, "999967");
    const switcher = readStageSwitcherSnapshot({ projectRoot: root, sessionId: "oc-conflicted" });
    assert.equal(switcher.data.workspace.id, "999967");
    assert.equal(switcher.data.currentStage, "01");
    assert.equal(context.startSession("999967", "01", { sessionId: "internal-restored", opencodeSessionId: "oc-conflicted" }).data.stage, "01");
    assert.throws(
      () => context.startSession("999966", "02", { sessionId: "internal-rebound", opencodeSessionId: "oc-conflicted" }),
      (error) => error.code === "CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED",
    );
  } finally { removeRoot(root); }
});

test("snapshot selects workspace and current stage by OpenCode session ID", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Panel workspace", { workspace: "999987", sessionId: "oc-1" });
    context.handoff("999987", "01", "oc-1");
    context.addStage("999987", "Implementation", { goal: "Build the panel" });
    context.startSession("999987", "02", { sessionId: "oc-2" });
    context.linkIssue("999987", "https://gitlab.example/group/project/-/work_items/42", "02");
    context.setStageCommitMode("999987", "02", "per_item");

    const result = readStagesSnapshot({ projectRoot: root, sessionId: "oc-2" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.data.workspace, { id: "999987", title: "Panel workspace", status: "in_progress", mode: "standard", commit_mode: "manual" });
    assert.equal(result.data.currentStage, "02");
    assert.deepEqual(result.data.stages, [
      { id: "01", title: "Planning", status: "in_progress", description: "Clarify the work goal and constraints", depends_on: [], tracker_links: [], current: false },
      { id: "02", title: "Implementation", status: "in_progress", description: "Build the panel", depends_on: [], tracker_links: [{ url: "https://gitlab.example/group/project/-/work_items/42", provider: "gitlab", project: "group/project", iid: 42 }], commit_mode: "per_item", current: true },
    ]);
    assert.equal(typeof result.data.generatedAt, "string");
  } finally { removeRoot(root); }
});

test("snapshot falls back to the single active workspace when session mapping is unavailable", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Fallback workspace", { workspace: "999982", sessionId: "work-context-session" });
    context.handoff("999982", "01", "work-context-session");
    context.addStage("999982", "Fallback stage");
    context.startSession("999982", "02", { sessionId: "work-context-session-2" });

    const result = readStagesSnapshot({ projectRoot: root, sessionId: "unmapped-opencode-session" });
    assert.equal(result.data.workspace.id, "999982");
    assert.equal(result.data.currentStage, "02");
  } finally { removeRoot(root); }
});

test("snapshot resolves a session stored with its OpenCode session ID", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Mapped workspace", { workspace: "999983", sessionId: "work-context-session" });
    context.handoff("999983", "01", "work-context-session");
    context.addStage("999983", "A stage");
    context.startSession("999983", "02", { sessionId: "work-context-session-2", opencodeSessionId: "oc-current" });

    const result = readStagesSnapshot({ projectRoot: root, sessionId: "oc-current" });
    assert.equal(result.ok, true);
    assert.equal(result.data.workspace.id, "999983");
    assert.equal(result.data.currentStage, "02");
  } finally { removeRoot(root); }
});

test("stage snapshot includes only the current stage's canonical execution state", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Checklist workspace", { workspace: "999967", sessionId: "oc-current" });
    context.replaceStageExecution("999967", "01", "oc-current", 0, {
      scope: ["Show execution state"], completed: ["Read snapshot"], remaining: ["Render checklist", "Test output"], decisions: [], blockers: [], verification: ["Run tests"],
    });
    context.addStage("999967", "Later stage");
    const result = readStagesSnapshot({ projectRoot: root, sessionId: "oc-current" });
    assert.deepEqual(result.data.stages[0].execution.remaining, ["Render checklist", "Test output"]);
    assert.equal(result.data.stages[0].execution.current.text, "Render checklist");
    assert.deepEqual(result.data.stages[0].execution.queued.map((item) => item.text), ["Test output"]);
    assert.equal(result.data.stages[0].execution.current.id, result.data.stages[0].execution.items.remaining[0].id);
    assert.equal(result.data.stages[1].execution, undefined);
  } finally { removeRoot(root); }
});

test("snapshots hide archived stages and their dependencies without renumbering", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Archived panel workspace", { workspace: "999977", sessionId: "oc-archive" });
    context.handoff("999977", "01", "oc-archive");
    context.addStage("999977", "Visible stage");
    context.addStage("999977", "Archived stage");
    context.addStage("999977", "Dependent stage", { dependsOn: ["03"] });
    context.archiveStage("999977", "03");
    const result = readStagesSnapshot({ projectRoot: root, sessionId: "oc-archive" });
    assert.deepEqual(result.data.stages.map((stage) => stage.id), ["01", "02", "04"]);
    assert.equal(result.data.stages.some((stage) => stage.status === "archived"), false);
    assert.deepEqual(result.data.stages.find((stage) => stage.id === "04").depends_on, []);

    const workspaceResult = readWorkContextSnapshot({ projectRoot: root, sessionId: "oc-archive" });
    const stages = workspaceResult.data.workspaces[0].stages;
    assert.deepEqual(stages.map((stage) => stage.id), ["01", "02", "04"]);
    assert.deepEqual(stages.find((stage) => stage.id === "04").depends_on, []);
  } finally { removeRoot(root); }
});

test("snapshot switches workspace data by the active OpenCode session mapping", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("First workspace", { workspace: "999980", sessionId: "oc-first" });
    context.createWorkspace("Second workspace", { workspace: "999981", sessionId: "oc-second" });

    const first = readStagesSnapshot({ projectRoot: root, sessionId: "oc-first" });
    const second = readStagesSnapshot({ projectRoot: root, sessionId: "oc-second" });
    assert.equal(first.data.workspace.id, "999980");
    assert.equal(first.data.currentStage, "01");
    assert.equal(second.data.workspace.id, "999981");
    assert.equal(second.data.currentStage, "01");
  } finally { removeRoot(root); }
});

test("renderer includes compact status rows and a non-color current marker", () => {
  const output = renderStagesPanel({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "startup" },
    stages: [{ id: "01", title: "Plan", status: "planned", description: "Define scope", current: true }],
  } });
  assert.match(output, /\[ \] 01\. Plan/);
  assert.doesNotMatch(output, /Define scope/);
  assert.match(output, /^Demo\nstartup · commits: manual\n\nStages · in_progress/);
  assert.match(output, /Stages · in_progress/);
});

test("renderer shows compact active candidate counts only when present", () => {
  const startup = renderStagesPanel({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "startup", candidates: { pending: 1, ready: 2 } },
    stages: [],
  } });
  const standard = renderStagesPanel({ ok: true, data: {
    workspace: { id: "000002", title: "Standard", status: "in_progress", mode: "standard" },
    stages: [],
  } });

  assert.match(startup, /startup · commits: manual\nCandidates …1 ✓2/);
  assert.doesNotMatch(standard, /Candidates/);
});

test("renderer uses todo-style markers for stage statuses", () => {
  const output = renderStagesPanel({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [
      { id: "01", title: "Planned", status: "planned", current: false },
      { id: "02", title: "Active", status: "in_progress", current: true },
      { id: "03", title: "Completed", status: "completed", current: false },
      { id: "04", title: "Cancelled", status: "cancelled", current: false },
      { id: "05", title: "Archived", status: "archived", current: false },
    ],
  } });
  assert.match(output, /\[ \] 01\. Planned/);
  assert.match(output, /\[•\] 02\. Active/);
  assert.match(output, /\[✓\] 03\. Completed/);
  assert.match(output, /\[!] 04\. Cancelled/);
  assert.match(output, /\[-\] 05\. Archived/);
});

test("dependency tree renders branches in stage ID order", () => {
  const output = renderDependencyTree([
    { id: "03", title: "Second branch", status: "planned", depends_on: ["01"] },
    { id: "01", title: "Plan", status: "completed", depends_on: [] },
    { id: "02", title: "First branch", status: "in_progress", depends_on: ["01"] },
  ]);

  assert.equal(output, "[✓] 01. Plan\n├─ [•] 02. First branch\n└─ [ ] 03. Second branch");
});

test("dependency tree repeats joins for distinct DAG paths", () => {
  const output = renderDependencyTree([
    { id: "01", title: "Plan", status: "completed", depends_on: [] },
    { id: "02", title: "Client", status: "planned", depends_on: ["01"] },
    { id: "03", title: "Server", status: "planned", depends_on: ["01"] },
    { id: "04", title: "Release", status: "planned", depends_on: ["02", "03"] },
  ]);

  assert.equal(output, "[✓] 01. Plan\n├─ [ ] 02. Client\n│  └─ [ ] 04. Release\n└─ [ ] 03. Server\n   └─ [ ] 04. Release");
});

test("dependency tree stops an invalid cyclic path", () => {
  const output = renderDependencyTree([
    { id: "01", title: "First", status: "planned", depends_on: ["02"] },
    { id: "02", title: "Second", status: "planned", depends_on: ["01"] },
  ]);

  assert.equal(output, "[ ] 01. First\n└─ [ ] 02. Second\n   └─ [ ] 01. First [cycle]");
});

test("dependency tree renders compact ASCII branches for narrow TUI dialogs", () => {
  const options = dependencyTreeOptions([
    { id: "01", title: "Planning", status: "completed", depends_on: [] },
    { id: "02", title: "Implementation with a deliberately long title", status: "planned", depends_on: ["01"] },
  ], 30);

  assert.equal(options[0].title, "Close");
  assert.equal(options[1].title, "[✓] 01. Planning");
  assert.match(options[2].title, /^\\- \[ \] 02\. Implement\.\.\.$/);
  assert.equal(options[2].disabled, undefined);
});

test("dependency tree opens the complete current snapshot in a native dialog", () => {
  let dialog;
  let size;
  const api = {
    renderer: { width: 80 },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      dialog: { setSize: (value) => { size = value; }, replace: (render) => { dialog = render(); }, clear: () => {} },
    },
  };
  const opened = openDependencyTreeDialog(api, { ok: true, data: {
    workspace: { title: "Demo" },
    stages: [
      { id: "01", title: "Planning", status: "completed", depends_on: [] },
      { id: "02", title: "Build", status: "planned", depends_on: ["01"] },
    ],
  } });

  assert.equal(opened, true);
  assert.equal(size, "large");
  assert.equal(dialog.props.title, "Dependency tree · Demo");
  assert.deepEqual(dialog.props.options.map((option) => option.title), ["Close", "[✓] 01. Planning", "└─ [ ] 02. Build"]);
});

test("mounted stages panel updates without remount", { skip: !tuiSmokeEnabled }, async () => {
  const stages = (last) => Array.from({ length: last }, (_, index) => ({
    id: String(index + 1).padStart(2, "0"),
    title: `Test stages ${index + 1}`,
    status: "planned",
    current: false,
  }));
  const [result, setResult] = createSignal({
    ok: true,
    data: { workspace: { id: "000001", status: "in_progress" }, stages: stages(13), currentStage: null },
  });
  const setup = await testRender(
    () => renderStagesElement(result, {}),
    { width: 60, height: 24 },
  );
  try {
    await setup.waitForFrame((frame) => frame.includes("13. Test stages 13"));
    assert.doesNotMatch(setup.captureCharFrame(), /14\. Test stages 14/);
    setResult({
      ok: true,
      data: { ...result().data, stages: stages(14) },
    });
    await setup.waitForFrame((frame) => frame.includes("14. Test stages 14"));
  } finally {
    setup.renderer.destroy();
  }
});

test("real TUI loader mounts a live storage update without remount", { skip: !tuiSmokeEnabled }, async () => {
  const root = makeRoot();
  const context = WorkContext.open(root, { actor: "tui-smoke" });
  context.createWorkspace("Live workspace", { workspace: "999978", sessionId: "oc-live" });
  context.addStage("999978", "Initial stage");
  let slot;
  let dispose;
  const eventHandlers = {};
  const api = {
    state: { path: { worktree: root } },
    route: { current: { name: "session", params: { sessionID: "oc-live" } } },
     slots: { register: (plugin) => { slot = plugin.slots.sidebar_content; return () => {}; } },
    event: { on: (type, callback) => { eventHandlers[type] = callback; return () => {}; } },
    lifecycle: { onDispose: (callback) => { dispose = callback; return () => {}; } },
  };
  try {
    await realTuiLoader.tui(api, { pollMs: 10, debounceMs: 1 });
    const setup = await testRender(() => slot({}, { session_id: "oc-live" }), { width: 60, height: 12 });
    try {
      await setup.waitForFrame((frame) => frame.includes("02. Initial stage"));
      context.addStage("999978", "Added after mount");
      eventHandlers["session.updated"]({ properties: { info: { id: "oc-live" } } });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await setup.renderOnce();
      assert.match(setup.captureCharFrame(), /03\. Added after mount/);
    } finally { setup.renderer.destroy(); }
  } finally {
    dispose?.();
    removeRoot(root);
  }
});

test("renderer keeps workspace context separate and lets long titles wrap", () => {
  const output = renderStagesPanel({ ok: true, data: {
    workspace: { id: "000001", title: "A workspace title that is deliberately much too long" },
    stages: [{ id: "01", title: "A stage title that is deliberately much too long", status: "planned", description: "A description that is deliberately much too long for the compact sidebar panel", current: false }],
  } });
  assert.match(output, /^A workspace title that is deliberately much too long\nstandard · commits: manual\n\nStages/);
  assert.match(output, /\[ \] 01\. A stage title that is deliberately much too long/);
  assert.doesNotMatch(output, /A description that is deliberately/);
});

test("sidebar renders a compact attention signal before the lifecycle marker", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const element = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [{ id: "01", title: "Test: review needed", status: "planned", depends_on: [] }],
  } }, {}, runtime, {
    attentionForStage: () => ({ count: 1, reason: "permission" }),
  });
  const row = element.props.children()[2];

  assert.equal(row.props.children[0].props.children.type, "b");
  assert.equal(row.props.children[0].props.children.props.children, "!");
  assert.equal(row.props.children[1].props.children, "[ ]");
  assert.equal(row.props.children[2].props.children[0].props.children, "01. Test: review needed");
});

test("sidebar unread permission takes the signal column before the activity loader", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const element = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [{ id: "01", title: "Working", status: "in_progress", current: true, depends_on: [] }],
    currentStage: "01",
  } }, {}, runtime, {
    activityForStage: () => ({ count: 2, items: [] }),
    attentionForStage: () => ({ count: 1, reason: "permission" }),
  }, true, undefined, () => "⠙");
  const row = element.props.children()[2];
  assert.equal(row.props.children[0].props.children.type, "b");
  assert.equal(row.props.children[0].props.children.props.children, "!");
  assert.equal(row.props.children[1].props.children, "[•]");
  assert.equal(row.props.children[2].props.children[0].props.children, "01. Working");

  const active = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [{ id: "01", title: "Working", status: "in_progress", current: true, depends_on: [] }],
    currentStage: "01",
  } }, {}, runtime, {
    activityForStage: () => ({ count: 1, items: [] }),
    attentionForStage: () => null,
  }, true, undefined, () => "⠙");
  assert.equal(active.props.children()[2].props.children[0].props.children, "⠙");

  const waiting = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [{ id: "01", title: "Working", status: "in_progress", current: true, depends_on: [] }],
    currentStage: "01",
  } }, {}, runtime, {
    activityForStage: () => null,
    attentionForStage: () => ({ count: 2, reason: "question" }),
  });
  assert.equal(waiting.props.children()[2].props.children[0].props.children.props.children, "?2");
});

test("sidebar keeps workspace title clean and renders a grouped attention summary", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const theme = { current: { textMuted: "muted" } };
  const element = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "B2B platform", status: "in_progress", mode: "startup" },
    stages: [{ id: "01", title: "Visible", status: "in_progress", depends_on: [] }],
  } }, theme, runtime, {
    attentionForStage: () => ({ count: 7, reason: "error", items: [
      { sessionId: "error", reason: "error" },
      { sessionId: "permission-1", reason: "permission" },
      { sessionId: "permission-2", reason: "permission" },
      { sessionId: "question", reason: "question" },
      { sessionId: "idle-1", reason: "idle" },
      { sessionId: "idle-2", reason: "idle" },
      { sessionId: "idle-3", reason: "idle" },
    ] }),
  });
  const output = renderedText(element);
  const [workspaceBlock] = element.props.children();
  assert.match(output, /^B2B platform\s+startup · commits: manual\s+Attention ×1 !2 \?1 ✓3\s+Stages/);
  assert.doesNotMatch(output, /^\[/);
  assert.equal(workspaceBlock.props.children[1].props.fg, "muted");
});

test("sidebar header is the unique union of attention represented by visible stage rows", async () => {
  const root = makeRoot();
  const controller = createAttentionTuiController({
    api: { route: { current: { name: "home" } } },
    projectRoot: root,
    read: async () => ({ ok: true, data: { workspaces: [{
      id: "000001",
      stages: [
        { id: "01", title: "Visible", status: "in_progress" },
        { id: "02", title: "Stale", status: "in_progress" },
      ],
      sessions: [
        { stage: "01", state: "closed", opencode_session_id: "oc-visible-1" },
        { stage: "01", state: "abandoned", opencode_session_id: "oc-visible-2" },
        { stage: "01", state: "closed", opencode_session_id: "oc-visible-1" },
        { stage: "02", state: "closed", opencode_session_id: "oc-stale" },
      ],
    }] } }),
  });
  try {
    await controller.handle({ type: "session.status", properties: { sessionID: "oc-visible-1", status: { type: "busy" } } });
    await controller.handle({ type: "session.idle", properties: { sessionID: "oc-visible-1" } });
    await controller.handle({ type: "session.status", properties: { sessionID: "oc-visible-2", status: { type: "busy" } } });
    await controller.handle({ type: "session.idle", properties: { sessionID: "oc-visible-2" } });
    await controller.handle({ type: "session.status", properties: { sessionID: "oc-stale", status: { type: "busy" } } });
    await controller.handle({ type: "session.idle", properties: { sessionID: "oc-stale" } });

    assert.equal(controller.attentionForWorkspace("000001").count, 3);
    const runtime = { jsx: (type, props) => ({ type, props }) };
    const output = renderedText(renderStagesElement({ ok: true, data: {
      workspace: { id: "000001", title: "Demo", status: "in_progress" },
      stages: [{ id: "01", title: "Visible", status: "in_progress", depends_on: [] }],
    } }, {}, runtime, controller));
    assert.match(output, /Attention ✓2[\s\S]*✓2 \[•\] 01\. Visible/);
    assert.doesNotMatch(output, /✓3|Stale/);
  } finally { controller.dispose(); removeRoot(root); }
});

test("native sidebar renders the workflow mode below the workspace title", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const output = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "startup" },
    stages: [],
  } }, {}, runtime));
  assert.match(output, /Demo\s+startup · commits: manual\s+Stages/);
});

test("native sidebar renders one compact capability recommendation in details", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const theme = { current: { text: "primary", textMuted: "muted", warning: "warning" } };
  const element = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "standard" },
    stages: [{ id: "01", title: "Design", status: "planned", depends_on: ["02"], execution_profile: "architecture", execution_depth: "deep", recommended_model: "Sol", review_profile: "security" }],
  } }, theme, runtime);
  const output = renderedText(element);
  const rows = element.props.children();
  assert.equal(rows[2].props.children[2].props.children[0].props.fg, "primary");
  assert.equal(rows[2].props.children[2].props.children[1].props.fg, "muted");
  assert.match(output, /01\. Design\s+Architecture · Deep · Sol\s+Deps: 02/);
  assert.doesNotMatch(output, /Sol ·\s+Deps/);
  assert.doesNotMatch(output, /security|Profiles:|Execution:/);
  const collapsed = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "standard" },
    stages: [{ id: "01", title: "Design", status: "planned", depends_on: [], execution_profile: "architecture", execution_depth: "deep", recommended_model: "Sol" }],
  } }, {}, runtime, undefined, false));
  assert.doesNotMatch(collapsed, /architecture · deep · Sol/);
});

test("native sidebar shows only explicit stage commit-mode overrides", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const output = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "standard", commit_mode: "per_item" },
    stages: [
      { id: "01", title: "Inherited", status: "planned", depends_on: [] },
      { id: "02", title: "Override", status: "planned", depends_on: [], commit_mode: "manual" },
    ],
  } }, {}, runtime));

  assert.match(output, /standard · commits: per-item/);
  assert.match(output, /02\. Override\s+Commits: manual \(override\)/);
  assert.doesNotMatch(output, /01\. Inherited\s+Commits:/);
});

test("current stage capability details use the host session model instead of a synthetic label", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const result = { ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "standard" },
    currentStage: "01",
    stages: [{ id: "01", title: "Build", status: "in_progress", current: true, execution_profile: "implementation", execution_depth: "standard" }],
  } };
  const output = renderedText(renderStagesElement(result, {}, runtime, undefined, true, undefined, undefined, () => "GPT-5.6 Sol"));

  assert.match(output, /Implementation · Standard · GPT-5\.6 Sol/);
  assert.doesNotMatch(output, /Current model/i);
  assert.equal(capabilitySummaryText({ execution_profile: "implementation", execution_depth: "standard" }), "Implementation · Standard");
});

test("session model labels prefer the host model name and retain an explicit provider fallback", () => {
  const session = { model: { providerID: "openai", id: "gpt-5.6-sol" }, location: { directory: "/tmp/project" } };
  const api = {
    data: {
      session: { get: (id) => id === "oc-current" ? session : undefined },
      location: { model: { list: () => [{ id: "model-row", modelID: "gpt-5.6-sol", providerID: "openai", name: "GPT-5.6 Sol" }] } },
    },
  };

  assert.equal(sessionModelLabel(api, "oc-current"), "GPT-5.6 Sol");
  api.data.location.model.list = () => [];
  assert.equal(sessionModelLabel(api, "oc-current"), "openai/gpt-5.6-sol");
  assert.equal(sessionModelLabel(api, "missing"), null);
});

test("native sidebar combines available workspace signals into one muted row", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const theme = { current: { textMuted: "muted" } };
  const element = renderStagesElement({ ok: true, data: {
    workspace: {
      id: "000001", title: "Demo", status: "in_progress", mode: "startup", candidates: { pending: 2, ready: 1 },
      delivery: { committed: 4, plan_needed: false, environments: [{ environment: "production", pending: 2 }] },
    },
    stages: [{ id: "01", title: "Visible", status: "in_progress" }],
  } }, theme, runtime, {
    attentionForStage: () => ({ count: 1, reason: "question", items: [{ sessionId: "question", reason: "question" }] }),
  });
  const [workspaceBlock, stagesBlock, stageRow] = element.props.children();
  const summary = workspaceBlock.props.children[3];

  assert.equal(workspaceBlock.props.children.length, 5);
  assert.equal(summary.props.fg, "muted");
  assert.equal(summary.props.wrapMode, "word");
  assert.equal(workspaceBlock.props.children[1].props.children, "startup · commits: manual");
  assert.equal(workspaceBlock.props.children[2].props.children, "Attention ?1");
  assert.equal(summary.props.children, "Candidates …2 ✓1");
  assert.equal(workspaceBlock.props.children[4].props.children, "Delivery production · 2 tracked pending");
  assert.equal(stagesBlock.props.children[0].props.children.props.children, "Stages");
  assert.equal(stageRow.props.children[2].props.children[0].props.children, "01. Visible");
});

test("native sidebar renders metadata-only delivery status", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const planNeeded = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "startup", delivery: { committed: 4, plan_needed: true, environments: [] } },
    stages: [],
  } }, {}, runtime));
  const pending = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "startup", delivery: { committed: 4, plan_needed: false, environments: [{ environment: "production", pending: 2 }] } },
    stages: [],
  } }, {}, runtime));
  assert.match(planNeeded, /startup · commits: manual\s+Delivery 4 commits · ! plan\s+Stages/);
  assert.match(pending, /Delivery production · 2 tracked pending/);
  assert.doesNotMatch(`${planNeeded}${pending}`, /deployed_head|commit_hash|changed_paths/);
});

test("native sidebar omits the compact summary row when no signals exist", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const element = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress", mode: "standard", candidates: { pending: 0, ready: 0 } },
    stages: [],
  } }, {}, runtime);

  assert.equal(element.props.children()[0].props.children.length, 2);
});

test("sidebar omits attention linked only to an archived stage", async () => {
  const root = makeRoot();
  const controller = createAttentionTuiController({
    api: { route: { current: { name: "home" } } },
    projectRoot: root,
    read: async () => ({ ok: true, data: { workspaces: [{
      id: "000001",
      stages: [{ id: "01", title: "Visible", status: "in_progress" }],
      sessions: [{ stage: "02", opencode_session_id: "oc-archived" }],
    }] } }),
  });
  try {
    await controller.handle({ type: "question.asked", properties: { id: "archived-question", sessionID: "oc-archived" } });
    const runtime = { jsx: (type, props) => ({ type, props }) };
    const rendered = renderStagesElement({ ok: true, data: {
      workspace: { id: "000001", title: "Demo", status: "in_progress" },
      stages: [{ id: "01", title: "Visible", status: "in_progress", depends_on: [] }],
    } }, {}, runtime, controller);
    assert.doesNotMatch(renderedText(rendered), /question/);
  } finally { controller.dispose(); removeRoot(root); }
});

test("sidebar details list tasks, dependencies, and related pending candidates", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const output = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [
      { id: "01", title: "Planning", status: "completed", depends_on: [] },
      { id: "02", title: "Build", status: "planned", depends_on: ["01"], tracker_links: [{ provider: "gitlab", iid: 41 }], committed_coverage: { count: 1, truncated: false, items: [{ candidate: "CC-000002", commit_hash: "abcdef0123456789abcdef0123456789abcdef01", covered_stages: ["02", "03"] }] }, candidates: { draft: 1, ready: 0, items: [
        { candidate: "CC-000001", title: "Integrated build", status: "draft", strategy: "integration", related_stages: ["02", "03"] },
      ] } },
      { id: "03", title: "Release", status: "planned", depends_on: ["01", "02"] },
    ],
  } }, {}, runtime));

  assert.match(output, /01\. Planning/);
  assert.doesNotMatch(output, /01\. Planning\nDeps:/);
  assert.match(output, /02\. Build\s+Tasks: GL#41 · Deps: 01\nPending: draft · integration · also 03/);
  assert.match(output, /Published Current: CC-000002 · abcdef01 · also 03/);
  assert.match(output, /03\. Release\s+Deps: 01, 02/);
  const compact = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [{ id: "02", title: "Build", status: "planned", candidates: { draft: 1, ready: 0, items: [
      { candidate: "CC-000001", title: "Integrated build", status: "draft", strategy: "integration", related_stages: ["02", "03"] },
    ] } }],
  } }, {}, runtime, undefined, false));
  assert.doesNotMatch(compact, /Pending:/);
});

test("sidebar details render a concise todo summary only for the current checklist", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const output = renderedText(renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    currentStage: "02",
    stages: [
      { id: "01", title: "Planning", status: "completed", current: false, execution: { completed: ["Hidden"], remaining: ["Hidden"] } },
      { id: "02", title: "Build", status: "in_progress", current: true, execution: { completed: ["Read", "Design"], remaining: ["Implement", "Test", "Document"], blockers: ["Decision"] } },
    ],
  } }, {}, runtime));

  assert.match(output, /Todo · ✓ 2\/5 · • 3\/5 · … 2 · ! 1/);
  assert.doesNotMatch(output, /Hidden/);
  assert.equal(checklistSummaryText({ completed: [], remaining: [], blockers: [] }), null);
});

test("checklist dialog renders current, queued, completed, blockers, and verification safely", () => {
  const execution = {
    current: { id: "current-id", text: "Render checklist", details: "Keep the sidebar summary compact." },
    queued: [{ id: "queued-id", text: "Add tests", details: "Cover the dialog interaction and promotion." }],
    items: {
      scope: [{ id: "scope-id", text: "Keep this concise" }],
      completed: [{ id: "completed-id", text: "Read snapshot" }],
      remaining: [{ id: "current-id", text: "Render checklist", details: "Keep the sidebar summary compact." }, { id: "queued-id", text: "Add tests", details: "Cover the dialog interaction and promotion." }],
      decisions: [{ id: "decision-id", text: "Use canonical state" }],
      blockers: [{ id: "blocker-id", text: "Await API" }],
      verification: [{ id: "verification-id", text: "Run tests" }],
    },
  };
  const options = checklistOptions(execution, 30);
  assert.deepEqual(options.map((option) => option.category), ["Checklist", "Current", "Queued", "Completed", "Blockers", "Verification", "Scope", "Decisions"]);
  assert.match(options[1].title, /^\[•\] Render checklist$/);
  assert.equal(options[1].guidance, "Keep the sidebar summary compact.");
  assert.equal(Object.hasOwn(options[1], "details"), false);
  assert.match(options[2].title, /^\[ \] Add tests$/);
  assert.deepEqual(options.slice(1).map((option) => option.value), ["execution-current-id", "execution-queued-id", "execution-completed-id", "execution-blocker-id", "execution-verification-id", "execution-scope-id", "execution-decision-id"]);

  const promoted = checklistOptions({
    ...execution,
    current: execution.queued[0],
    queued: [],
    items: { ...execution.items, completed: [...execution.items.completed, execution.items.remaining[0]], remaining: [execution.items.remaining[1]] },
  });
  assert.equal(promoted[1].title, "[•] Add tests");
  assert.equal(promoted[1].value, "execution-queued-id");
  assert.equal(promoted[2].value, "execution-completed-id");
  assert.equal(promoted[3].value, "execution-current-id");

  let dialog;
  const api = {
    renderer: { width: 40 },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      dialog: { setSize: () => {}, replace: (render) => { dialog = render(); }, clear: () => {} },
      toast: () => {},
    },
  };
  assert.equal(openChecklistDialog(api, { ok: true, data: { workspace: { title: "Demo" }, currentStage: "01", stages: [{ id: "01", title: "Build", current: true, execution }] } }), true);
  assert.equal(dialog.props.title, "Checklist · Build");
  dialog.props.onSelect(dialog.props.options[1]);
  assert.equal(dialog.props.title, "Checklist details · [•] Render checklist");
  assert.deepEqual(dialog.props.options, [
    { title: "Back", value: "back", category: "Checklist" },
    { title: "Keep the sidebar summary", value: "details-0", category: "Details" },
    { title: "compact.", value: "details-1", category: "Details" },
  ]);
  dialog.props.onSelect(dialog.props.options[0]);
  assert.equal(dialog.props.title, "Checklist · Build");
  assert.equal(openChecklistDialog(api, { ok: true, data: { workspace: { title: "Demo" }, currentStage: "01", stages: [{ id: "01", title: "Build", current: true }] } }), false);
});

test("checklist detail options wrap long and multiline guidance into readable rows", () => {
  const options = checklistDetailsOptions("First line with several words that must wrap.\nSecond line.", 32);
  assert.equal(options[0].title, "Back");
  assert.deepEqual(options.slice(1).map((option) => option.title), ["First line with", "several words that", "must wrap.", "Second line."]);
  assert.ok(options.slice(1).every((option) => option.disabled !== true));
});

test("sidebar stage metadata wraps below its wrapped title", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const element = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [{ id: "02", title: "A deliberately long stage title that wraps in a narrow sidebar", status: "in_progress", current: true, depends_on: ["01"], tracker_links: [{ provider: "gitlab", iid: 41 }] }],
    currentStage: "02",
  } }, {}, runtime, {
    attentionForStage: () => ({ count: 1, reason: "question", items: [{ sessionId: "question", reason: "question" }] }),
  });
  const stageRow = element.props.children()[2];
  const content = stageRow.props.children[2];

  assert.equal(stageRow.props.children.length, 3);
  assert.equal(content.props.flexDirection, "column");
  assert.equal(content.props.children[0].props.wrapMode, "word");
  assert.equal(content.props.children[1].props.wrapMode, "word");
  assert.equal(content.props.children[1].props.children, "Tasks: GL#41 · Deps: 01");
});

test("sidebar rows expose mouse handlers and route clicks through the selected stage", async () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const selected = [];
  const element = renderStagesElement({ ok: true, data: {
    workspace: { id: "000001", title: "Demo", status: "in_progress" },
    stages: [{ id: "02", title: "Build", status: "planned", depends_on: [] }],
  } }, {}, runtime, undefined, true, (stage) => { selected.push(stage.id); });
  const row = element.props.children()[2];

  assert.equal(typeof row.props.onMouseDown, "function");
  await row.props.onMouseDown({ button: 0 });
  await row.props.onMouseDown({ button: 1 });
  assert.deepEqual(selected, ["02"]);
});

test("sidebar clicks use the stage switcher flow and report navigation failures", async () => {
  const root = makeRoot();
  const context = WorkContext.open(root, { actor: "test" });
  context.createWorkspace("Sidebar navigation", { workspace: "999969", sessionId: "wc-current", opencodeSessionId: "oc-current" });
  context.addStage("999969", "Target stage");
  context.startSession("999969", "02", { sessionId: "wc-target", opencodeSessionId: "oc-target" });
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const navigated = [];
  const toasts = [];
  let slot;
  let dispose;
  const api = {
    state: { path: { worktree: root } },
    route: { current: { name: "session", params: { sessionID: "oc-current" } }, navigate: (...args) => navigated.push(args) },
    slots: { register: (plugin) => { slot = plugin.slots.sidebar_content; return () => {}; } },
    lifecycle: { onDispose: (callback) => { dispose = callback; return () => {}; } },
    ui: { dialog: { clear: () => {} }, toast: (toast) => toasts.push(toast) },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0, runtime });
    const panel = slot({}, { session_id: "oc-current" }).props.children;
    const target = panel.props.children()[3];
    await target.props.onMouseDown({ button: 0 });
    assert.deepEqual(navigated, [["session", { sessionID: "oc-target" }]]);
    assert.deepEqual(toasts.at(-1), { message: "Stage session opened", variant: "success" });

    api.route.navigate = () => { throw new Error("navigation failed"); };
    await target.props.onMouseDown({ button: 0 });
    assert.deepEqual(toasts.at(-1), { message: "SESSION_SWITCH_ERROR: navigation failed", variant: "error" });
  } finally {
    dispose?.();
    removeRoot(root);
  }
});

test("sidebar detail visibility toggles and persists locally", () => {
  const root = makeRoot();
  try {
    const controller = createStagesTuiController({ projectRoot: root, pollMs: 0 });
    assert.equal(controller.showDependencies(), false);
    assert.equal(controller.toggleDependencies(), true);
    assert.equal(controller.showDependencies(), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".work-context", "local", "tui-state.json"), "utf8")).sidebar_dependencies, true);
    controller.dispose();
    const restored = createStagesTuiController({ projectRoot: root, pollMs: 0 });
    assert.equal(restored.showDependencies(), true);
    restored.dispose();
  } finally { removeRoot(root); }
});

test("TUI registers a hotkey to toggle sidebar details", async () => {
  const root = makeRoot();
  const layers = [];
  let dispose;
  const api = {
    state: { path: { worktree: root } },
    slots: { register: () => () => {} },
    keymap: { registerLayer: (layer) => { layers.push(layer); return () => {}; } },
    lifecycle: { onDispose: (callback) => { dispose = callback; return () => {}; } },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0 });
    assert.deepEqual(layers[0].bindings, [{ key: "<leader>d", cmd: "work_context.toggle_dependencies", desc: "Toggle sidebar details" }]);
    assert.equal(layers[0].commands[0].run(), true);
  } finally {
    dispose?.();
    removeRoot(root);
  }
});

test("TUI registers a hotkey to show the dependency tree", async () => {
  const root = makeRoot();
  const layers = [];
  let dispose;
  const api = {
    state: { path: { worktree: root } },
    slots: { register: () => () => {} },
    keymap: { registerLayer: (layer) => { layers.push(layer); return () => {}; } },
    lifecycle: { onDispose: (callback) => { dispose = callback; return () => {}; } },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0 });
    const treeLayer = layers.find((layer) => layer.commands[0].name === "work_context.show_dependency_tree");
    assert.deepEqual(treeLayer.bindings, [{ key: "<leader>t", cmd: "work_context.show_dependency_tree", desc: "Show dependency tree" }]);
  } finally {
    dispose?.();
    removeRoot(root);
  }
});

test("TUI registers a keyboard-layout-safe hotkey for the checklist", async () => {
  const root = makeRoot();
  const layers = [];
  let dispose;
  const api = {
    state: { path: { worktree: root } },
    slots: { register: () => () => {} },
    keymap: { registerLayer: (layer) => { layers.push(layer); return () => {}; } },
    lifecycle: { onDispose: (callback) => { dispose = callback; return () => {}; } },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0 });
    const checklistLayer = layers.find((layer) => layer.commands[0].name === "work_context.show_checklist");
    assert.deepEqual(checklistLayer.bindings, [{ key: "<leader>2", cmd: "work_context.show_checklist", desc: "Show current stage checklist" }]);
  } finally {
    dispose?.();
    removeRoot(root);
  }
});

test("missing workspace and storage errors become safe panel states", () => {
  const root = makeRoot();
  try {
    const missing = readStagesSnapshot({ projectRoot: root, sessionId: "unknown" });
    assert.match(renderStagesPanel(missing), /no workspace/);

    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Missing", { workspace: "999985", sessionId: "oc-missing" });
    fs.rmSync(path.join(root, ".work-context", "999985"), { recursive: true, force: true });
    assert.match(renderStagesPanel(readStagesSnapshot({ projectRoot: root, sessionId: "oc-missing" })), /no workspace/);
    context.createWorkspace("Broken", { workspace: "999986", sessionId: "oc-broken" });
    fs.writeFileSync(path.join(root, ".work-context", "999986", "workspace.md"), "broken\n");
    const broken = readStagesSnapshot({ projectRoot: root, sessionId: "oc-broken" });
    assert.equal(broken.ok, false);
    assert.match(renderStagesPanel(broken), /STORAGE_ERROR/);
  } finally { removeRoot(root); }
});

test("TUI module satisfies the available OpenCode plugin contract", async () => {
  assert.equal(typeof tuiModule.tui, "function");
  assert.equal(await tuiModule.tui({}), undefined);
  let slot;
  let dispose;
  let unsubscribed = false;
  let unregistered = false;
  const api = {
    state: { path: { worktree: makeRoot() } },
     slots: { register: (value) => { slot = value.slots.sidebar_content; return () => { unregistered = true; }; } },
    event: { on: () => () => { unsubscribed = true; } },
    lifecycle: { onDispose: (fn) => { dispose = fn; return () => {}; } },
  };
   try {
     await tuiModule.tui(api);
     assert.equal(typeof slot, "function");
     assert.equal(typeof api.slots.register, "function");
     assert.equal(typeof dispose, "function");
   } finally {
     dispose?.();
     assert.equal(unsubscribed, true);
     assert.equal(unregistered, true);
     removeRoot(api.state.path.worktree);
   }
});

test("stages use the native sidebar content slot", async () => {
  let registered;
  const root = makeRoot();
  const api = {
    state: { path: { worktree: root } },
    slots: { register: (plugin) => { registered = plugin; return () => {}; } },
    lifecycle: { onDispose: () => () => {} },
  };
  try {
    await tuiModule.tui(api);
    assert.equal(typeof registered.slots.sidebar_content, "function");
  } finally { removeRoot(root); }
});

test("stages panel does not claim the whole sidebar height", () => {
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const element = renderStagesElement({ ok: true, data: { workspace: { id: "000001", title: "Demo workspace", status: "in_progress" }, stages: [] } }, {}, runtime);
  assert.equal(element.type, "box");
  assert.equal(element.props.flexGrow, undefined);
  assert.equal(element.props.minHeight, undefined);
  assert.equal(element.props.maxHeight, undefined);
  const [workspaceBlock, stagesBlock] = element.props.children();
  assert.equal(workspaceBlock.props.marginBottom, 1);
  assert.equal(workspaceBlock.props.children[0].props.children.props.children, "Demo workspace");
  assert.equal(workspaceBlock.props.children[1].props.children, "standard · commits: manual");
  assert.equal(stagesBlock.props.children[0].props.children.props.children, "Stages");
});

test("TUI performs an initial load and refreshes after session.updated with debounce", async () => {
  const calls = [];
  const handlers = new Map();
  const api = {
    state: { path: { worktree: makeRoot() } },
    route: { current: { name: "session", params: { sessionID: "oc-1" } } },
    slots: { register: () => () => {} },
    event: { on: (name, callback) => { handlers.set(name, callback); return () => {}; } },
    lifecycle: { onDispose: () => () => {} },
    stagesSnapshotProvider: async ({ sessionId }) => {
      calls.push(sessionId);
      return { ok: true, data: { workspace: { id: "000001", title: "Demo", status: "in_progress" }, stages: [], currentStage: null } };
    },
  };
  try {
    await tuiModule.tui(api);
    assert.deepEqual(calls, ["oc-1"]);
    handlers.get("session.updated")({ sessionID: "oc-1" });
    handlers.get("session.updated")({ properties: { info: { id: "oc-1" } } });
    handlers.get("session.updated")({ type: "session.updated", data: { sessionID: "oc-1" } });
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual(calls, ["oc-1", "oc-1"]);
  } finally { removeRoot(api.state.path.worktree); }
});

test("TUI refreshes immediately after a work-context tool completes", async () => {
  const calls = [];
  let attentionRefreshes = 0;
  const handlers = new Map();
  const api = {
    state: { path: { worktree: makeRoot() } },
    route: { current: { name: "session", params: { sessionID: "oc-1" } } },
    slots: { register: () => () => {} },
    event: { on: (name, callback) => { handlers.set(name, callback); return () => {}; } },
    lifecycle: { onDispose: () => () => {} },
    workContextAttention: { refresh: async () => { attentionRefreshes += 1; } },
    stagesSnapshotProvider: async ({ sessionId }) => {
      calls.push(sessionId);
      return { ok: true, data: { workspace: { id: "000001" }, stages: [], currentStage: null } };
    },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0 });
    handlers.get("message.part.updated")({ type: "message.part.updated", properties: { part: {
      type: "tool", tool: "work_context_add_stage", sessionID: "oc-1", state: { status: "completed" },
    } } });
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual(calls, ["oc-1", "oc-1"]);
    assert.equal(attentionRefreshes, 1);
  } finally { removeRoot(api.state.path.worktree); }
});

test("TUI defers snapshot and attention refresh while a work-context tool is active", async () => {
  const calls = [];
  let attentionRefreshes = 0;
  const handlers = new Map();
  const root = makeRoot();
  const api = {
    state: { path: { worktree: root } },
    route: { current: { name: "session", params: { sessionID: "oc-active-tool" } } },
    slots: { register: () => () => {} },
    event: { on: (name, callback) => { handlers.set(name, callback); return () => {}; } },
    lifecycle: { onDispose: () => () => {} },
    workContextAttention: { refresh: async () => { attentionRefreshes += 1; } },
    stagesSnapshotProvider: async ({ sessionId }) => {
      calls.push(sessionId);
      return { ok: true, data: { workspace: { id: "000001" }, stages: [], currentStage: null } };
    },
  };
  let cleanup;
  try {
    cleanup = await tuiModule.tui(api, { pollMs: 20, debounceMs: 10 });
    const toolEvent = (sessionID, callID, status) => ({ type: "message.part.updated", properties: { part: {
      type: "tool", tool: "work_context_complete_current", sessionID, callID, state: { status },
    } } });
    handlers.get("message.part.updated")(toolEvent("oc-active-tool", "call-a", "running"));
    handlers.get("message.part.updated")(toolEvent("oc-active-tool", "call-b", "running"));
    handlers.get("message.part.updated")(toolEvent("oc-other-tool", "call-c", "running"));
    handlers.get("session.updated")({ properties: { info: { id: "oc-active-tool" } } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(calls, ["oc-active-tool"]);
    assert.equal(attentionRefreshes, 0);

    handlers.get("message.part.updated")(toolEvent("oc-active-tool", "call-a", "completed"));
    handlers.get("message.part.updated")(toolEvent("oc-active-tool", "call-b", "completed"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(calls, ["oc-active-tool"]);
    assert.equal(attentionRefreshes, 0);

    handlers.get("message.part.updated")(toolEvent("oc-other-tool", "call-c", "completed"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls.filter((sessionId) => sessionId === "oc-active-tool").length, 2);
    assert.equal(calls.filter((sessionId) => sessionId === "oc-other-tool").length, 1);
    assert.equal(attentionRefreshes, 1);

    handlers.get("message.part.updated")({ type: "message.part.updated", properties: { part: {
      id: "part-d", type: "tool", tool: "work_context_complete_current", sessionID: "oc-active-tool", callID: "call-d", state: { status: "running" },
    } } });
    handlers.get("message.part.removed")({ type: "message.part.removed", properties: { sessionID: "oc-active-tool", messageID: "message-d", partID: "part-d" } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls.filter((sessionId) => sessionId === "oc-active-tool").length, 3);
  } finally { cleanup?.(); removeRoot(root); }
});

test("TUI live update reads a newly added stage from the real tool event shape", async () => {
  const root = makeRoot();
  const context = WorkContext.open(root, { actor: "test" });
  context.createWorkspace("Event workspace", { workspace: "999977", sessionId: "oc-1" });
  const handlers = new Map();
  const snapshots = [];
  const api = {
    state: { path: { worktree: root } },
    route: { current: { name: "session", params: { sessionID: "oc-1" } } },
    slots: { register: () => "work-context-stages" },
    event: { on: (name, callback) => { handlers.set(name, callback); return () => {}; } },
    lifecycle: { onDispose: () => () => {} },
    stagesSnapshotProvider: async (input) => {
      const result = readStagesSnapshot(input);
      snapshots.push(result);
      return result;
    },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0, debounceMs: 1 });
    context.addStage("999977", "Added by tool");
    handlers.get("message.part.updated")({
      type: "message.part.updated",
      properties: {
        sessionID: "oc-1",
        part: { type: "tool", tool: "work_context_add_stage", state: { status: "completed" } },
      },
    });
    const deadline = Date.now() + 1000;
    while (snapshots.at(-1).data.stages.at(-1).title !== "Added by tool" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(snapshots.at(-1).data.stages.at(-1).title, "Added by tool");
  } finally { removeRoot(root); }
});

test("TUI refreshes when canonical work-context storage changes", async () => {
  const root = makeRoot();
  const context = WorkContext.open(root, { actor: "test" });
  context.createWorkspace("Watched workspace", { workspace: "999979", sessionId: "oc-1" });
  let reads = 0;
  let attentionRefreshes = 0;
  const api = {
    state: { path: { worktree: root } },
    route: { current: { name: "session", params: { sessionID: "oc-1" } } },
    slots: { register: () => () => {} },
    event: { on: () => () => {} },
    lifecycle: { onDispose: () => () => {} },
    workContextAttention: { refresh: async () => { attentionRefreshes += 1; } },
    stagesSnapshotProvider: async () => {
      reads += 1;
      return { ok: true, data: { workspace: { id: "999979" }, stages: [], currentStage: null } };
    },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0 });
    context.addStage("999979", "Watched stage");
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(reads >= 2, true);
    assert.equal(attentionRefreshes >= 1, true);
  } finally { removeRoot(root); }
});

test("sidebar content resolves the session ID from host slot props or route", () => {
  const api = { route: { current: { params: { sessionID: "oc-route" } } } };
  assert.equal(sessionIdForSlot(api, "oc-initial", {}, { session_id: "oc-slot" }), "oc-slot");
  assert.equal(sessionIdForSlot(api, "oc-initial", { sessionID: "oc-context" }), "oc-context");
  assert.equal(sessionIdForSlot(api, "oc-initial"), "oc-route");
});

test("TUI waits for a late worktree path and does not initialize storage before it exists", async () => {
  const root = makeRoot();
  let dispose;
  let slot;
  let worktree = "";
  const api = {
    state: { ready: false, path: { worktree } },
    client: { location: { get: async () => ({ data: { directory: root } }) } },
    lifecycle: { signal: new AbortController().signal, onDispose: (fn) => { dispose = fn; } },
     slots: { register: (plugin) => { slot = plugin.slots.sidebar_content; return () => {}; } },
    stagesSnapshotProvider: async () => ({ ok: true, data: { workspace: null, stages: [] } }),
  };
  try {
    await tuiModule.tui(api, { timeoutMs: 100, pollMs: 1 });
    assert.equal(typeof slot, "function");
    assert.equal(dispose instanceof Function, true);
  } finally { dispose?.(); removeRoot(root); }
});

test("TUI resolves the location directory when OpenCode reports the non-Git root sentinel", async () => {
  const root = makeRoot();
  let locationCalls = 0;
  try {
    const resolved = await resolveProjectRoot({
      state: { path: { worktree: "/" } },
      slots: { register: () => {} },
      client: { location: { get: async () => {
        locationCalls += 1;
        return { data: { directory: root } };
      } } },
    }, { timeoutMs: 20, pollMs: 1 });
    assert.equal(resolved, root);
    assert.equal(locationCalls, 1);
  } finally { removeRoot(root); }
});

test("TUI supports nested location project directories for non-Git projects", async () => {
  const root = makeRoot();
  try {
    const resolved = await resolveProjectRoot({
      state: { path: { worktree: "/" } },
      slots: { register: () => {} },
      client: { location: { get: async () => ({ data: { project: { directory: root } } }) } },
    }, { timeoutMs: 20, pollMs: 1 });
    assert.equal(resolved, root);
  } finally { removeRoot(root); }
});

test("TUI ignores root sentinels in both host path fields", async () => {
  const root = makeRoot();
  try {
    const resolved = await resolveProjectRoot({
      state: { path: { worktree: "/", directory: "/" } },
      client: { location: { get: async () => ({ data: { directory: root } }) } },
    }, { timeoutMs: 20, pollMs: 1 });
    assert.equal(resolved, root);
  } finally { removeRoot(root); }
});

test("TUI times out safely when non-Git location data is unavailable", async () => {
  let locationCalls = 0;
  const resolved = await resolveProjectRoot({
    state: { path: { worktree: "/" } },
    slots: { register: () => {} },
    client: { location: { get: async () => {
      locationCalls += 1;
      return { data: {} };
    } } },
  }, { timeoutMs: 10, pollMs: 1 });
  assert.equal(resolved, null);
  assert.equal(locationCalls >= 1, true);
});

test("TUI bounds a hanging non-Git location request by its timeout", async () => {
  const started = Date.now();
  const resolved = await resolveProjectRoot({
    state: { path: { worktree: "/" } },
    client: { location: { get: async () => new Promise(() => {}) } },
  }, { timeoutMs: 10, pollMs: 1 });
  assert.equal(resolved, null);
  assert.equal(Date.now() - started < 100, true);
});

test("TUI resolves a non-Git location directory that becomes available late", async () => {
  const root = makeRoot();
  let locationCalls = 0;
  try {
    const resolved = await resolveProjectRoot({
      state: { path: { worktree: "/" } },
      slots: { register: () => {} },
      client: { location: { get: async () => {
        locationCalls += 1;
        return locationCalls < 3 ? { data: {} } : { data: { directory: root } };
      } } },
    }, { timeoutMs: 20, pollMs: 1 });
    assert.equal(resolved, root);
    assert.equal(locationCalls, 3);
  } finally { removeRoot(root); }
});

test("TUI uses a real worktree without requesting location", async () => {
  const root = makeRoot();
  try {
    const resolved = await resolveProjectRoot({
      state: { path: { worktree: root } },
      slots: { register: () => {} },
      client: { location: { get: async () => { throw new Error("location should not be requested"); } } },
    });
    assert.equal(resolved, root);
  } finally { removeRoot(root); }
});

test("TUI supports hosts that provide only a project directory", async () => {
  const root = makeRoot();
  try {
    const resolved = await resolveProjectRoot({ state: { path: { directory: root } } });
    assert.equal(resolved, root);
  } finally { removeRoot(root); }
});

test("TUI sidebar reads a workspace from the non-Git location directory", async () => {
  const root = makeRoot();
  const context = WorkContext.open(root, { actor: "test" });
  context.createWorkspace("Non-Git workspace", { workspace: "999968", sessionId: "oc-non-git" });
  context.addStage("999968", "Target stage");
  context.startSession("999968", "02", { sessionId: "wc-target", opencodeSessionId: "oc-target" });
  let snapshotRoot;
  let dispose;
  let slot;
  const navigated = [];
  const api = {
    state: { path: { worktree: "/" } },
    route: { current: { name: "session", params: { sessionID: "oc-non-git" } }, navigate: (...args) => navigated.push(args) },
    slots: { register: (plugin) => { slot = plugin.slots.sidebar_content; return () => {}; } },
    client: { location: { get: async () => ({ data: { directory: root } }) } },
    lifecycle: { onDispose: (callback) => { dispose = callback; return () => {}; } },
    stagesSnapshotProvider: async ({ projectRoot, sessionId }) => {
      snapshotRoot = projectRoot;
      return readStagesSnapshot({ projectRoot, sessionId });
    },
  };
  try {
    await tuiModule.tui(api, { pollMs: 0, runtime: { jsx: (type, props) => ({ type, props }) } });
    assert.equal(snapshotRoot, root);
    const sidebar = slot({}, { session_id: "oc-non-git" });
    assert.match(renderedText(sidebar), /Non-Git workspace/);
    await sidebar.props.children.props.children()[3].props.onMouseDown({ button: 0 });
    assert.deepEqual(navigated, [["session", { sessionID: "oc-target" }]]);
  } finally {
    dispose?.();
    removeRoot(root);
  }
});

test("sidebar content is mounted under a host-owned root", async () => {
  const root = makeRoot();
  let slot;
  const api = {
    state: { path: { worktree: root } },
     slots: { register: (plugin) => { slot = plugin.slots.sidebar_content; return () => {}; } },
    lifecycle: { onDispose: () => () => {} },
    stagesSnapshotProvider: async () => ({ ok: true, data: { workspace: { id: "000001", status: "in_progress" }, stages: [], currentStage: null } }),
  };
  try {
    await tuiModule.tui(api);
    assert.match(slot.toString(), /renderStagesSlot/);
  } finally { removeRoot(root); }
});

test("controller invalidates reactive slot reads after an asynchronous refresh", async () => {
  let resolve;
  const controller = createStagesTuiController({
    projectRoot: "/tmp/project",
    read: async () => new Promise((done) => { resolve = done; }),
  });
  const first = controller.load("oc-1");
  assert.equal(controller.resultFor("oc-1").loading, true);
  resolve({ ok: true, data: { workspace: { id: "000001" }, stages: [] } });
  await first;
  assert.equal(controller.resultFor("oc-1").data.workspace.id, "000001");
  controller.dispose();
});

test("controller runs one bounded loader timer only while a visible stage is working", async () => {
  let listener;
  let working = true;
  let timerCallback;
  let starts = 0;
  let clears = 0;
  const attention = {
    subscribe: (callback) => { listener = callback; return () => {}; },
    activityForStage: () => working ? { count: 1, items: [] } : null,
  };
  const controller = createStagesTuiController({
    projectRoot: "/tmp/project",
    loaderMs: 80,
    loaderClock: {
      setInterval: (callback) => { starts += 1; timerCallback = callback; return 42; },
      clearInterval: (timer) => { assert.equal(timer, 42); clears += 1; },
    },
    attention,
    read: async () => ({ ok: true, data: {
      workspace: { id: "000001" },
      stages: [{ id: "01", status: "in_progress" }],
    } }),
  });
  await controller.load("oc-visible");
  controller.resultFor("oc-visible");
  assert.equal(starts, 1);
  const initial = controller.activityFrame();
  timerCallback();
  assert.notEqual(controller.activityFrame(), initial);
  listener();
  assert.equal(starts, 1);
  working = false;
  listener();
  assert.equal(clears, 1);
  assert.equal(controller.activityFrame(), "⠋");
  working = true;
  listener();
  assert.equal(starts, 2);
  controller.dispose();
  assert.equal(clears, 2);
});

test("package exports preserve server and TUI plugin entry points", async () => {
  const server = await import("opencode-work-context/plugin");
  const serverEntry = await import("opencode-work-context/server");
  const tui = await import("opencode-work-context/tui");
  const adapter = await import("opencode-work-context/adapter");
  const profilesTool = await import("opencode-work-context/tools/work_context_set_stage_profiles");
  const refreshProfilesTool = await import("opencode-work-context/tools/work_context_refresh_stage_profiles");
  const configureProfilesTool = await import("opencode-work-context/tools/work_context_configure_capability_profiles");
  const workspaceCommitModeTool = await import("opencode-work-context/tools/work_context_set_workspace_commit_mode");
  const stageCommitModeTool = await import("opencode-work-context/tools/work_context_set_stage_commit_mode");
  const effectiveCommitModeTool = await import("opencode-work-context/tools/work_context_read_effective_commit_mode");
  assert.equal(typeof server.default, "function");
  assert.equal(typeof serverEntry.default.server, "function");
  assert.equal(typeof tui.default.tui, "function");
  assert.equal(typeof adapter.contextFor, "function");
  assert.equal(typeof adapter.readStagesSnapshot, "function");
  assert.equal(typeof profilesTool.default.execute, "function");
  assert.equal(typeof refreshProfilesTool.default.execute, "function");
  assert.equal(typeof configureProfilesTool.default.execute, "function");
  assert.equal(typeof workspaceCommitModeTool.default.execute, "function");
  assert.equal(typeof stageCommitModeTool.default.execute, "function");
  assert.equal(typeof effectiveCommitModeTool.default.execute, "function");
  assert.equal(packageManifest.exports["./plugin"], "./plugin/work-context.js");
  assert.equal(packageManifest.exports["./server"], "./plugin/server.js");
  assert.equal(packageManifest.exports["./tui"], "./plugin/tui.js");
  assert.equal(fs.readFileSync(new URL("../plugin/stages-tui.js", import.meta.url), "utf8").includes("work_context_"), false);
});

test("TUI loader is outside the server plugin autoscan path", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../.opencode/tui.json", import.meta.url), "utf8"));
  assert.deepEqual(config.plugin, ["./tui-plugins/work-context-stages.js"]);
  assert.equal(fs.existsSync(new URL("../.opencode/tui-plugins/work-context-stages.js", import.meta.url)), true);
  assert.equal(fs.existsSync(new URL("../.opencode/plugins/work-context-stages.js", import.meta.url)), false);
  assert.match(fs.readFileSync(new URL("../.opencode/tui-plugins/work-context-stages.js", import.meta.url), "utf8"), /plugin\/tui\.js/);
});

test("server plugin remains usable without TUI APIs", async () => {
  const server = (await import("../plugin/work-context.js")).default;
  const hooks = await server({ client: { session: { get: async () => ({ data: {} }) } }, directory: "/tmp/project", worktree: "/tmp/project" });
  assert.deepEqual(Object.keys(hooks).sort(), ["dispose", "experimental.chat.system.transform", "tool", "tool.execute.after"]);
  await hooks.dispose();
});

test("debounce keeps refreshes for different sessions independent", async () => {
  const calls = [];
  const controller = createStagesTuiController({
    projectRoot: "/tmp/project",
    debounceMs: 100,
    read: async ({ sessionId }) => { calls.push(sessionId); return { ok: true, data: { workspace: null, stages: [] } }; },
  });
  controller.scheduleRefresh("oc-1");
  controller.scheduleRefresh("oc-2");
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.deepEqual(calls.sort(), ["oc-1", "oc-2"]);
  controller.dispose();
});

test("controller ignores stale reads and keeps the last successful snapshot on error", async () => {
  const pending = [];
  const controller = createStagesTuiController({
    projectRoot: "/tmp/project",
    read: async () => new Promise((resolve) => pending.push(resolve)),
  });
  const first = controller.load("oc-1");
  const second = controller.load("oc-1");
  pending[0]({ ok: true, data: { workspace: { id: "old" }, stages: [] } });
  await first;
  assert.equal(controller.resultFor("oc-1").loading, true);
  pending[1]({ ok: true, data: { workspace: { id: "new" }, stages: [] } });
  await second;
  assert.equal(controller.resultFor("oc-1").data.workspace.id, "new");

  const failing = createStagesTuiController({
    projectRoot: "/tmp/project",
    read: async () => ({ ok: false, error: { code: "STORAGE_ERROR" } }),
  });
  await failing.load("oc-1");
  assert.equal(failing.resultFor("oc-1").ok, false);
  failing.dispose();
  controller.dispose();
});

test("controller exposes stale marker after a failed refresh and disposes timers", async () => {
  let attempt = 0;
  let reads = 0;
  const controller = createStagesTuiController({
    projectRoot: "/tmp/project",
    read: async () => {
      reads += 1;
      attempt += 1;
      return attempt === 1
        ? { ok: true, data: { workspace: { id: "000001", title: "Demo", status: "in_progress" }, stages: [] } }
        : { ok: false, error: { code: "STORAGE_ERROR" } };
    },
  });
  await controller.load("oc-1");
  controller.scheduleRefresh("oc-1");
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.match(renderStagesPanel(controller.resultFor("oc-1")), /stale: STORAGE_ERROR/);
  controller.scheduleRefresh("oc-1");
  controller.dispose();
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(reads, 2);
});

test("controller polls stage storage when a lifecycle mutation emits no session event", async () => {
  let snapshot = { ok: true, data: { workspace: { id: "000001" }, stages: [{ id: "08" }], currentStage: "08" } };
  const controller = createStagesTuiController({
    projectRoot: "/tmp/project",
    pollMs: 10,
    debounceMs: 1,
    read: async () => snapshot,
  });
  try {
    await controller.load("oc-1");
    assert.equal(controller.resultFor("oc-1").data.stages.length, 1);
    snapshot = { ...snapshot, data: { ...snapshot.data, stages: [{ id: "08" }, { id: "09" }] } };
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(controller.resultFor("oc-1").data.stages.length, 2);
  } finally { controller.dispose(); }
});

test("TUI cleanup releases subscriptions and slot registration once", async () => {
  let dispose;
  let unsubscribed = 0;
  let unregistered = 0;
  const handlers = new Map();
  const barriers = [];
  const api = {
    state: { path: { worktree: makeRoot() } },
    slots: { register: () => () => { unregistered += 1; } },
    event: { on: (name, callback) => { handlers.set(name, callback); return { dispose: () => { unsubscribed += 1; } }; } },
    lifecycle: { onDispose: (callback) => { dispose = callback; } },
    workContextAttention: { setBlocked: (value) => { barriers.push(value); } },
    stagesSnapshotProvider: async () => ({ ok: true, data: { workspace: null, stages: [] } }),
  };
  try {
    await tuiModule.tui(api);
    handlers.get("message.part.updated")({ type: "message.part.updated", properties: { part: {
      id: "cleanup-part", type: "tool", tool: "work_context_complete_current", sessionID: "cleanup-session", callID: "cleanup-call", state: { status: "running" },
    } } });
    dispose();
    dispose();
    assert.equal(unsubscribed, 5);
    assert.equal(unregistered, 1);
    assert.deepEqual(barriers, [true, false]);
  } finally { removeRoot(api.state.path.worktree); }
});

test("reinitializing the TUI on one host does not duplicate the stages slot", async () => {
  let registrations = 0;
  const root = makeRoot();
  const api = {
    state: { path: { worktree: root } },
    slots: { register: () => { registrations += 1; return "stages-slot"; } },
    lifecycle: { onDispose: () => () => {} },
    stagesSnapshotProvider: async () => ({ ok: true, data: { workspace: null, stages: [] } }),
  };
  try {
    await tuiModule.tui(api, { pollMs: 0 });
    await tuiModule.tui(api, { pollMs: 0 });
    assert.equal(registrations, 1);
  } finally { removeRoot(root); }
});

test("nested TUI loaders keep one stages slot through the stable plugin ID", async () => {
  const registrations = [];
  const root = makeRoot();
  const api = {
    state: { path: { worktree: root } },
    slots: { register: (plugin) => { registrations.push(plugin.slots.sidebar_content); return () => {}; } },
    lifecycle: { onDispose: () => () => {} },
    stagesSnapshotProvider: async () => ({ ok: true, data: { workspace: null, stages: [] } }),
  };
  try {
    // OpenCode 1.18.25 walks nested .opencode/tui.json files and keeps the
    // first module for a plugin ID. The local aggregate is discovered first.
    const loadedById = new Map();
    for (const plugin of [realTuiLoader, tuiModule]) {
      if (!loadedById.has(plugin.id)) loadedById.set(plugin.id, plugin);
    }
    assert.equal(realTuiLoader.id, "work-context-stages");
    assert.equal(loadedById.size, 1);
    for (const plugin of loadedById.values()) await plugin.tui(api, { pollMs: 0 });
    assert.equal(registrations.length, 1);
  } finally { removeRoot(root); }
});

test("work-context modal filtering keeps matching stages and workspaces", () => {
  const filtered = filterWorkspaces([
    { id: "000001", title: "Alpha", status: "in_progress", stages: [{ id: "01", title: "Build", description: "Read model" }] },
    { id: "000002", title: "Beta", status: "planned", stages: [{ id: "01", title: "Plan", description: "Scope" }] },
  ], "read model");
  assert.deepEqual(filtered.map((workspace) => workspace.id), ["000001"]);
  assert.deepEqual(filtered[0].stages.map((stage) => stage.id), ["01"]);
});

test("work-context modal controller bounds workspace and stage navigation", async () => {
  let closed = 0;
  const controller = createWorkContextModalController({
    projectRoot: "/tmp/project",
    read: async () => ({ ok: true, data: { schema: 1, currentWorkspace: "000001", workspaces: [
      { id: "000001", title: "First", status: "in_progress", stages: [{ id: "01", title: "One" }], sessions: [] },
      { id: "000002", title: "Second", status: "planned", stages: [{ id: "01", title: "Two" }], sessions: [] },
    ] } }),
    onClose: () => { closed += 1; },
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.handleKey({ key: "ArrowUp" });
    assert.equal(controller.selectedWorkspace().id, "000001");
    controller.handleKey({ key: "ArrowDown" });
    controller.handleKey({ key: "ArrowDown" });
    assert.equal(controller.selectedWorkspace().id, "000002");
    controller.handleKey({ key: "ArrowRight" });
    assert.equal(controller.selectedStage().id, "01");
    controller.handleKey({ name: "escape" });
    assert.equal(closed, 1);
  } finally { controller.dispose(); }
});

test("work-context modal renderer exposes empty, filter, and navigation state", async () => {
  const controller = createWorkContextModalController({ read: async () => ({ ok: true, data: { workspaces: [], currentWorkspace: null } }) });
  const runtime = { jsx: (type, props) => ({ type, props }) };
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const element = renderWorkContextModal(controller, {}, runtime);
    const children = element.props.children();
    assert.equal(children.some((item) => item.props?.children === "No workspaces found."), true);
    assert.equal(children.some((item) => item.props?.children?.some?.((child) => String(child.props?.children).includes("type to filter"))), true);
  } finally { controller.dispose(); }
});

test("work-context modal details render one capability recommendation without changing stage order", async () => {
  const controller = createWorkContextModalController({ read: async () => ({ ok: true, data: { workspaces: [
    { id: "000001", title: "Profiles", status: "in_progress", stages: [{ id: "01", title: "Implementation", description: "Build it", status: "planned", execution_profile: "implementation", execution_depth: "standard", recommended_model: "Terra", review_profile: "review" }], sessions: [] },
  ], currentWorkspace: "000001" } }) });
  const runtime = { jsx: (type, props) => ({ type, props }) };
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.handleKey({ key: "Enter" });
    const output = renderedText(renderWorkContextModal(controller, {}, runtime));
    assert.match(output, /Implementation/);
    assert.match(output, /Implementation · Standard · Terra/);
    assert.doesNotMatch(output, /review review|Execution:/);
  } finally { controller.dispose(); }
});

test("work-context modal constrains workspace and stage lists independently", async () => {
  const controller = createWorkContextModalController({ read: async () => ({ ok: true, data: { workspaces: [
    { id: "000001", title: "Long workspace title", status: "in_progress", stages: [{ id: "01", title: "Planning" }], sessions: [] },
  ], currentWorkspace: "000001" } }) });
  const runtime = { jsx: (type, props) => ({ type, props }) };
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const children = renderWorkContextModal(controller, {}, runtime, { maxListHeight: 18 }).props.children();
    const columns = children.find((item) => item.props?.children?.some?.((child) => child.props?.children?.[0]?.props?.children === "Workspaces"));
    const [workspaceColumn, stageColumn] = columns.props.children;
    assert.equal(workspaceColumn.props.width, "40%");
    assert.equal(workspaceColumn.props.children[1].type, "scrollbox");
    assert.equal(workspaceColumn.props.children[1].props.maxHeight, 18);
    assert.equal(stageColumn.props.children[1].type, "scrollbox");
    assert.equal(stageColumn.props.children[1].props.maxHeight, 18);
  } finally { controller.dispose(); }
});

test("modal prepares canonical commands and normalizes stage identifiers", () => {
  assert.deepEqual(prepareWorkContextCommand("list", "000004"), { ok: true, command: "/wc workspace list 000004" });
  assert.deepEqual(prepareWorkContextCommand("resume", "000004", "7"), { ok: true, command: "/wc resume 000004 07" });
  assert.deepEqual(prepareWorkContextCommand("handoff", "000004", "02"), { ok: true, command: "/wc stage handoff 000004 02" });
  assert.deepEqual(prepareWorkContextCommand("finish", "000004", "02"), { ok: true, command: "/wc stage finish 000004 02" });
  assert.deepEqual(prepareWorkContextCommand("resume", "4", "2"), { ok: true, command: "/wc resume 000004 02" });
  assert.equal(prepareWorkContextCommand("finish", "000004", "0").error.code, "INVALID_ARGUMENT");
});

test("action modal builds canonical commands and safely quotes user input", () => {
  assert.deepEqual(buildWorkContextActionCommand("create", { value: "New workspace" }), { ok: true, command: "/wc create \"New workspace\"" });
  assert.deepEqual(buildWorkContextActionCommand("stage.add", { workspace: "000004", value: "Build", prompt: "Implement \"carefully\"" }), { ok: true, command: "/wc stage add 000004 \"Build\" \"Implement \\\"carefully\\\"\"" });
  assert.deepEqual(buildWorkContextActionCommand("stage.finish", { workspace: "000004", stage: "2" }), { ok: true, command: "/wc stage finish 000004 02" });
  assert.deepEqual(buildWorkContextActionCommand("stage.finish", { workspace: "4", stage: "2" }), { ok: true, command: "/wc stage finish 000004 02" });
  assert.deepEqual(buildWorkContextActionCommand("stage.reopen", { workspace: "4", stage: "2", value: "Restore incomplete work" }), { ok: true, command: "/wc stage reopen 000004 02 \"Restore incomplete work\"" });
  assert.deepEqual(buildWorkContextActionCommand("stage.restore", { workspace: "4", stage: "2", value: "Restore archive" }), { ok: true, command: "/wc stage restore 000004 02 \"Restore archive\"" });
  assert.deepEqual(buildWorkContextActionCommand("workspace.reopen", { workspace: "4", value: "Resume workspace" }), { ok: true, command: "/wc workspace reopen 000004 \"Resume workspace\"" });
  assert.deepEqual(buildWorkContextActionCommand("stage.update-result", { workspace: "000004", stage: "2", value: "Translated result" }), { ok: true, command: "/wc stage update-result 000004 02 \"Translated result\"" });
  assert.equal(buildWorkContextActionCommand("stage.rename", { workspace: "000004", stage: "02" }).error.code, "INVALID_ARGUMENT");
});

test("action modal appends through the public TUI endpoint without submitting", async () => {
  const calls = [];
  const api = { state: { path: { directory: "/tmp/project" } }, client: { tui: { appendPrompt: async (...args) => calls.push(args) } } };
  assert.deepEqual(await appendPromptCommand(api, "/wc list"), { ok: true, command: "/wc list", submitted: false });
  assert.deepEqual(calls, [[{ directory: "/tmp/project", text: "/wc list" }, { throwOnError: true }]]);
});

test("action modal uses the resolved project root instead of stale host paths", async () => {
  const calls = [];
  const api = withProjectRoot({
    state: { path: { directory: "/", worktree: "/" } },
    client: { tui: { appendPrompt: async (...args) => calls.push(args) } },
  }, "/tmp/resolved-project");
  await appendPromptCommand(api, "/wc list");
  assert.deepEqual(calls, [[{ directory: "/tmp/resolved-project", text: "/wc list" }, { throwOnError: true }]]);
});

test("action modal uses native dialogs to prepare an add-stage command", async () => {
  let current;
  let cleared = 0;
  const appended = [];
  const api = {
    state: { path: { worktree: "/tmp/project" } },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      DialogPrompt: (props) => ({ type: "prompt", props }),
      dialog: { replace: (render) => { current = render(); }, clear: () => { cleared += 1; }, setSize: () => {} },
      toast: () => {},
    },
    client: { tui: { appendPrompt: async ({ text }) => appended.push(text) } },
  };
  const flow = createWorkContextActionFlow(api, { read: async () => ({ ok: true, data: { workspaces: [
    { id: "000004", title: "Demo", status: "in_progress", stages: [] },
  ] } }) });
  flow.open();
  assert.equal(current.type, "select");
  assert.equal(current.props.options, WORK_CONTEXT_ACTIONS);
  current.props.onSelect(current.props.options.find((option) => option.value === "stage.add"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  current.props.onSelect(current.props.options[0]);
  current.props.onConfirm("Build UI");
  current.props.onConfirm("Use native dialogs");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(appended, ["/wc stage add 000004 \"Build UI\" \"Use native dialogs\""]);
  assert.equal(cleared, 1);
});

test("Work Context command center exposes the stage switcher shortcut", () => {
  let current;
  let opened = 0;
  const api = {
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      dialog: { replace: (render) => { current = render(); }, setSize: () => {} },
    },
  };
  const flow = createWorkContextActionFlow(api, {
    openStage: () => { opened += 1; },
  });
  flow.open();
  const switchStage = current.props.options.find((option) => option.value === "switch.stage");
  assert.equal(switchStage.category, "Navigation");
  assert.equal(switchStage.footer, "ctrl+x s");
  current.props.onSelect(switchStage);
  assert.equal(opened, 1);
});

test("session switcher ranks the current session, deduplicates native IDs, and supports legacy direct IDs", () => {
  const entries = [
    { workspace: { id: "000002", title: "Second" }, session: { opencode_session_id: "oc-duplicate", state: "handed_off", ordinal: 2 } },
    { workspace: { id: "000001", title: "First" }, session: { opencode_session_id: "oc-duplicate", state: "active", ordinal: 1 } },
    { workspace: { id: "000001", title: "First" }, session: { opencode_session_id: "oc-current", state: "closed", ordinal: 1 } },
    { workspace: { id: "000001", title: "First" }, session: { session_id: "oc-legacy", state: "active", ordinal: 3 } },
    { workspace: { id: "000001", title: "First" }, session: { session_id: "internal-only", opencode_session_id: null, state: "active", ordinal: 4 } },
    { workspace: { id: "000001", title: "First" }, session: { state: "active", ordinal: 5 } },
  ];
  const sorted = sortSessionSwitcherEntries(entries, "oc-current");
  assert.deepEqual(sorted.map(({ session }) => session.opencode_session_id || session.session_id), ["oc-current", "oc-legacy", "oc-duplicate"]);
  assert.equal(selectSession(entries, "oc-current").opencode_session_id, "oc-current");
});

test("session switcher keeps current first and ranks unread native sessions ahead of ordinary lifecycle peers", () => {
  const entries = [
    { workspace: { id: "000001" }, session: { opencode_session_id: "oc-active", state: "active" } },
    { workspace: { id: "000001" }, session: { opencode_session_id: "oc-attention", state: "closed" } },
    { workspace: { id: "000001" }, session: { opencode_session_id: "oc-current", state: "closed" } },
  ];
  const sorted = sortSessionSwitcherEntries(entries, "oc-current", (id) => id === "oc-attention" ? { reason: "question" } : null);
  assert.deepEqual(sorted.map(({ session }) => session.opencode_session_id), ["oc-current", "oc-attention", "oc-active"]);
});

test("session switcher navigates read-only and reports host failures", () => {
  const navigated = [];
  const api = { route: { navigate: (...args) => navigated.push(args) }, ui: { dialog: { clear: () => {} } } };
  assert.deepEqual(switchToSession(api, { session_id: "internal", opencode_session_id: "oc-session" }), { ok: true, data: { opencode_session_id: "oc-session", created: false, navigated: true } });
  assert.deepEqual(switchToSession(api, { session_id: "oc-legacy" }), { ok: true, data: { opencode_session_id: "oc-legacy", created: false, navigated: true } });
  assert.deepEqual(navigated, [["session", { sessionID: "oc-session" }], ["session", { sessionID: "oc-legacy" }]]);
  assert.equal(switchToSession(api, {}).error.code, "SESSION_OPENCODE_ID_MISSING");
  assert.equal(switchToSession({}, { opencode_session_id: "oc-session" }).error.code, "SESSION_SWITCH_UNAVAILABLE");
});

test("navigation acknowledges only the observed event after success and preserves newer or failed attention", () => {
  let attention = { eventKey: "old", reason: "question" };
  const acknowledged = [];
  const api = {
    workContextAttention: {
      attentionFor: () => attention,
      acknowledge: (id, key) => { acknowledged.push([id, key]); return attention?.eventKey === key; },
    },
    route: { navigate: () => { attention = { eventKey: "new", reason: "permission" }; } },
    ui: { dialog: { clear: () => {} } },
  };
  assert.equal(switchToSession(api, { opencode_session_id: "oc-race" }).ok, true);
  assert.deepEqual(acknowledged, [["oc-race", "old"]]);
  assert.equal(attention.eventKey, "new");

  acknowledged.length = 0;
  api.route.navigate = () => { throw new Error("navigation failed"); };
  assert.equal(switchToSession(api, { opencode_session_id: "oc-race" }).ok, false);
  assert.deepEqual(acknowledged, []);
});

test("session switcher renders a color-independent attention marker and controlled reason", async () => {
  let current;
  const api = {
    workContextAttention: { attentionFor: (id) => id === "oc-unread" ? { eventKey: "q-1", reason: "question" } : null },
    route: { current: { params: {} }, navigate: () => {} },
    ui: { DialogSelect: (props) => ({ props }), dialog: { replace: (render) => { current = render(); }, setSize: () => {} }, toast: () => {} },
  };
  const flow = createSessionSwitcherFlow(api, { read: async () => ({ ok: true, data: { workspaces: [{ id: "000001", title: "Demo", sessions: [
    { stage: "01", ordinal: 1, session_id: "internal", opencode_session_id: "oc-unread", state: "active" },
  ] }] } }) });
  await flow.open();
  assert.match(current.props.options[0].title, /^\[\? question\]/);
  assert.match(current.props.options[0].description, /needs attention: question/);
});

test("session switcher exposes current and legacy historical sessions as searchable options", async () => {
  let current;
  const toasts = [];
  const api = {
    route: { current: { params: { sessionID: "oc-current" } }, navigate: () => {} },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      dialog: { replace: (render) => { current = render(); }, clear: () => {}, setSize: () => {} },
      toast: (toast) => toasts.push(toast),
    },
  };
  const flow = createSessionSwitcherFlow(api, { read: async () => ({ ok: true, data: { workspaces: [{ id: "000008", title: "Sessions", sessions: [
    { stage: "02", ordinal: 1, session_id: "internal-current", opencode_session_id: "oc-current", state: "active", summary: "Current" },
    { stage: "01", ordinal: 2, session_id: "internal-closed", state: "closed", summary: "Historical" },
  ] }] } }) });
  await flow.open();
  assert.equal(current.props.title, "Switch session");
  assert.equal(current.props.options[0].category, "Current");
  assert.equal(current.props.options[1].category, "Closed");
  assert.equal(current.props.options[1].footer, "internal-closed");
  current.props.onSelect(current.props.options[0]);
  assert.deepEqual(toasts.at(-1), { message: "Session opened", variant: "success" });
});

test("browse workspaces opens a searchable read-only stage list before actions", async () => {
  let current;
  const appended = [];
  const api = {
    state: { path: { worktree: "/tmp/project" } },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      DialogPrompt: (props) => ({ type: "prompt", props }),
      dialog: { replace: (render) => { current = render(); }, clear: () => {}, setSize: () => {} },
      toast: () => {},
    },
    client: { tui: { appendPrompt: async ({ text }) => appended.push(text) } },
  };
  const flow = createWorkContextActionFlow(api, { read: async () => ({ ok: true, data: {
    currentWorkspace: "000006",
    workspaces: [
      { id: "000001", title: "Completed research", status: "completed", stages: [{ id: "01", title: "Plan", status: "completed" }] },
      { id: "000006", title: "Modal", status: "in_progress", stages: [{ id: "12", title: "Manual verification", status: "in_progress", current: true }] },
    ],
  } }) });
  flow.open();
  current.props.onSelect(current.props.options.find((option) => option.value === "list"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(current.props.title, "Workspaces");
  assert.match(current.props.options[0].category, /^000006/);
  assert.equal(current.props.options.some((option) => option.title.includes("Manual verification") && option.category.includes("Modal")), true);
  assert.deepEqual(appended, []);
  current.props.onSelect(current.props.options.find((option) => option.value.type === "stage" && option.value.stage.id === "12"));
  assert.match(current.props.title, /^000006\/12/);
  current.props.onSelect(current.props.options.find((option) => option.value === "stage.finish"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(appended, ["/wc stage finish 000006 12"]);
});

test("stage and session browsers provide searchable read-only projections", async () => {
  let current;
  const appended = [];
  const api = {
    state: { path: { worktree: "/tmp/project" } },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      DialogPrompt: (props) => ({ type: "prompt", props }),
      dialog: { replace: (render) => { current = render(); }, clear: () => {}, setSize: () => {} },
      toast: () => {},
    },
    client: { tui: { appendPrompt: async ({ text }) => appended.push(text) } },
  };
  const snapshot = { ok: true, data: { currentWorkspace: "000006", workspaces: [{
    id: "000006",
    title: "Modal",
    status: "in_progress",
    stages: [
      { id: "01", title: "Planning", status: "completed" },
      { id: "12", title: "Manual verification", status: "in_progress", current: true },
    ],
    sessions: [
      { workspace: "000006", stage: "12", ordinal: 1, session_id: "internal-active", opencode_session_id: "oc-current", summary: "Testing modal", state: "active", updated_at: "2026-09-01T12:00:00.000Z" },
      { workspace: "000006", stage: "01", ordinal: 1, session_id: "internal-closed", summary: "Planned work", state: "closed", updated_at: "2026-08-31T12:00:00.000Z" },
    ],
  }] } };
  const flow = createWorkContextActionFlow(api, { sessionId: "oc-current", read: async () => snapshot });

  flow.selectAction("browse.stages");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(current.props.title, "Stages");
  assert.equal(current.props.options[0].category, "Current");
  assert.match(current.props.options[0].title, /000006\/12.*Manual verification.*Modal/);
  current.props.onSelect(current.props.options[0]);
  assert.match(current.props.title, /^000006\/12/);
  assert.equal(current.props.options[0].title, "Back to stages");

  flow.selectAction("browse.sessions");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(current.props.title, "Sessions");
  assert.equal(current.props.options[0].category, "Current");
  assert.match(current.props.options[0].title, /000006 12\/01.*Testing modal/);
  current.props.onSelect(current.props.options.find((option) => option.value.session.state === "closed"));
  assert.equal(current.props.title, "000006 01/01");
  assert.equal(current.props.options.some((option) => option.title.includes("internal-closed") && option.disabled), true);
  assert.deepEqual(appended, []);
});

test("prompt insertion is explicit, never submits, and has a safe fallback", () => {
  const calls = [];
  const host = { ui: { prompt: { append: (command) => calls.push(command) } } };
  assert.deepEqual(insertPromptCommand(host, "/wc resume 000004 07"), { ok: true, command: "/wc resume 000004 07", submitted: false });
  assert.deepEqual(calls, ["/wc resume 000004 07"]);
  assert.equal(insertPromptCommand({}, "/wc stage finish 000004 02").error.code, "PROMPT_INSERT_UNAVAILABLE");
});

test("stage switcher opens the active existing OpenCode session without starting another", async () => {
  const navigated = [];
  let starts = 0;
  const api = {
    route: { navigate: (...args) => navigated.push(args) },
    ui: { dialog: { clear: () => {} } },
  };
  const stage = {
    id: "04",
    title: "Switcher",
    status: "in_progress",
    sessions: [
      { state: "handed_off", ordinal: 2, opencode_session_id: "oc-newer", updated_at: "2026-09-02T12:00:00.000Z" },
      { state: "active", ordinal: 1, opencode_session_id: "oc-active", updated_at: "2026-09-01T12:00:00.000Z" },
    ],
  };
  assert.equal(selectStageSession(stage.sessions).opencode_session_id, "oc-active");
  const result = await switchToStage(api, stage, { workspace: "000008", start: async () => { starts += 1; } });
  assert.equal(result.ok, true);
  assert.equal(result.data.created, false);
  assert.equal(starts, 0);
  assert.deepEqual(navigated, [["session", { sessionID: "oc-active" }]]);
});

test("stage and workspace switchers navigate legacy direct native session IDs", async () => {
  const navigated = [];
  const api = { route: { navigate: (...args) => navigated.push(args) }, ui: { dialog: { clear: () => {} } } };
  const legacy = { session_id: "oc-legacy", state: "active" };
  assert.equal(selectStageSession([legacy]), legacy);
  assert.equal((await switchToStage(api, { id: "01", status: "in_progress", sessions: [legacy] }, { workspace: "000008" })).ok, true);
  assert.equal(selectWorkspaceSession([legacy]), legacy);
  assert.equal(switchToWorkspace(api, { id: "000008", sessions: [legacy] }).ok, true);
  assert.deepEqual(navigated, [["session", { sessionID: "oc-legacy" }], ["session", { sessionID: "oc-legacy" }]]);
});

test("stage switcher exposes successful navigation history in a Recent section", async () => {
  let current;
  const navigated = [];
  const api = {
    route: { navigate: (...args) => navigated.push(args) },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      dialog: { replace: (render) => { current = render(); }, clear: () => {}, setSize: () => {} },
    },
  };
  const stage = (id, title, isCurrent = false) => ({
    id, title, status: "in_progress", current: isCurrent, blocked: false, blockers: [], sessions: [{ opencode_session_id: `oc-${id}` }],
  });
  const flow = createStageSwitcherFlow(api, {
    read: async () => ({ ok: true, data: {
      workspace: { id: "000008", title: "Recent stages", status: "in_progress" },
      currentStage: "01",
      stages: [stage("01", "Current", true), stage("02", "Earlier"), stage("03", "Another")],
    } }),
  });

  await flow.open();
  const target = current.props.options.find((option) => option.value.id === "02" && option.category !== "Recent");
  current.props.onSelect(target);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(recentStageIds(api, "000008"), ["01", "02"]);

  await flow.open();
  assert.equal(current.props.options[0].category, "Current");
  const recent = current.props.options.find((option) => option.category === "Recent");
  assert.equal(recent.value.id, "02");
  assert.equal(recent.title.includes("02. Earlier"), true);
  assert.deepEqual(navigated, [["session", { sessionID: "oc-02" }]]);
});

test("stage switcher keeps current first and puts attention before ordinary destinations", async () => {
  let current;
  const api = {
    workContextAttention: {
      attentionFor: (id) => id === "oc-03" ? { eventKey: "q-1", reason: "question" } : null,
      attentionForStage: (workspace, stage) => workspace === "000008" && stage === "03" ? { count: 1, reason: "question" } : null,
    },
    ui: { DialogSelect: (props) => ({ props }), dialog: { replace: (render) => { current = render(); }, setSize: () => {} }, toast: () => {} },
  };
  const stage = (id, title, isCurrent = false) => ({ id, title, status: "in_progress", current: isCurrent, sessions: [{ opencode_session_id: `oc-${id}` }] });
  const flow = createStageSwitcherFlow(api, { read: async () => ({ ok: true, data: {
    workspace: { id: "000008", title: "Attention", status: "in_progress" },
    currentStage: "01",
    stages: [stage("01", "Current", true), stage("02", "Ordinary"), stage("03", "Unread")],
  } }) });
  await flow.open();
  assert.deepEqual(current.props.options.slice(0, 2).map((option) => option.category), ["Current", "Needs attention"]);
  assert.match(current.props.options[1].title, /\[\? question\].*03\. Unread/);
  assert.match(current.props.options[1].description, /needs attention: question/);
});

test("stage switcher restores recent stages from project-local TUI state", () => {
  const root = makeRoot();
  try {
    const firstApi = { state: { path: { worktree: root } } };
    rememberRecentStage(firstApi, "000008", "02");
    rememberRecentStage(firstApi, "000008", "01");
    assert.deepEqual(recentStageIds(firstApi, "000008"), ["01", "02"]);

    const secondApi = { state: { path: { worktree: root } } };
    assert.deepEqual(recentStageIds(secondApi, "000008"), ["01", "02"]);
    assert.equal(fs.existsSync(path.join(root, ".work-context", "local", "tui-state.json")), true);
  } finally { removeRoot(root); }
});

test("native leader prefix exposes Work Context bindings", () => {
  let layer;
  const registration = registerWorkContextModal({ keymap: { registerLayer: (value) => { layer = value; return () => {}; } } });
  assert.equal(registration.supported, true);
  assert.deepEqual(layer.bindings, [
    { key: "<leader>w", cmd: "work_context.open", desc: "Open Work Context" },
    { key: "<leader>s", cmd: "work_context.stage", desc: "Switch Work Context Stage" },
    { key: "<leader>o", cmd: "work_context.workspace", desc: "Switch Work Context Workspace" },
    { key: "<leader>e", cmd: "work_context.session", desc: "Switch Work Context Session" },
  ]);
  assert.deepEqual(layer.commands.map((command) => command.name), ["work_context.open", "work_context.stage", "work_context.workspace", "work_context.session", "work_context.actions"]);
});

test("workspace switcher selects the best existing session and keeps current workspaces first", () => {
  const sessions = [
    { state: "closed", ordinal: 9, opencode_session_id: "oc-closed" },
    { state: "handed_off", ordinal: 1, opencode_session_id: "oc-old", updated_at: "2026-09-01T12:00:00.000Z" },
    { state: "active", ordinal: 1, opencode_session_id: "oc-active", updated_at: "2026-09-01T12:00:00.000Z" },
  ];
  assert.equal(selectWorkspaceSession(sessions).opencode_session_id, "oc-active");
  assert.deepEqual(sortWorkspaceSwitcherEntries([
    { id: "000002", status: "planned" }, { id: "000001", status: "in_progress" },
  ], "000002").map((workspace) => workspace.id), ["000002", "000001"]);
});

test("workspace switcher preserves current priority then ranks attention and selects its native session", () => {
  const attention = (id) => id === "oc-unread" ? { reason: "error" } : null;
  assert.equal(selectWorkspaceSession([
    { state: "active", opencode_session_id: "oc-ordinary" },
    { state: "closed", opencode_session_id: "oc-unread" },
  ], attention).opencode_session_id, "oc-unread");
  assert.deepEqual(sortWorkspaceSwitcherEntries([
    { id: "000001", status: "planned" },
    { id: "000002", status: "completed" },
    { id: "000003", status: "completed" },
  ], "000001", (id) => id === "000003" ? { count: 1 } : null).map((workspace) => workspace.id), ["000001", "000003", "000002"]);
});

test("sidebar and modal render attention without theme color support", async () => {
  const attention = {
    subscribe: () => () => {},
    attentionForWorkspace: (id) => id === "000001" ? { count: 1, reason: "permission" } : null,
    attentionForStage: (workspace, stage) => workspace === "000001" && stage === "02" ? { count: 1, reason: "permission", items: [{ sessionId: "oc-unread", reason: "permission" }] } : null,
    attentionFor: (id) => id === "oc-unread" ? { reason: "permission" } : null,
  };
  const runtime = { jsx: (type, props) => ({ type, props }) };
  const snapshot = { ok: true, data: { currentWorkspace: "000001", workspace: { id: "000001", title: "Demo", status: "in_progress" }, workspaces: [{
    id: "000001", title: "Demo", status: "in_progress", stages: [{ id: "02", title: "Build", status: "in_progress" }],
    sessions: [{ stage: "02", session_id: "internal", opencode_session_id: "oc-unread", state: "active" }],
  }], stages: [{ id: "02", title: "Build", status: "in_progress" }], currentStage: "02" } };
  assert.match(renderedText(renderStagesElement(snapshot, {}, runtime, attention)), /Attention !1[\s\S]*! \[•\] 02\. Build/);

  const controller = createWorkContextModalController({ read: async () => snapshot, attention });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(renderedText(renderWorkContextModal(controller, {}, runtime)), /\[! permission\].*\[! permission\]/);
    controller.handleKey({ key: "Enter" });
    assert.match(renderedText(renderWorkContextModal(controller, {}, runtime)), /\[! permission\].*internal/);
  } finally { controller.dispose(); }
});

test("workspace switcher navigates existing sessions without mutating context", () => {
  const navigated = [];
  const api = { route: { navigate: (...args) => navigated.push(args) }, ui: { dialog: { clear: () => {} } } };
  const result = switchToWorkspace(api, { id: "000008", sessions: [{ state: "closed", opencode_session_id: "oc-closed" }] });
  assert.deepEqual(result, { ok: true, data: { opencode_session_id: "oc-closed", created: false } });
  assert.deepEqual(navigated, [["session", { sessionID: "oc-closed" }]]);
});

test("workspace switcher disables workspaces without OpenCode sessions", async () => {
  let current;
  const toasts = [];
  const api = {
    route: { current: { params: { sessionID: "oc-current" } } },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      dialog: { replace: (render) => { current = render(); }, setSize: () => {} },
      toast: (toast) => toasts.push(toast),
    },
  };
  const flow = createWorkspaceSwitcherFlow(api, { read: async () => ({ ok: true, data: { currentWorkspace: "000001", workspaces: [
    { id: "000001", title: "Current", status: "in_progress", sessions: [{ state: "active", opencode_session_id: "oc-current" }] },
    { id: "000002", title: "Offline", status: "completed", sessions: [] },
  ] } }) });
  await flow.open();
  assert.equal(current.props.title, "Switch workspace");
  assert.equal(current.props.options[0].title, "000001  Current · current");
  assert.equal(current.props.options[0].footer, undefined);
  assert.equal(current.props.options[1].disabled, true);
  current.props.onSelect(current.props.options[1]);
  assert.deepEqual(toasts.at(-1), { message: "WORKSPACE_SESSION_UNAVAILABLE: This workspace has no OpenCode-backed session to open", variant: "error" });
});

test("stage switcher snapshot is scoped to the current workspace and includes archived stages", () => {
  const root = makeRoot();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Switcher workspace", { workspace: "999970", sessionId: "wc-current", opencodeSessionId: "oc-current" });
    context.addStage("999970", "Archived work");
    context.archiveStage("999970", "02");
    context.addStage("999970", "Dependent work", { dependsOn: ["02"] });
    const result = readStageSwitcherSnapshot({ projectRoot: root, sessionId: "oc-current" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.data.workspace, { id: "999970", title: "Switcher workspace", status: "in_progress" });
    assert.equal(result.data.currentStage, "01");
    assert.equal(result.data.stages.find((stage) => stage.id === "02").status, "archived");
    assert.deepEqual(result.data.stages.find((stage) => stage.id === "03").blockers, []);
  } finally { removeRoot(root); }
});

test("stage switcher starts and opens a new session only when none is available", async () => {
  let current;
  const navigated = [];
  const starts = [];
  const toasts = [];
  const api = {
    state: { path: { worktree: "/tmp/project" } },
    route: { current: { name: "session", params: { sessionID: "oc-current" } }, navigate: (...args) => navigated.push(args) },
    ui: {
      DialogSelect: (props) => ({ type: "select", props }),
      dialog: { replace: (render) => { current = render(); }, clear: () => {}, setSize: () => {} },
      toast: (toast) => toasts.push(toast),
    },
  };
  const flow = createStageSwitcherFlow(api, {
    read: async () => ({ ok: true, data: {
      workspace: { id: "000008", title: "Session switching", status: "in_progress" },
      currentStage: "04",
      stages: [{ id: "05", title: "Verify", status: "planned", blocked: false, blockers: [], sessions: [] }],
    } }),
    start: async (_api, input) => {
      starts.push(input);
      return { ok: true, data: { session_id: "wc-new", opencode_session_id: "oc-new", created: true } };
    },
  });
  await flow.open();
  assert.equal(current.props.title, "Switch stage · 000008  Session switching");
  assert.match(current.props.options[0].description, /new session/);
  current.props.onSelect(current.props.options[0]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(starts, [{ workspace: "000008", stage: "05", title: "Verify" }]);
  assert.deepEqual(navigated, [["session", { sessionID: "oc-new" }]]);
  assert.deepEqual(toasts.at(-1), { message: "Stage session created", variant: "success" });
});

test("new stage sessions open separately and execute the public wc resume command", async () => {
  const calls = [];
  const context = {
    sessionByOpenCodeId: (...args) => {
      calls.push(["lookup", ...args]);
      return { workspace: "000008", stage: "05", session_id: "wc-new", ordinal: 1, state: "active" };
    },
  };
  const api = {
    state: { path: { worktree: "/tmp/project" } },
    route: { current: { name: "session", params: { sessionID: "oc-current" } }, navigate: (...args) => calls.push(["navigate", ...args]) },
    ui: { dialog: { clear: () => calls.push(["clear"]) } },
    client: { session: {
      create: async (...args) => { calls.push(["create", ...args]); return { data: { id: "oc-new" } }; },
      command: async (...args) => calls.push(["command", ...args]),
      delete: async (...args) => calls.push(["delete", ...args]),
    } },
  };
  const result = await startStageSession(api, { workspace: "000008", stage: "05", title: "Verify" }, {
    readContext: (...args) => { calls.push(["context", ...args]); return context; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.opencode_session_id, "oc-new");
  assert.equal(calls[0][0], "create");
  assert.deepEqual(calls.find((call) => call[0] === "navigate").slice(1), ["session", { sessionID: "oc-new" }]);
  assert.deepEqual(calls.find((call) => call[0] === "command").slice(1), [{
    sessionID: "oc-new", directory: "/tmp/project", command: "wc", arguments: "resume 000008 05",
  }, { throwOnError: true }]);
  assert.equal(calls.some((call) => call[0] === "delete"), false);
});

test("failed navigation removes the unbound OpenCode session", async () => {
  const deleted = [];
  const api = {
    state: { path: { worktree: "/tmp/project" } },
    route: { current: { name: "session", params: { sessionID: "oc-current" } }, navigate: () => { throw new Error("Cannot navigate"); } },
    ui: { dialog: { clear: () => {} } },
    client: { session: {
      create: async () => ({ data: { id: "oc-orphan" } }),
      command: async () => {},
      delete: async (input) => deleted.push(input),
    } },
  };
  const result = await startStageSession(api, { workspace: "000008", stage: "05", title: "Blocked" });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "SESSION_SWITCH_ERROR");
  assert.deepEqual(deleted, [{ sessionID: "oc-orphan", directory: "/tmp/project" }]);
});

test("modal command actions only prepare and append visible prompt text", async () => {
  const root = makeRoot();
  const appended = [];
  try {
    const controller = createWorkContextModalController({
      projectRoot: root,
      read: async () => ({ ok: true, data: { workspaces: [{ id: "000004", title: "Demo", status: "in_progress", stages: [{ id: "02", title: "Build" }], sessions: [] }], currentWorkspace: "000004" } }),
      onCommand: (command) => appended.push(command),
      pollMs: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.handleKey({ key: "r" });
    assert.deepEqual(appended, ["/wc resume 000004 02"]);
    assert.equal(fs.existsSync(path.join(root, ".work-context")), false);
    controller.dispose();
  } finally { removeRoot(root); }
});
