import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { atomicWrite } from "./storage.js";
import { ERROR_CODES, fail } from "./errors.js";
import { nextKnowledgeId, validateKnowledgeInput, validateKnowledgeRecords } from "./knowledge.js";

const MAX_OUTCOMES = 10000;
const MAX_OUTCOME_BYTES = 8 * 1024;
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const MAX_IDS = 20;
const dispositions = new Set(["create", "update", "confirm", "supersede", "conflict", "no_durable_findings"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KNOWLEDGE_ID = /^KC-\d{4}$/;
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const normalized = (value) => value.trim().replace(/\s+/g, " ").toLowerCase();
const now = () => new Date().toISOString();
const isNormalizedTask = (value) => typeof value === "string" && value.length > 0 && value.length <= 500 && !/[\r\n]/.test(value) && value === value.trim().replace(/[\t ]+/g, " ");
export const normalizeResearchSession = (value) => {
  if (typeof value !== "string" || !value || value.length > 500 || /[\r\n]/.test(value) || value !== value.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Research session must be a trimmed single line of at most 500 characters");
  return value;
};
const normalizeActor = (value) => {
  if (typeof value !== "string" || !value.trim() || value.length > 500 || /[\r\n]/.test(value)) fail(ERROR_CODES.INVALID_ARGUMENT, "Research actor must be a single line of at most 500 characters");
  return value.trim().replace(/[\t ]+/g, " ");
};

export const normalizeResearchTask = (task) => {
  if (typeof task !== "string") fail(ERROR_CODES.INVALID_ARGUMENT, "Research task is required");
  const trimmed = task.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.length > 500) fail(ERROR_CODES.INVALID_ARGUMENT, "Research task must be a single line of at most 500 characters");
  return trimmed.replace(/[\t ]+/g, " ");
};

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return fallback; fail(ERROR_CODES.STORAGE_ERROR, "Invalid research receipt storage"); }
};
const validTimestamp = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z"));
const boundedText = (value, max) => typeof value === "string" && value === value.trim() && value.length > 0 && value.length <= max;
const validIds = (ids) => Array.isArray(ids) && ids.length <= MAX_IDS && new Set(ids).size === ids.length && ids.every((id) => typeof id === "string" && KNOWLEDGE_ID.test(id));
const safeRecord = (record) => record && typeof record === "object" && !Array.isArray(record)
  && Object.keys(record).every((key) => ["id", "workspace", "stage", "session", "task", "created_at", "expires_at", "retrieved_ids", "needs_review_ids", "knowledge_digest"].includes(key))
  && Object.keys(record).length === 10 && UUID.test(record.id || "") && /^\d{6}$/.test(record.workspace || "") && /^\d{2}$/.test(record.stage || "")
  && boundedText(record.session, 500) && !/[\r\n]/.test(record.session) && record.session === record.session.trim() && isNormalizedTask(record.task)
  && validTimestamp(record.created_at) && validTimestamp(record.expires_at) && Date.parse(record.expires_at) === Date.parse(record.created_at) + 30 * 86400000
  && validIds(record.retrieved_ids) && validIds(record.needs_review_ids) && record.needs_review_ids.every((id) => record.retrieved_ids.includes(id))
  && /^[a-f0-9]{64}$/i.test(record.knowledge_digest || "");
const readReceipts = (storage) => {
  const state = readJson(storage.researchReceiptsFile(), { schema: 1, receipts: [] });
  if (!state || typeof state !== "object" || Array.isArray(state) || Object.keys(state).length !== 2 || !Object.hasOwn(state, "schema") || !Object.hasOwn(state, "receipts") || state.schema !== 1 || !Array.isArray(state.receipts) || state.receipts.length > MAX_OUTCOMES || state.receipts.some((item) => !safeRecord(item)) || new Set(state.receipts.map((item) => item.id)).size !== state.receipts.length || [...new Set(state.receipts.map((item) => item.workspace))].some((workspace) => state.receipts.filter((item) => item.workspace === workspace).length > MAX_OUTCOMES)) fail(ERROR_CODES.STORAGE_ERROR, "Invalid research receipt storage");
  const expired = state.receipts.filter((receipt) => Date.parse(receipt.expires_at) <= Date.now()).map((receipt) => receipt.id);
  if (expired.length) { state.receipts = state.receipts.filter((receipt) => !expired.includes(receipt.id)); writeReceipts(storage, state); }
  Object.defineProperty(state, "expired", { value: new Set(expired), enumerable: false });
  return state;
};
const writeReceipts = (storage, state) => atomicWrite(storage.researchReceiptsFile(), `${JSON.stringify(state, null, 2)}\n`);
const validOutcome = (item, bytes) => {
  if (!item || typeof item !== "object" || Array.isArray(item) || item.schema !== 1 || bytes > MAX_OUTCOME_BYTES || !UUID.test(item.receipt_id || "") || !dispositions.has(item.disposition) || !isNormalizedTask(item.task) || !validIds(item.knowledge_ids) || !boundedText(item.actor, 500) || /[\r\n]/.test(item.actor) || item.actor !== item.actor.trim().replace(/[\t ]+/g, " ") || !/^\d{2}$/.test(item.stage || "") || !validTimestamp(item.occurred_at)) return false;
  const base = ["schema", "receipt_id", "task", "disposition", "knowledge_ids", "actor", "stage", "occurred_at"];
  const conclusion = item.disposition === "no_durable_findings" ? "reason" : "summary";
  return Object.keys(item).length === base.length + 1 && Object.keys(item).every((key) => base.includes(key) || key === conclusion) && boundedText(item[conclusion], 1000);
};
const outcomes = (storage, workspace) => {
  const file = storage.researchOutcomesFile(workspace);
  try {
    const content = fs.readFileSync(file, "utf8"); const lines = content.split("\n"); if (lines.at(-1) === "") lines.pop();
    if (lines.some((line) => !line)) fail(ERROR_CODES.STORAGE_ERROR, "Invalid research outcome ledger");
    const parsed = lines.map((line) => ({ item: JSON.parse(line), bytes: Buffer.byteLength(line) }));
    if (parsed.length > MAX_OUTCOMES || parsed.some(({ item, bytes }) => !validOutcome(item, bytes)) || new Set(parsed.map(({ item }) => item.receipt_id)).size !== parsed.length) fail(ERROR_CODES.STORAGE_ERROR, "Invalid research outcome ledger");
    return parsed.map(({ item }) => item);
  } catch (error) { if (error.code === "ENOENT") return []; if (error.code === ERROR_CODES.STORAGE_ERROR) throw error; fail(ERROR_CODES.STORAGE_ERROR, "Invalid research outcome ledger"); }
};
const revision = (root) => {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { fail(ERROR_CODES.GIT_UNAVAILABLE, "Research provenance requires a Git repository with HEAD"); }
};
const normalizedPath = (root, input) => {
  if (typeof input !== "string" || !input || path.isAbsolute(input) || input.includes("\\") || input.split("/").some((part) => !part || part === "." || part === "..")) fail(ERROR_CODES.INVALID_ARGUMENT, "Research anchor path must be repository-relative");
  const resolved = path.resolve(root, input);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) fail(ERROR_CODES.INVALID_ARGUMENT, "Research anchor path must stay inside the repository");
  return relative.split(path.sep).join("/");
};
const safeAnchorFile = (root, anchor, missingIsAllowed = false) => {
  const normalizedAnchor = normalizedPath(root, anchor);
  const parts = normalizedAnchor.split("/");
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try { if (fs.lstatSync(current).isSymbolicLink()) fail(ERROR_CODES.INVALID_ARGUMENT, "Research anchor cannot traverse a symbolic link"); }
    catch (error) { if (error.code === "ENOENT" && missingIsAllowed) return current; if (error.code === "ENOENT") fail(ERROR_CODES.INVALID_ARGUMENT, `Research anchor is missing: ${normalizedAnchor}`); throw error; }
  }
  return current;
};
const snapshotAnchors = (root, anchors) => {
  if (!Array.isArray(anchors) || !anchors.length) fail(ERROR_CODES.INVALID_ARGUMENT, "Technical research requires at least one anchor");
  const paths = [...new Set(anchors.map((anchor) => normalizedPath(root, typeof anchor === "string" ? anchor : anchor?.path)))].sort();
  return paths.map((anchor) => {
    const file = safeAnchorFile(root, anchor);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) fail(ERROR_CODES.INVALID_ARGUMENT, "Research anchor must be a regular file");
      return { path: anchor, digest: sha256(fs.readFileSync(file)) };
    } catch (error) { if (error.code === "ENOENT") fail(ERROR_CODES.INVALID_ARGUMENT, `Research anchor is missing: ${anchor}`); throw error; }
  });
};
const recordDigest = (records) => sha256(JSON.stringify(records.map((record) => ({ ...record, anchors: [...(record.anchors || [])].sort((left, right) => left.path.localeCompare(right.path)), invalidationTriggers: [...(record.invalidationTriggers || [])].sort() })).sort((left, right) => left.id.localeCompare(right.id))));
const tokens = (value) => new Set(normalized(value).split(/[^\p{L}\p{N}_-]+/u).filter((token) => token.length > 1));
const score = (task, record) => {
  const query = tokens(task); const haystack = `${record.title} ${record.kind} ${record.scope || ""} ${record.text} ${(record.sources || []).join(" ")}`;
  const exact = [record.title, record.kind, record.scope, ...(record.sources || [])].some((value) => value && normalized(value) === normalized(task));
  return (exact ? 10000 : 0) + [...query].filter((token) => tokens(haystack).has(token)).length;
};
export const retrieveKnowledge = (records, task) => records.filter((record) => record.status === "active")
  .map((record) => ({ record, score: score(task, record) })).filter((item) => item.score > 0)
  .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id)).slice(0, 20).map((item) => item.record);
const identity = (record) => `${normalized(record.kind)}\u0000${normalized(record.title)}\u0000${normalized(record.scope || "")}`;
const reviewCandidates = (records, selected) => {
  const active = records.filter((record) => record.status === "active"); const selectedIdentities = new Set(selected.map(identity)); const groups = new Map();
  for (const record of active) if (selectedIdentities.has(identity(record))) (groups.get(identity(record)) || groups.set(identity(record), []).get(identity(record))).push(record);
  const duplicateGroups = [...groups.entries()].filter(([, group]) => group.length > 1);
  const candidates = duplicateGroups.map(([, group]) => {
    const byText = new Map(); for (const record of group) (byText.get(normalized(record.text)) || byText.set(normalized(record.text), []).get(normalized(record.text))).push(record.id);
    return { kind: group[0].kind, title: group[0].title, scope: group[0].scope || null, exact_duplicate_ids: [...byText.values()].filter((ids) => ids.length > 1).flat().sort(), conflicting_claim_ids: byText.size > 1 ? group.map((record) => record.id).sort() : [] };
  }).sort((left, right) => `${left.kind}\u0000${left.title}\u0000${left.scope || ""}`.localeCompare(`${right.kind}\u0000${right.title}\u0000${right.scope || ""}`)).slice(0, 20);
  const reviewedIdentities = new Set(duplicateGroups.map(([key]) => key));
  const related_ids = active.filter((record) => !reviewedIdentities.has(identity(record)) && score(selected.map((item) => item.title).join(" "), record) > 0).map((record) => record.id).sort().slice(0, 20);
  return { candidates, related_ids };
};

export const checkResearchDrift = (root, records) => {
  const warnings = []; const changed = [];
  for (const record of records.filter((item) => item.technical)) {
    try { execFileSync("git", ["cat-file", "-e", `${record.observedRevision}^{commit}`], { cwd: root, stdio: "ignore" }); }
    catch (error) { warnings.push({ knowledge_id: record.id, reason: error.code === "ENOENT" ? "git_unavailable" : "observed_revision_unreachable" }); }
    for (const anchor of record.anchors || []) {
      let file;
      try {
        file = safeAnchorFile(root, anchor.path, true);
        if (!fs.existsSync(file)) { changed.push({ knowledge_id: record.id, path: anchor.path, deleted: true }); continue; }
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) { warnings.push({ knowledge_id: record.id, path: anchor.path, reason: "unreadable" }); continue; }
        if (sha256(fs.readFileSync(file)) !== anchor.digest) changed.push({ knowledge_id: record.id, path: anchor.path });
      } catch (error) {
        if (error.code === "ENOENT") changed.push({ knowledge_id: record.id, path: anchor.path, deleted: true });
        else warnings.push({ knowledge_id: record.id, path: anchor.path, reason: error.code === ERROR_CODES.GIT_UNAVAILABLE ? "git_unavailable" : "unreadable" });
      }
    }
  }
  return { changed, warnings };
};
const appendOutcome = (storage, workspace, outcome) => {
  const serialized = JSON.stringify(outcome);
  if (Buffer.byteLength(serialized) > MAX_OUTCOME_BYTES) fail(ERROR_CODES.INVALID_ARGUMENT, "Research outcome exceeds the storage limit");
  const file = storage.researchOutcomesFile(workspace);
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  atomicWrite(file, `${current}${serialized}\n`);
};

export class ResearchStore {
  constructor(context) { this.context = context; this.storage = context.storage; }
  prepare(workspace, stage, session, task, records) {
    this.storage.assertWriteAllowed();
    const normalizedTask = normalizeResearchTask(task);
    session = normalizeResearchSession(session);
    const selected = retrieveKnowledge(records, normalizedTask);
    const drift = checkResearchDrift(this.storage.projectRoot, selected);
    for (const id of new Set(drift.changed.map((item) => item.knowledge_id))) {
      const record = records.find((item) => item.id === id); if (record) record.freshness = "needs_review";
    }
    const state = readReceipts(this.storage);
    const ledger = outcomes(this.storage, workspace);
    const ledgerFile = this.storage.researchOutcomesFile(workspace);
    const bytes = fs.existsSync(ledgerFile) ? fs.statSync(ledgerFile).size : 0;
    const reservations = state.receipts.filter((receipt) => receipt.workspace === workspace).length;
    if (ledger.length + reservations >= MAX_OUTCOMES || bytes + ((reservations + 1) * (MAX_OUTCOME_BYTES + 1)) > MAX_LEDGER_BYTES) fail(ERROR_CODES.RESEARCH_OUTCOME_LIMIT_REQUIRES_MAINTENANCE, "Research outcome maintenance is required before preparing more research");
    const created = now(); const receipt = { id: randomUUID(), workspace, stage, session, task: normalizedTask, created_at: created, expires_at: new Date(Date.parse(created) + 30 * 86400000).toISOString(), retrieved_ids: selected.map((item) => item.id), needs_review_ids: selected.filter((item) => item.freshness === "needs_review").map((item) => item.id), knowledge_digest: recordDigest(selected) };
    state.receipts.push(receipt); writeReceipts(this.storage, state);
    return { receipt: { id: receipt.id, task: receipt.task, expires_at: receipt.expires_at }, knowledge: selected, review: reviewCandidates(records, selected), drift, enforcement: this.storage.config.knowledge.drift_enforcement };
  }
  close(workspace, stage, session, input, records) {
    this.storage.assertWriteAllowed();
    session = normalizeResearchSession(session);
    const receiptId = input.receiptId;
    if (typeof receiptId !== "string" || !receiptId) fail(ERROR_CODES.INVALID_ARGUMENT, "Research receipt ID is required");
    const state = readReceipts(this.storage);
    const receipt = state.receipts.find((item) => item.id === receiptId);
    const historical = outcomes(this.storage, workspace);
    if (historical.some((item) => item.receipt_id === receiptId)) fail(ERROR_CODES.RESEARCH_RECEIPT_CONSUMED, "Research receipt has already been consumed");
    if (!receipt && state.expired.has(receiptId)) return { expired: true };
    if (!receipt) fail(ERROR_CODES.RESEARCH_RECEIPT_NOT_FOUND, "Research receipt was not found");
    if (receipt.workspace !== workspace || receipt.stage !== stage || receipt.session !== session) fail(ERROR_CODES.RESEARCH_RECEIPT_SESSION_MISMATCH, "Research receipt belongs to another active session");
    if (!dispositions.has(input.disposition)) fail(ERROR_CODES.INVALID_ARGUMENT, "Invalid research disposition");
    if (input.disposition === "no_durable_findings" && (typeof input.reason !== "string" || !input.reason.trim())) fail(ERROR_CODES.INVALID_ARGUMENT, "No durable findings require a reason");
    const summary = (input.disposition === "no_durable_findings" ? input.reason : input.summary || "").trim();
    if (!summary || summary.length > 1000) fail(ERROR_CODES.INVALID_ARGUMENT, "Research summary or reason is required and limited to 1000 characters");
    const named = [...new Set(input.knowledgeIds || (input.knowledgeId ? [input.knowledgeId] : []))];
    if (named.length > MAX_IDS || named.some((id) => !/^KC-\d{4}$/.test(id))) fail(ERROR_CODES.INVALID_ARGUMENT, "Research knowledge IDs are invalid");
    const needsReview = new Set(receipt.retrieved_ids.filter((id) => records.find((record) => record.id === id)?.freshness === "needs_review"));
    if (this.storage.config.knowledge.drift_enforcement === "block" && needsReview.size && ["create", "no_durable_findings"].includes(input.disposition)) fail(ERROR_CODES.RESEARCH_DRIFT_BLOCKED, "Research closure must address retrieved knowledge that needs review", { knowledge_ids: [...needsReview] });
    let affected = [];
    const get = (id) => { const record = records.find((item) => item.id === id); if (!record) fail(ERROR_CODES.NOT_FOUND, `Knowledge entry not found: ${id}`); return record; };
    const details = input.knowledge || {};
    const retrieved = records.filter((record) => receipt.retrieved_ids.includes(record.id));
    if (recordDigest(retrieved) !== receipt.knowledge_digest) fail(ERROR_CODES.RESEARCH_RECEIPT_STALE, "Research receipt knowledge changed after preparation");
    if (["create", "update"].includes(input.disposition) && details.technical) {
      if (!details.scope?.trim() || !Array.isArray(details.sources) || !details.sources.length) fail(ERROR_CODES.INVALID_ARGUMENT, "Technical research requires scope and sources");
      details.anchors = snapshotAnchors(this.storage.projectRoot, details.anchors);
      details.observedRevision = revision(this.storage.projectRoot); details.freshness = "current";
    }
    if (input.disposition === "create") {
      validateKnowledgeInput(details);
      if (!details.title?.trim() || !details.text?.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Research create requires knowledge title and text");
      const duplicate = records.find((record) => record.status === "active" && normalized(record.kind) === normalized(details.kind || "fact") && normalized(record.title) === normalized(details.title) && normalized(record.scope || "") === normalized(details.scope || ""));
      if (duplicate) fail(ERROR_CODES.CONFLICT, "Research create matches existing active knowledge", { candidates: [duplicate.id] });
      const created = now(); const record = { id: nextKnowledgeId(records), title: details.title.trim(), kind: details.kind || "fact", status: "active", created, updated: created, sources: details.sources || [], text: details.text.trim(), scope: details.scope?.trim() || null, technical: details.technical?.trim() || null, freshness: details.freshness || "untracked", observedRevision: details.observedRevision || null, anchors: details.anchors || [], invalidationTriggers: details.invalidationTriggers || [] };
      records.push(record); affected = [record.id];
    } else if (input.disposition === "update") {
      if (named.length !== 1) fail(ERROR_CODES.INVALID_ARGUMENT, "Research update requires one knowledge ID"); const record = get(named[0]);
      validateKnowledgeInput(details, true);
      if (record.technical && !details.technical) fail(ERROR_CODES.INVALID_ARGUMENT, "Updating technical knowledge requires complete technical provenance");
      const candidate = { ...record, ...details, title: details.title?.trim() || record.title, text: details.text?.trim() || record.text };
      const duplicate = records.find((item) => item.id !== record.id && item.status === "active" && normalized(item.kind) === normalized(candidate.kind) && normalized(item.title) === normalized(candidate.title) && normalized(item.scope || "") === normalized(candidate.scope || ""));
      if (duplicate) fail(ERROR_CODES.CONFLICT, "Research update matches existing active knowledge", { candidates: [duplicate.id] });
      Object.assign(record, candidate, { updated: now() }); affected = [record.id];
    } else if (input.disposition === "confirm") {
      if (named.length !== 1) fail(ERROR_CODES.INVALID_ARGUMENT, "Research confirm requires one knowledge ID"); const record = get(named[0]);
      if (!record.technical) fail(ERROR_CODES.INVALID_ARGUMENT, "Only technical knowledge can be confirmed");
      const duplicates = records.filter((item) => item.id !== record.id && item.status === "active" && identity(item) === identity(record)).map((item) => item.id).sort();
      if (duplicates.length) fail(ERROR_CODES.CONFLICT, "Research confirm requires explicit resolution of duplicate active knowledge", { candidates: duplicates });
      const anchors = snapshotAnchors(this.storage.projectRoot, input.anchors || record.anchors.map((item) => item.path));
      Object.assign(record, { anchors, observedRevision: revision(this.storage.projectRoot), freshness: "current", updated: now() }); affected = [record.id];
    } else if (input.disposition === "supersede") {
      if (named.length !== 1 || !input.replacement) fail(ERROR_CODES.INVALID_ARGUMENT, "Research supersede requires a knowledge ID and replacement"); const record = get(named[0]); get(input.replacement); record.status = "superseded"; record.replacement = input.replacement; record.updated = now(); affected = [record.id];
    } else if (input.disposition === "conflict") {
      if (!named.length) fail(ERROR_CODES.INVALID_ARGUMENT, "Research conflict requires knowledge IDs"); for (const id of named) { const record = get(id); if (record.status !== "active") fail(ERROR_CODES.INVALID_STATE, "Research conflict requires active knowledge"); record.freshness = "needs_review"; record.updated = now(); } affected = named;
    } else if (input.disposition === "no_durable_findings") { affected = []; }
    if (this.storage.config.knowledge.drift_enforcement === "block" && needsReview.size && ![...needsReview].every((id) => affected.includes(id))) fail(ERROR_CODES.RESEARCH_DRIFT_BLOCKED, "Research closure must address every retrieved knowledge entry that needs review", { knowledge_ids: [...needsReview] });
    validateKnowledgeRecords(records);
    const outcome = { schema: 1, receipt_id: receipt.id, task: receipt.task, disposition: input.disposition, knowledge_ids: affected, ...(input.disposition === "no_durable_findings" ? { reason: summary } : { summary }), actor: normalizeActor(this.context.options.actor || "OpenCode"), stage, occurred_at: now() };
    appendOutcome(this.storage, workspace, outcome);
    state.receipts = state.receipts.filter((item) => item.id !== receipt.id); writeReceipts(this.storage, state);
    return { outcome, records_changed: affected.length };
  }
}
