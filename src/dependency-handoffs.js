import fs from "node:fs";
import { createHash } from "node:crypto";
import { atomicWrite } from "./storage.js";
import { ERROR_CODES, fail } from "./errors.js";
import { isDependencySatisfied } from "./stage-status.js";

const SCHEMA = 1;
const MAX_RECORDS = 500;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TARGETS = 98;
const MAX_LIST_ITEMS = 20;
const MAX_OUTCOME_LENGTH = 4000;
const MAX_ITEM_LENGTH = 500;
const stagePattern = /^\d{2}$/;
const candidatePattern = /^CC-\d{6}$/;
const hashPattern = /^[0-9a-f]{40,64}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const timestamp = (value) => typeof value === "string" && timestampPattern.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const boundedString = (value, maximum) => typeof value === "string" && value.trim().length > 0 && value === value.trim() && value.length <= maximum;
const boundedStrings = (value) => Array.isArray(value) && value.length <= MAX_LIST_ITEMS && value.every((item) => boundedString(item, MAX_ITEM_LENGTH));
const validTargets = (value, source) => Array.isArray(value) && value.length > 0 && value.length <= MAX_TARGETS
  && value.every((stage) => stagePattern.test(stage) && stage !== "00" && stage !== source)
  && new Set(value).size === value.length;
const validEvidence = (evidence) => isObject(evidence)
  && Object.keys(evidence).every((key) => ["candidates", "commits"].includes(key))
  && Array.isArray(evidence.candidates) && evidence.candidates.length <= MAX_LIST_ITEMS
  && evidence.candidates.every((item) => isObject(item) && Object.keys(item).length === 2 && candidatePattern.test(item.candidate) && hashPattern.test(item.commit_hash))
  && Array.isArray(evidence.commits) && evidence.commits.length <= MAX_LIST_ITEMS && evidence.commits.every((commit) => hashPattern.test(commit))
  && new Set(evidence.candidates.map((item) => item.candidate)).size === evidence.candidates.length
  && new Set(evidence.commits).size === evidence.commits.length;
const validTargetGenerations = (value, targets) => isObject(value)
  && Object.keys(value).length === targets.length
  && targets.every((target) => Number.isInteger(value[target]) && value[target] > 0);
const validNextIds = (value) => isObject(value) && Object.keys(value).length === 3
  && ["handoff", "status", "summary"].every((key) => Number.isSafeInteger(value[key]) && value[key] > 0);

export function validDependencyRecord(record) {
  if (!isObject(record) || !["handoff", "status", "summary"].includes(record.type)) return false;
  if (record.type === "summary") return /^DC-\d{6,16}$/.test(record.id)
    && Object.keys(record).every((key) => ["type", "id", "record_count", "first_id", "last_id", "first_created_at", "last_created_at", "digest", "created_at", "actor"].includes(key))
    && Number.isSafeInteger(record.record_count) && record.record_count > 0
    && /^D[HSC]-\d{6,16}$/.test(record.first_id) && /^D[HSC]-\d{6,16}$/.test(record.last_id)
    && timestamp(record.first_created_at) && timestamp(record.last_created_at) && timestamp(record.created_at)
    && /^[0-9a-f]{64}$/.test(record.digest) && boundedString(record.actor, 200);
  if (!/^D[HS]-\d{6,16}$/.test(record.id)
    || !stagePattern.test(record.source_stage) || !validTargets(record.target_stages, record.source_stage)
    || (record.target_generations !== undefined && !validTargetGenerations(record.target_generations, record.target_stages))
    || !timestamp(record.created_at) || !boundedString(record.actor, 200)) return false;
  if (record.type === "handoff") return Object.keys(record).every((key) => ["type", "id", "kind", "source_stage", "target_stages", "target_generations", "outcome", "evidence", "verification", "blockers", "created_at", "actor", "source_session_id"].includes(key))
    && ["intermediate", "final"].includes(record.kind)
    && boundedString(record.outcome, MAX_OUTCOME_LENGTH)
    && validEvidence(record.evidence)
    && boundedStrings(record.verification)
    && boundedStrings(record.blockers)
    && boundedString(record.source_session_id, 200);
  return Object.keys(record).every((key) => ["type", "id", "source_stage", "target_stages", "target_generations", "satisfied", "reason", "created_at", "actor"].includes(key))
    && typeof record.satisfied === "boolean" && ["finished", "archived", "reopened", "restored"].includes(record.reason);
}

const emptyLedger = (workspace) => ({ schema: SCHEMA, workspace, revision: 0, next_ids: { handoff: 1, status: 1, summary: 1 }, records: [] });
const nextIdsFor = (records) => ({
  handoff: Math.max(0, ...records.filter((record) => record.id.startsWith("DH-")).map((record) => Number(record.id.slice(3)))) + 1,
  status: Math.max(0, ...records.filter((record) => record.id.startsWith("DS-")).map((record) => Number(record.id.slice(3)))) + 1,
  summary: Math.max(0, ...records.filter((record) => record.id.startsWith("DC-")).map((record) => Number(record.id.slice(3)))) + 1,
});

export class DependencyHandoffStore {
  constructor(storage) { this.storage = storage; }

  read(workspace) {
    const file = this.storage.dependencyHandoffsFile(workspace);
    let data;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) fail(ERROR_CODES.STORAGE_ERROR, "Invalid dependency handoff ledger");
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch (error) {
      if (error.code === "ENOENT") return emptyLedger(workspace);
      fail(ERROR_CODES.STORAGE_ERROR, "Invalid dependency handoff ledger", { cause: error.message });
    }
    if (!isObject(data) || data.schema !== SCHEMA || data.workspace !== workspace || !Number.isInteger(data.revision) || data.revision < 1
      || Object.keys(data).some((key) => !["schema", "workspace", "revision", "updated_at", "next_ids", "records"].includes(key))
      || !timestamp(data.updated_at) || !Array.isArray(data.records) || data.records.length > MAX_RECORDS || !data.records.every(validDependencyRecord)
      || new Set(data.records.map((record) => record.id)).size !== data.records.length) fail(ERROR_CODES.STORAGE_ERROR, "Invalid dependency handoff ledger");
    const derivedNextIds = nextIdsFor(data.records);
    if ((data.next_ids === undefined && data.records.some((record) => record.type === "summary"))
      || (data.next_ids !== undefined && (!validNextIds(data.next_ids) || Object.entries(derivedNextIds).some(([key, minimum]) => data.next_ids[key] < minimum)))) fail(ERROR_CODES.STORAGE_ERROR, "Invalid dependency handoff ledger");
    return { ...data, next_ids: data.next_ids || derivedNextIds };
  }

  write(workspace, ledger) {
    this.storage.assertWriteAllowed();
    const content = `${JSON.stringify(ledger, null, 2)}\n`;
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) fail(ERROR_CODES.DEPENDENCY_HANDOFF_LIMIT_EXCEEDED, "Dependency handoff ledger exceeds its size limit");
    atomicWrite(this.storage.dependencyHandoffsFile(workspace), content);
  }

  append(workspace, input) {
    this.storage.assertWriteAllowed();
    let ledger = this.read(workspace);
    const baseRevision = ledger.revision;
    const createdAt = input.createdAt || new Date().toISOString();
    const idType = input.type === "handoff" ? "handoff" : "status";
    const prefix = input.type === "handoff" ? "DH" : "DS";
    const ordinal = ledger.next_ids[idType];
    if (!Number.isSafeInteger(ordinal) || ordinal >= Number.MAX_SAFE_INTEGER) fail(ERROR_CODES.DEPENDENCY_HANDOFF_LIMIT_EXCEEDED, "Dependency handoff identity space is exhausted");
    const record = input.type === "handoff" ? {
      type: "handoff",
      id: `${prefix}-${String(ordinal).padStart(6, "0")}`,
      kind: input.kind,
      source_stage: input.sourceStage,
      target_stages: [...input.targetStages].sort(),
      target_generations: Object.fromEntries([...input.targetStages].sort().map((target) => [target, input.targetGenerations[target]])),
      outcome: input.outcome.trim(),
      evidence: input.evidence,
      verification: input.verification,
      blockers: input.blockers,
      created_at: createdAt,
      actor: input.actor,
      source_session_id: input.sourceSessionId,
    } : {
      type: "status",
      id: `${prefix}-${String(ordinal).padStart(6, "0")}`,
      source_stage: input.sourceStage,
      target_stages: [...input.targetStages].sort(),
      target_generations: Object.fromEntries([...input.targetStages].sort().map((target) => [target, input.targetGenerations[target]])),
      satisfied: input.satisfied,
      reason: input.reason,
      created_at: createdAt,
      actor: input.actor,
    };
    if (!validDependencyRecord(record)) fail(ERROR_CODES.INVALID_ARGUMENT, "Invalid bounded dependency handoff data");
    ledger = { ...ledger, next_ids: { ...ledger.next_ids, [idType]: ordinal + 1 } };
    const preservesCurrent = input.type === "handoff" && input.kind === "intermediate";
    let next = { schema: SCHEMA, workspace, revision: baseRevision + 1, updated_at: createdAt, next_ids: ledger.next_ids, records: [...ledger.records, record] };
    while (next.records.length > MAX_RECORDS || Buffer.byteLength(`${JSON.stringify(next, null, 2)}\n`, "utf8") > MAX_FILE_BYTES) {
      const previousSize = Buffer.byteLength(JSON.stringify(ledger), "utf8");
      const previousCount = ledger.records.length;
      ledger = this.compact(ledger, createdAt, { preserveCurrent: preservesCurrent });
      if (ledger.records.length >= previousCount && Buffer.byteLength(JSON.stringify(ledger), "utf8") >= previousSize) fail(ERROR_CODES.DEPENDENCY_HANDOFF_LIMIT_EXCEEDED, "Dependency handoff ledger cannot compact safely");
      next = { schema: SCHEMA, workspace, revision: baseRevision + 1, updated_at: createdAt, next_ids: ledger.next_ids, records: [...ledger.records, record] };
    }
    this.write(workspace, next);
    return record;
  }

  compact(ledger, createdAt, { preserveCurrent = false } = {}) {
    const latestBySource = new Map();
    for (const record of ledger.records) if (record.type === "handoff") latestBySource.set(record.source_stage, record.id);
    const protectedIds = preserveCurrent ? new Set(latestBySource.values()) : new Set();
    const candidates = ledger.records.filter((record) => !protectedIds.has(record.id));
    const removable = candidates.slice(0, Math.min(100, candidates.length));
    if (!removable.length) fail(ERROR_CODES.DEPENDENCY_HANDOFF_LIMIT_EXCEEDED, "Dependency handoff ledger cannot compact safely");
    const removedIds = new Set(removable.map((record) => record.id));
    const count = removable.reduce((total, record) => total + (record.type === "summary" ? record.record_count : 1), 0);
    const first = removable[0];
    const last = removable.at(-1);
    const ordinal = ledger.next_ids.summary;
    if (!Number.isSafeInteger(ordinal) || ordinal >= Number.MAX_SAFE_INTEGER) fail(ERROR_CODES.DEPENDENCY_HANDOFF_LIMIT_EXCEEDED, "Dependency handoff summary identity space is exhausted");
    const summary = {
      type: "summary",
      id: `DC-${String(ordinal).padStart(6, "0")}`,
      record_count: count,
      first_id: first.type === "summary" ? first.first_id : first.id,
      last_id: last.type === "summary" ? last.last_id : last.id,
      first_created_at: first.type === "summary" ? first.first_created_at : first.created_at,
      last_created_at: last.type === "summary" ? last.last_created_at : last.created_at,
      digest: createHash("sha256").update(JSON.stringify(removable)).digest("hex"),
      created_at: createdAt,
      actor: "Work Context compaction",
    };
    const records = [summary, ...ledger.records.filter((record) => !removedIds.has(record.id))];
    return { ...ledger, next_ids: { ...ledger.next_ids, summary: ordinal + 1 }, records };
  }

  context(workspace, stage, stages) {
    const dependent = stages.find((item) => item.stage === stage);
    if (!dependent) fail(ERROR_CODES.NOT_FOUND, "Stage not found");
    const direct = new Set(dependent.depends_on);
    const records = this.read(workspace).records.filter((record) => record.type === "handoff" && record.target_stages.includes(stage) && direct.has(record.source_stage)
      && (record.target_generations?.[stage] || 1) === (dependent.dependency_epochs?.[record.source_stage]?.generation || 1));
    const handoffs = records.slice(-20).reverse();
    return {
      blocked: dependent.depends_on.some((dependency) => !isDependencySatisfied(stages.find((item) => item.stage === dependency))),
      dependencies: dependent.depends_on.map((dependency) => {
        const source = stages.find((item) => item.stage === dependency);
        const latest = handoffs.find((record) => record.source_stage === dependency) || null;
        return { stage: dependency, title: source.title, status: source.status, satisfied: isDependencySatisfied(source), ...(latest ? { latest_handoff: latest } : {}) };
      }),
      handoffs: { count: records.length, truncated: records.length > handoffs.length, items: handoffs },
    };
  }

  notices(workspace, stage, stages, startedAt) {
    const dependent = stages.find((item) => item.stage === stage);
    if (!dependent) return [];
    const direct = new Set(dependent.depends_on);
    return this.read(workspace).records.filter((record) => record.type !== "summary" && record.target_stages.includes(stage)
      && direct.has(record.source_stage)
      && (record.target_generations?.[stage] || 1) === (dependent.dependency_epochs?.[record.source_stage]?.generation || 1)
      && (!startedAt || Date.parse(record.created_at) >= Date.parse(startedAt)));
  }
}
