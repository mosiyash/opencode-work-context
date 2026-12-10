import { performance } from "node:perf_hooks";
import { WorkContext, executionReadModel, formatStageIds, readStagesSnapshot, readWorkContextSnapshot, renderDependencyTree } from "../src/index.js";
import { createManySmallWorkspacesFixture, createStartupWorkspaceFixture, createSyntheticStageModel, removeScaleFixture } from "./scale-fixtures.js";

const requestedScales = process.argv.slice(2).map(Number);
const scales = requestedScales.length ? requestedScales : [10, 99, 100, 500, 1000];
if (scales.some((scale) => !Number.isInteger(scale) || scale < 1 || scale > 1000)) throw new Error("Scales must be integers from 1 to 1000");

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const measure = (operation, iterations = 3) => {
  const durations = [];
  let result;
  operation();
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const started = performance.now();
    result = operation();
    durations.push(performance.now() - started);
  }
  durations.sort((left, right) => left - right);
  return {
    median_ms: Number(durations[Math.floor(durations.length / 2)].toFixed(3)),
    max_ms: Number(durations.at(-1).toFixed(3)),
    result_bytes: bytes(result),
    result,
  };
};

const withoutResult = ({ result, ...measurement }) => measurement;
const report = { schema: 1, scales: [] };

for (const scale of scales) {
  const many = createManySmallWorkspacesFixture(scale);
  try {
    const workspaceSnapshot = measure(() => readWorkContextSnapshot({ projectRoot: many.root }));
    const model = createSyntheticStageModel(scale);
    const render = measure(() => renderDependencyTree(model));
    const range = measure(() => formatStageIds(model.map((stage) => stage.id)));
    const entry = {
      scale,
      many_small_workspaces: {
        workspaces: many.workspaceCount,
        stages: many.stageCount,
        snapshot: withoutResult(workspaceSnapshot),
      },
      synthetic_large_workspace: {
        stages: scale,
        dependency_render: withoutResult(render),
        stage_id_ranges: withoutResult(range),
      },
    };

    if (scale <= 99) {
      const startup = createStartupWorkspaceFixture(scale);
      try {
        const stagesSnapshot = measure(() => readStagesSnapshot({ projectRoot: startup.root, sessionId: startup.sessionId }));
        const context = WorkContext.openExisting(startup.root, { actor: "scale-benchmark" });
        const executionStage = startup.benchmarkExecutionStage;
        const execution = measure(() => context.readStageExecution(startup.workspace, executionStage));
        const storedExecution = context.storage.readStageExecution(startup.workspace, executionStage);
        entry.canonical_startup_workspace = {
          supported: true,
          stages: startup.stageCount,
          visible_stages: stagesSnapshot.result.data.stages.length,
          snapshot: withoutResult(stagesSnapshot),
          execution_read: withoutResult(execution),
          execution_storage_bytes: storedExecution ? bytes(storedExecution) : 0,
          execution_read_model_bytes: storedExecution ? bytes(executionReadModel(storedExecution)) : 0,
        };
      } finally { removeScaleFixture(startup); }
    } else {
      entry.canonical_startup_workspace = {
        supported: false,
        reason: "Canonical stage identifiers and storage are limited to 99 stages.",
      };
    }
    report.scales.push(entry);
  } finally { removeScaleFixture(many); }
}

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
