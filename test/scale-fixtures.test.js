import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { WorkContext, formatStageIds, readStagesSnapshot, readWorkContextSnapshot, renderDependencyTree } from "../src/index.js";
import { createManySmallWorkspacesFixture, createStartupWorkspaceFixture, createSyntheticStageModel, removeScaleFixture } from "../scripts/scale-fixtures.js";

test("many-small-workspace fixture is deterministic and snapshot-readable", () => {
  const fixture = createManySmallWorkspacesFixture(10);
  try {
    const result = readWorkContextSnapshot({ projectRoot: fixture.root });
    assert.equal(result.ok, true);
    assert.equal(result.data.workspaces.length, 10);
    assert.equal(result.data.workspaces.reduce((total, workspace) => total + workspace.stages.length, 0), 20);
    assert.deepEqual(result.data.workspaces[0].stages.map((stage) => stage.id), ["01", "02"]);
  } finally { removeScaleFixture(fixture); }
});

test("startup fixture preserves mixed status, dependency, session, and execution shapes", () => {
  const fixture = createStartupWorkspaceFixture(99);
  try {
    const context = WorkContext.openExisting(fixture.root, { actor: "scale-test" });
    const listed = context.listStages(fixture.workspace).data;
    assert.equal(listed.stages.filter((stage) => stage.status === "archived").length, 88);
    assert.equal(listed.stages.filter((stage) => stage.status === "in_progress").length, 10);
    assert.equal(listed.stages.filter((stage) => stage.status === "planned").length, 1);
    assert.equal(listed.sessions.length, 10);
    assert.equal(fixture.executionLedgerCount, 40);
    assert.ok(fixture.handoffCount > 0);
    assert.deepEqual(listed.stages.find((stage) => stage.stage === "93").depends_on, ["89", "90", "91", "92"]);
    assert.equal(context.readStageExecution(fixture.workspace, "98").data.revision, 60);
    assert.ok(context.readStageExecution(fixture.workspace, "98").data.remaining.length >= 40);
    const executionLines = fs.readFileSync(path.join(fixture.root, ".work-context", fixture.workspace, "stages", "98.execution.json"), "utf8").split("\n").length - 1;
    assert.ok(executionLines >= 357);
    const dependencyContext = context.handoffs().context(fixture.workspace, "93", listed.stages);
    assert.equal(dependencyContext.handoffs.count, 4);
    assert.equal(dependencyContext.handoffs.items.every((item) => item.target_generations["93"] === 1), true);

    const snapshot = readStagesSnapshot({ projectRoot: fixture.root, sessionId: fixture.sessionId });
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.data.stages.length, 11);
    assert.equal(snapshot.data.currentStage, "98");
    assert.equal(snapshot.data.stages.find((stage) => stage.id === "98").execution.remaining.length, 40);
  } finally { removeScaleFixture(fixture); }
});

test("synthetic large-stage models preserve numeric ordering and ranges beyond two digits", () => {
  const stages = createSyntheticStageModel(1000);
  const rendered = renderDependencyTree(stages);
  assert.match(rendered, /100\. Synthetic stage 100/);
  assert.match(rendered, /1000\. Synthetic stage 1000/);
  assert.equal(formatStageIds(stages.slice(98, 103).map((stage) => stage.id)), "99—103");
  assert.equal(formatStageIds(stages.slice(997).map((stage) => stage.id)), "998—1000");
});

test("canonical startup fixtures expose the current 99-stage storage ceiling", () => {
  assert.throws(() => createStartupWorkspaceFixture(100), /support 1 to 99 stages/);
});

test("benchmark execution stage always has a persisted ledger", () => {
  const fixture = createStartupWorkspaceFixture(10);
  try {
    assert.ok(fixture.executionStages.includes(fixture.benchmarkExecutionStage));
    const context = WorkContext.openExisting(fixture.root, { actor: "scale-test" });
    assert.ok(context.readStageExecution(fixture.workspace, fixture.benchmarkExecutionStage).data.revision > 0);
  } finally { removeScaleFixture(fixture); }
});
