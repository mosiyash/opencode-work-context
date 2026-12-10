import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { WorkContext, configureCapabilityMappings, executionReadModel, formatStageIds, generateProjections, initializeGitCheckpoint, readStagesSnapshot, readWorkContextSnapshot, renderDependencyTree, resetCapabilityMappings } from "../src/index.js";
import { event } from "../src/sessions.js";
import { createManySmallWorkspacesFixture, createStartupWorkspaceFixture, createSyntheticStageModel, removeScaleFixture } from "../scripts/scale-fixtures.js";

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const elapsed = (operation) => {
  const started = performance.now();
  const result = operation();
  return { milliseconds: performance.now() - started, result };
};
const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];

test("read scope rejects symlinks before entry", () => {
  const fixture = createManySmallWorkspacesFixture(1);
  try {
    fs.symlinkSync(path.join(fixture.root, "outside"), path.join(fixture.root, ".work-context", "unsafe-link"));
    const context = WorkContext.openExisting(fixture.root, { actor: "read-scope-test" });
    assert.throws(() => context.storage.withReadScope(() => null), (error) => error.code === "STORAGE_ERROR");
  } finally { removeScaleFixture(fixture); }
});

test("read scope rejects nesting and asynchronous escape and always cleans up", () => {
  const fixture = createManySmallWorkspacesFixture(1);
  try {
    const context = WorkContext.openExisting(fixture.root, { actor: "read-scope-test" });
    assert.throws(() => context.storage.withReadScope(() => context.storage.withReadScope(() => null)), (error) => error.code === "INVALID_STATE");
    assert.equal(context.storage.withReadScope(() => "after nested failure"), "after nested failure");
    assert.throws(() => context.storage.withReadScope(async () => null), (error) => error.code === "INVALID_STATE");
    assert.throws(() => context.storage.withReadScope(() => Promise.resolve()), (error) => error.code === "INVALID_STATE");
    assert.throws(() => context.storage.withReadScope(() => { throw new Error("scope failure"); }), /scope failure/);
    assert.equal(context.storage.withReadScope(() => "after callback failure"), "after callback failure");
  } finally { removeScaleFixture(fixture); }
});

test("read scope blocks mutations across core and exported stores", () => {
  const fixture = createStartupWorkspaceFixture(10);
  try {
    const context = WorkContext.openExisting(fixture.root, { actor: "read-scope-test" });
    const mutations = [
      ["transaction", () => context.addStage(fixture.workspace, "Blocked stage")],
      ["events", () => context.writeEvents([])],
      ["candidate store", () => context.candidates().create(fixture.workspace, "Blocked candidate")],
      ["handoff store", () => context.handoffs().append(fixture.workspace, {})],
      ["delivery store", () => context.deliveries().mark(fixture.workspace)],
      ["research store", () => context.research().prepare(fixture.workspace)],
      ["projections", () => generateProjections(context.storage)],
      ["Git checkpoint", () => initializeGitCheckpoint(context.storage, {})],
      ["capability configure", () => configureCapabilityMappings(context.storage, {})],
      ["capability reset", () => resetCapabilityMappings(context.storage)],
      ["stage execution", () => context.storage.writeStageExecution()],
      ["transaction journal write", () => context.storage.writeTransaction({})],
      ["transaction journal clear", () => context.storage.clearTransaction()],
      ["transaction recovery", () => context.storage.recoverTransaction()],
      ["snapshot restore", () => context.storage.restore({})],
      ["Markdown write", () => context.storage.writeMarkdown()],
      ["event append", () => context.storage.appendEvents([])],
      ["storage configure", () => context.storage.configure(true)],
    ];
    for (const [name, mutation] of mutations) {
      assert.throws(() => context.storage.withReadScope(mutation), (error) => error.code === "INVALID_STATE", name);
    }
    assert.equal(context.listStages(fixture.workspace).data.stages.length, 10);
  } finally { removeScaleFixture(fixture); }
});

test("read scope owns one defensive event generation and the next scope reads fresh events", () => {
  const fixture = createStartupWorkspaceFixture(10);
  try {
    const context = WorkContext.openExisting(fixture.root, { actor: "read-scope-test" });
    const original = context.storage.withReadScope(() => {
      const first = context.storage.readEvents();
      first[0].data.summary = "mutated caller copy";
      const second = context.storage.readEvents();
      assert.notEqual(second[0].data.summary, first[0].data.summary);
      return second;
    });
    const stage = fixture.activeStages.at(-1);
    context.writeEvents([event("session.renamed", fixture.workspace, stage, 1, `scale-session-${stage}`, "read-scope-test", { summary: "fresh generation" })]);
    const fresh = context.storage.withReadScope(() => context.storage.readEvents());
    assert.equal(fresh.length, original.length + 1);
    assert.equal(fresh.at(-1).data.summary, "fresh generation");
  } finally { removeScaleFixture(fixture); }
});

test("read scope caches an empty event stream and performs one safety traversal", () => {
  const fixture = createManySmallWorkspacesFixture(10);
  try {
    const context = WorkContext.openExisting(fixture.root, { actor: "read-scope-test" });
    const original = context.storage.assertSafeRoots.bind(context.storage);
    let safetyChecks = 0;
    context.storage.assertSafeRoots = () => { safetyChecks += 1; return original(); };
    context.storage.withReadScope(() => {
      assert.deepEqual(context.storage.readEvents(), []);
      assert.deepEqual(context.storage.readEvents(), []);
      for (const workspace of context.listWorkspaces().data) context.listStages(workspace.workspace);
    });
    assert.equal(safetyChecks, 1);
  } finally { removeScaleFixture(fixture); }
});

test("both workload models stay within explicit performance and response thresholds", () => {
  const many = createManySmallWorkspacesFixture(100);
  try {
    const startup = createStartupWorkspaceFixture(99);
    try {
      readWorkContextSnapshot({ projectRoot: many.root });
      const scopedTimes = Array.from({ length: 3 }, () => elapsed(() => readWorkContextSnapshot({ projectRoot: many.root })).milliseconds);
      const context = WorkContext.openExisting(many.root, { actor: "scale-threshold" });
      const scanAmplificationTimes = Array.from({ length: 3 }, () => elapsed(() => {
        for (const workspace of context.listWorkspaces().data) context.listStages(workspace.workspace);
      }).milliseconds);
      const manyResult = readWorkContextSnapshot({ projectRoot: many.root });
      assert.equal(manyResult.ok, true);
      assert.equal(manyResult.data.workspaces.length, 100);
      assert.equal(manyResult.data.workspaces.reduce((total, workspace) => total + workspace.stages.length, 0), 200);
      assert.ok(median(scopedTimes) <= median(scanAmplificationTimes) * 0.35, `scoped=${median(scopedTimes)}ms scan-amplified=${median(scanAmplificationTimes)}ms`);
      assert.ok(median(scopedTimes) < 250, `many-small snapshot median exceeded 250ms: ${median(scopedTimes)}ms`);
      assert.ok(bytes(manyResult) < 60_000);

      readStagesSnapshot({ projectRoot: startup.root, sessionId: startup.sessionId });
      const startupMeasurements = Array.from({ length: 3 }, () => elapsed(() => readStagesSnapshot({ projectRoot: startup.root, sessionId: startup.sessionId })));
      const startupResult = startupMeasurements.at(-1).result;
      assert.equal(startupResult.ok, true);
      assert.equal(startupResult.data.workspace.id, startup.workspace);
      assert.equal(startupResult.data.stages.length, 11);
      assert.equal(startupResult.data.currentStage, "98");
      assert.ok(median(startupMeasurements.map((item) => item.milliseconds)) < 250, `startup snapshot median exceeded 250ms: ${median(startupMeasurements.map((item) => item.milliseconds))}ms`);
      assert.ok(bytes(startupResult) < 40_000);
      const startupContext = WorkContext.openExisting(startup.root, { actor: "scale-threshold" });
      const execution = startupContext.storage.readStageExecution(startup.workspace, startup.benchmarkExecutionStage);
      assert.ok(bytes(executionReadModel(execution)) <= bytes(execution) * 2);

      const stages = createSyntheticStageModel(1000);
      renderDependencyTree(stages);
      const renderMeasurements = Array.from({ length: 3 }, () => elapsed(() => renderDependencyTree(stages)));
      const rendered = renderMeasurements.at(-1).result;
      assert.ok(median(renderMeasurements.map((item) => item.milliseconds)) < 100, `1000-stage dependency render median exceeded 100ms: ${median(renderMeasurements.map((item) => item.milliseconds))}ms`);
      assert.ok(bytes(rendered) < 60_000);
      assert.match(rendered, /1000\. Synthetic stage 1000/);
      assert.equal(formatStageIds(stages.slice(997).map((stage) => stage.id)), "998—1000");
    } finally { removeScaleFixture(startup); }
  } finally { removeScaleFixture(many); }
});
