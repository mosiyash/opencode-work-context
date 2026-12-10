import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig, renderMarkdown } from "../src/index.js";

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const ACTOR = "scale-fixture";
const emptySections = () => ({ scope: [], completed: [], remaining: [], decisions: [], blockers: [], verification: [] });
const stageId = (value) => String(value).padStart(2, "0");
const workspaceId = (value) => String(value).padStart(6, "0");
const uuid = (value) => {
  const hex = value.toString(16).padStart(30, "0").slice(-30);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(12, 15)}-8${hex.slice(15, 18)}-${hex.slice(18)}`;
};

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

const writeMarkdown = (file, data, title) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderMarkdown(data, `# ${title}\n`));
};

const workspaceRecord = (workspace, title, mode) => ({
  schema: 1,
  workspace,
  title,
  status: "in_progress",
  mode,
  commit_mode: mode === "startup" ? "per_item" : "manual",
  created_at: CREATED_AT,
  updated_at: CREATED_AT,
  tracker_links: [],
});

const stageRecord = (workspace, stage, { status = "planned", dependsOn = [] } = {}) => ({
  schema: 1,
  workspace,
  stage,
  title: stage === "01" ? "Planning" : `Synthetic stage ${stage}`,
  status,
  goal: `Exercise deterministic scale path ${stage}`,
  depends_on: dependsOn,
  ...(dependsOn.length ? { dependency_epochs: Object.fromEntries(dependsOn.map((dependency) => [dependency, { generation: 1, added_at: CREATED_AT }])) } : {}),
  owner: ACTOR,
  created_at: CREATED_AT,
  updated_at: CREATED_AT,
  tracker_links: [],
});

const executionRecord = (workspace, stage, seed, large = false) => {
  const sections = emptySections();
  const counts = large ? { scope: 10, completed: 40, remaining: 40, decisions: 10, verification: 10 } : { scope: 1, completed: 12, remaining: 8, decisions: 1, verification: 1 };
  sections.scope = Array.from({ length: counts.scope }, (_, index) => ({ id: uuid(seed * 1000 + index + 1), text: `Deterministic scope item ${index + 1}` }));
  sections.completed = Array.from({ length: counts.completed }, (_, index) => ({ id: uuid(seed * 1000 + index + 100), text: `Completed fixture item ${index + 1}` }));
  sections.remaining = Array.from({ length: counts.remaining }, (_, index) => ({
    id: uuid(seed * 1000 + index + 200),
    text: `Remaining fixture item ${index + 1}`,
    details: `Deterministic detail for stage ${stage}, item ${index + 1}.`,
  }));
  sections.decisions = Array.from({ length: counts.decisions }, (_, index) => ({ id: uuid(seed * 1000 + index + 300), text: `Deterministic decision ${index + 1}` }));
  sections.verification = Array.from({ length: counts.verification }, (_, index) => ({ id: uuid(seed * 1000 + index + 400), text: `Deterministic verification ${index + 1}` }));
  return {
    schema: 3,
    workspace,
    stage,
    revision: 60,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    updated_by: ACTOR,
    items: sections,
  };
};

const sessionEvent = (workspace, stage, index) => ({
  schema: 1,
  event_id: uuid(900000 + index),
  event: "session.started",
  occurred_at: new Date(Date.parse(CREATED_AT) + index).toISOString(),
  session_id: `scale-session-${stage}`,
  workspace,
  stage,
  ordinal: 1,
  actor: ACTOR,
  data: { summary: `Synthetic active stage ${stage}`, opencode_session_id: `scale-session-${stage}` },
});

const createRoot = (prefix) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(root, ".work-context", "local"), { recursive: true });
  fs.writeFileSync(path.join(root, ".work-context", "config.yaml"), defaultConfig());
  return root;
};

const writeWorkspace = (root, workspace, title, mode) => {
  writeMarkdown(path.join(root, ".work-context", workspace, "workspace.md"), workspaceRecord(workspace, title, mode), title);
};

const writeStage = (root, workspace, stage, options) => {
  const record = stageRecord(workspace, stage, options);
  writeMarkdown(path.join(root, ".work-context", workspace, "stages", `${stage}.md`), record, record.title);
};

const writeDependencyHandoffs = (root, workspace, count) => {
  const targetsBySource = new Map();
  for (let index = 1; index <= count; index += 1) {
    const target = stageId(index);
    for (const source of startupDependencies(index)) targetsBySource.set(source, [...(targetsBySource.get(source) || []), target]);
  }
  const records = [...targetsBySource.entries()].map(([source, targets], index) => ({
    type: "handoff",
    id: `DH-${String(index + 1).padStart(6, "0")}`,
    kind: "intermediate",
    source_stage: source,
    target_stages: targets,
    target_generations: Object.fromEntries(targets.map((target) => [target, 1])),
    outcome: `Synthetic handoff from stage ${source}`,
    evidence: { candidates: [], commits: [] },
    verification: ["Synthetic dependency evidence is available"],
    blockers: [],
    created_at: new Date(Date.parse(CREATED_AT) + index).toISOString(),
    actor: ACTOR,
    source_session_id: `scale-session-${source}`,
  }));
  if (records.length) writeJson(path.join(root, ".work-context", workspace, "dependency-handoffs.json"), {
    schema: 1,
    workspace,
    revision: 1,
    updated_at: records.at(-1).created_at,
    next_ids: { handoff: records.length + 1, status: 1, summary: 1 },
    records,
  });
  return records.length;
};

export const removeScaleFixture = (fixture) => fs.rmSync(fixture.root, { recursive: true, force: true });

export function createManySmallWorkspacesFixture(count) {
  const root = createRoot("work-context-many-small-");
  for (let index = 0; index < count; index += 1) {
    const workspace = workspaceId(100001 + index);
    writeWorkspace(root, workspace, `Synthetic workspace ${index + 1}`, "standard");
    writeStage(root, workspace, "01", { status: "in_progress" });
    writeStage(root, workspace, "02", { status: "planned" });
  }
  return { root, workspaceCount: count, stageCount: count * 2, sessionId: null };
}

const startupDependencies = (index) => {
  if (index === 93) return ["89", "90", "91", "92"];
  if (index === 97) return ["93", "94"];
  if (index === 98) return ["95", "96", "97"];
  if (index === 99) return ["98"];
  return [];
};

export function createStartupWorkspaceFixture(count = 99) {
  if (!Number.isInteger(count) || count < 1 || count > 99) throw new RangeError("Canonical scale fixtures support 1 to 99 stages");
  const root = createRoot("work-context-startup-");
  const workspace = "900001";
  writeWorkspace(root, workspace, "Synthetic startup product", "startup");
  const activeStart = Math.max(1, count - 10);
  let executionLedgerCount = 0;
  const executionStages = [];
  for (let index = 1; index <= count; index += 1) {
    const stage = stageId(index);
    const status = index < activeStart ? "archived" : index === count ? "planned" : "in_progress";
    writeStage(root, workspace, stage, { status, dependsOn: count === 99 ? startupDependencies(index) : [] });
    if ([0, 2].includes(index % 5) || index === Math.max(1, count - 1)) {
      writeJson(path.join(root, ".work-context", workspace, "stages", `${stage}.execution.json`), executionRecord(workspace, stage, index, count === 99 && index === 98));
      executionLedgerCount += 1;
      executionStages.push(stage);
    }
  }
  const handoffCount = count === 99 ? writeDependencyHandoffs(root, workspace, count) : 0;
  const activeStages = Array.from({ length: Math.min(10, Math.max(0, count - 1)) }, (_, offset) => count - offset - 1)
    .filter((index) => index >= activeStart)
    .sort((left, right) => left - right)
    .map(stageId);
  const events = activeStages.map((stage, index) => sessionEvent(workspace, stage, index + 1));
  fs.writeFileSync(path.join(root, ".work-context", "local", "sessions.jsonl"), events.map((item) => JSON.stringify(item)).join("\n") + (events.length ? "\n" : ""));
  return {
    root,
    workspace,
    workspaceCount: 1,
    stageCount: count,
    sessionId: activeStages.at(-1) ? `scale-session-${activeStages.at(-1)}` : null,
    activeStages,
    executionLedgerCount,
    benchmarkExecutionStage: stageId(Math.max(1, count - 1)),
    executionStages,
    handoffCount,
  };
}

export function createSyntheticStageModel(count) {
  return Array.from({ length: count }, (_, offset) => {
    const index = offset + 1;
    const id = String(index).padStart(2, "0");
    const groupStart = Math.floor(offset / 20) * 20 + 1;
    const position = offset % 20;
    let dependencyIndexes = [];
    if (position >= 4 && position <= 7) dependencyIndexes = [groupStart + position - 4];
    else if (position >= 8 && position <= 11) dependencyIndexes = [groupStart + position - 4];
    else if (position === 12) dependencyIndexes = [groupStart + 8, groupStart + 9, groupStart + 10, groupStart + 11];
    else if (position === 13) dependencyIndexes = [groupStart + 12];
    const dependsOn = dependencyIndexes.filter((dependency) => dependency < index && dependency <= count).map((dependency) => String(dependency).padStart(2, "0"));
    return {
      id,
      title: `Synthetic stage ${id}`,
      status: index <= Math.floor(count * 0.88) ? "archived" : index === count ? "planned" : "in_progress",
      depends_on: dependsOn.filter((dependency) => Number(dependency) < index),
    };
  });
}
