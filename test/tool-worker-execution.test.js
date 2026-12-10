import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import tools, { createToolDefinitions } from "../src/tool-definitions.js";
import { disposeToolWorkers, warmToolWorkers } from "../src/tool-worker-execution.js";
import { createFixture } from "./helpers/integration.js";

const executionContext = (root, sessionID, metadata = async () => {}, abort) => ({
  directory: root,
  worktree: root,
  sessionID,
  metadata,
  ...(abort ? { abort } : {}),
});

async function expectResponsive(execute) {
  let settled = false;
  let ticks = 0;
  const interval = setInterval(() => { ticks += 1; }, 1);
  try {
    const pending = execute().finally(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "tool execution must yield to the host event loop");
    const result = await pending;
    assert.ok(ticks > 0, "host timers must run while the tool is executing");
    return JSON.parse(result.output);
  } finally {
    clearInterval(interval);
  }
}

test("server tool factory offloads every work-context descriptor", () => {
  const definitions = createToolDefinitions();
  assert.deepEqual(Object.keys(definitions), Object.keys(tools));
  for (const name of Object.keys(tools)) {
    assert.notEqual(definitions[name].execute, tools[name].execute, `${name} must use the worker execution boundary`);
  }
});

test("a prewarmed project worker serves consecutive tools before disposal", async () => {
  const fixture = createFixture();
  try {
    fixture.context.createWorkspace("Persistent worker", { workspace: "999991", startSession: false });
    const context = executionContext(fixture.root, "persistent-session");
    const firstLease = await warmToolWorkers(context);
    const secondLease = await warmToolWorkers(context);
    const definitions = createToolDefinitions({ runtimeEvidence: { package_name: "test", package_version: "0.0.0" } });

    const first = JSON.parse((await definitions.work_context_list_workspaces.execute({}, context)).output);
    const second = JSON.parse((await definitions.work_context_workspace_list.execute({ workspace: "999991" }, context)).output);
    const doctor = JSON.parse((await definitions.work_context_doctor_delivery.execute({}, context)).output);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(doctor.ok, true);
    await firstLease.dispose();
    const whileShared = JSON.parse((await definitions.work_context_list_workspaces.execute({}, context)).output);
    assert.equal(whileShared.ok, true);
    await secondLease.dispose();
    const afterDispose = JSON.parse((await createToolDefinitions().work_context_list_workspaces.execute({}, context)).output);
    assert.equal(afterDispose.ok, true);
  } finally {
    await disposeToolWorkers(executionContext(fixture.root, "persistent-cleanup"));
    fixture.cleanup();
  }
});

test("responsiveness assertion detects inline synchronous tool execution", async () => {
  const fixture = createFixture();
  try {
    fixture.context.createWorkspace("Inline control", { workspace: "999994", startSession: false });
    await assert.rejects(
      expectResponsive(() => tools.work_context_list_workspaces.execute({}, executionContext(fixture.root, "inline-session"))),
      /tool execution must yield to the host event loop/,
    );
  } finally {
    fixture.cleanup();
  }
});

test("add-stage and complete-current keep the host event loop responsive", async () => {
  const fixture = createFixture();
  try {
    const { context, root } = fixture;
    context.createWorkspace("Responsive tools", { workspace: "999996", sessionId: "stage-session", opencodeSessionId: "oc-stage" });
    context.replaceStageExecution("999996", "01", "stage-session", 0, { remaining: ["Complete the item"] });
    const definitions = createToolDefinitions();

    const added = await expectResponsive(() => definitions.work_context_add_stage.execute({
      workspace: "999996",
      title: "Worker stage",
    }, executionContext(root, "oc-add")));
    assert.equal(added.ok, true);

    const completed = await expectResponsive(() => definitions.work_context_complete_current.execute({
      workspace: "999996",
      stage: "01",
      expectedRevision: 1,
    }, executionContext(root, "oc-stage")));
    assert.equal(completed.ok, true);
    assert.deepEqual(completed.data.completed, ["Complete the item"]);
  } finally {
    fixture.cleanup();
  }
});

test("concurrent sessions serialize same-project mutations and keep result metadata bounded", async () => {
  const fixture = createFixture();
  try {
    fixture.context.createWorkspace("Concurrent tools", { workspace: "999995", startSession: false });
    const definitions = createToolDefinitions();
    const metadataCalls = { a: 0, b: 0 };
    let ticks = 0;
    const interval = setInterval(() => { ticks += 1; }, 1);
    try {
      const first = definitions.work_context_add_stage.execute({ workspace: "999995", title: "Concurrent stage A" }, executionContext(fixture.root, "session-a", async () => { metadataCalls.a += 1; }));
      const second = definitions.work_context_add_stage.execute({ workspace: "999995", title: "Concurrent stage B" }, executionContext(fixture.root, "session-b", async () => { metadataCalls.b += 1; }));
      const readAfterWrites = definitions.work_context_workspace_list.execute({ workspace: "999995" }, executionContext(fixture.root, "session-reader"));
      const rawResults = await Promise.all([first, second, readAfterWrites]);
      const [firstResult, secondResult, readResult] = rawResults.map((item) => JSON.parse(item.output));

      assert.ok(ticks > 0, "host timers must run while concurrent sessions execute tools");
      assert.equal(firstResult.ok, true);
      assert.equal(secondResult.ok, true);
      assert.equal(readResult.ok, true);
      assert.deepEqual(readResult.data.stages.map((stage) => stage.title), ["Planning", "Concurrent stage A", "Concurrent stage B"]);
      assert.equal(metadataCalls.a, 0);
      assert.equal(metadataCalls.b, 0);
      for (const result of rawResults) {
        assert.equal(result.title, "work-context");
        assert.deepEqual(result.metadata, { ok: true });
        assert.ok(JSON.stringify(result.metadata).length < 64);
      }
    } finally {
      clearInterval(interval);
    }
  } finally {
    fixture.cleanup();
  }
});

test("an aborted same-project call never starts after the active mutation", async () => {
  const fixture = createFixture();
  try {
    fixture.context.createWorkspace("Cancelled tools", { workspace: "999993", startSession: false });
    const definitions = createToolDefinitions();
    const controller = new AbortController();
    const first = definitions.work_context_add_stage.execute({ workspace: "999993", title: "Committed stage" }, executionContext(fixture.root, "session-first"));
    const cancelled = definitions.work_context_add_stage.execute({ workspace: "999993", title: "Cancelled stage" }, executionContext(fixture.root, "session-cancelled", async () => {}, controller.signal));
    controller.abort();

    assert.equal(JSON.parse((await first).output).ok, true);
    const cancelledResult = JSON.parse((await cancelled).output);
    assert.equal(cancelledResult.error.code, "TOOL_EXECUTION_CANCELLED");
    assert.deepEqual(fixture.context.listStages("999993").data.stages.map((stage) => stage.title), ["Planning", "Committed stage"]);
  } finally {
    fixture.cleanup();
  }
});

test("plugin disposal lets active work finish and invalidates queued mutations", async () => {
  const fixture = createFixture();
  try {
    fixture.context.createWorkspace("Disposed tools", { workspace: "999992", startSession: false });
    const definitions = createToolDefinitions();
    const context = executionContext(fixture.root, "session-dispose");
    const active = definitions.work_context_add_stage.execute({ workspace: "999992", title: "Active stage" }, context);
    const queued = definitions.work_context_add_stage.execute({ workspace: "999992", title: "Queued stage" }, context);
    await new Promise((resolve) => setImmediate(resolve));
    await disposeToolWorkers(context);

    assert.equal(JSON.parse((await active).output).ok, true);
    assert.equal(JSON.parse((await queued).output).error.code, "TOOL_EXECUTION_CANCELLED");
    assert.deepEqual(fixture.context.listStages("999992").data.stages.map((stage) => stage.title), ["Planning", "Active stage"]);
    assert.equal(fs.existsSync(path.join(fixture.root, ".work-context", ".locks", "write.lock")), false);
    assert.equal(fs.existsSync(path.join(fixture.root, ".work-context", ".locks", "transaction.json")), false);

    const afterDispose = await createToolDefinitions().work_context_list_workspaces.execute({}, executionContext(fixture.root, "session-reinitialized"));
    assert.equal(JSON.parse(afterDispose.output).ok, true);
  } finally {
    fixture.cleanup();
  }
});
