import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { WorkContextError, ERROR_CODES, fail } from "./errors.js";
import { parseFrontmatter, renderMarkdown } from "./markdown.js";
import { validateExecutionRecord } from "./stage-execution.js";
import { CAPABILITY_CLASSIFICATIONS, CAPABILITY_DEPTHS, CAPABILITY_PROFILES } from "./capability-profiles.js";
import { validateSecretPathPatterns } from "./delivery-redaction.js";

const now = () => new Date().toISOString();
const ensure = (dir) => fs.mkdirSync(dir, { recursive: true });
const validTimestamp = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const normalized = value.includes(".") ? value : value.replace("Z", ".000Z");
  return !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === normalized;
};
const requiredString = (data, key) => typeof data[key] === "string" && data[key].trim().length > 0;
const validTrackerLinks = (links) => links.every((link) => {
  if (!link || typeof link !== "object" || typeof link.url !== "string" || typeof link.provider !== "string" || typeof link.project !== "string") return false;
  try {
    const url = new URL(link.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (link.provider === "gitlab" || link.provider === "github") {
      const allowed = ["url", "provider", "project", "iid"];
      const match = url.pathname.match(link.provider === "gitlab" ? /^\/(.+)\/-\/(?:issues|work_items)\/(\d+)\/?$/ : /^\/([^/]+\/[^/]+)\/issues\/(\d+)\/?$/);
      return Object.keys(link).every((key) => allowed.includes(key)) && Object.keys(link).length === allowed.length && match && match[1] === link.project && Number(match[2]) === link.iid && Number.isInteger(link.iid) && link.iid > 0;
    }
    if (link.provider === "jira") {
      return Object.keys(link).every((key) => ["url", "provider", "project", "key"].includes(key))
        && typeof link.key === "string"
        && /^[A-Za-z][A-Za-z0-9]+-\d+$/.test(link.key)
        && url.pathname === `/browse/${link.key}`
        && link.project === link.key.substring(0, link.key.lastIndexOf("-"));
    }
    return false;
  } catch { return false; }
});
const validReopenHistory = (history) => Array.isArray(history) && history.every((item) => item
  && typeof item === "object"
  && !Array.isArray(item)
  && Object.keys(item).every((key) => ["at", "reason", "actor", "previous_result"].includes(key))
  && validTimestamp(item.at)
  && requiredString(item, "reason")
  && requiredString(item, "actor")
  && (item.previous_result === undefined || requiredString(item, "previous_result")));
const validArchiveHistory = (history) => Array.isArray(history) && history.every((item) => item
  && typeof item === "object"
  && !Array.isArray(item)
  && Object.keys(item).every((key) => ["action", "at", "reason", "actor", "previous_status", "restored_status"].includes(key))
  && ["archived", "restored"].includes(item.action)
  && validTimestamp(item.at)
  && requiredString(item, "actor")
  && (item.reason === undefined || requiredString(item, "reason"))
  && (item.previous_status === undefined || ["planned", "in_progress", "completed", "cancelled"].includes(item.previous_status))
  && (item.restored_status === undefined || ["planned", "in_progress", "completed", "cancelled"].includes(item.restored_status))
  && (item.action === "archived" ? item.previous_status !== undefined && item.reason === undefined && item.restored_status === undefined : requiredString(item, "reason") && item.restored_status !== undefined && item.previous_status === undefined));
const validDelegation = (delegation) => delegation && typeof delegation === "object" && !Array.isArray(delegation)
  && Object.keys(delegation).every((key) => ["schema", "dependent_stage", "requested_outcome", "created_at"].includes(key))
  && delegation.schema === 1 && /^\d{2}$/.test(delegation.dependent_stage)
  && requiredString(delegation, "requested_outcome") && delegation.requested_outcome === delegation.requested_outcome.trim()
  && delegation.requested_outcome.length <= 4000 && validTimestamp(delegation.created_at);
const validDependencyEpochs = (epochs, dependsOn) => epochs && typeof epochs === "object" && !Array.isArray(epochs)
  && Object.keys(epochs).length <= 98
  && Object.entries(epochs).every(([stage, item]) => /^\d{2}$/.test(stage) && item && typeof item === "object" && !Array.isArray(item)
    && Object.keys(item).every((key) => ["generation", "added_at", "removed_at"].includes(key))
    && Number.isInteger(item.generation) && item.generation > 0 && item.generation <= 1000000
    && validTimestamp(item.added_at) && (item.removed_at === undefined || (validTimestamp(item.removed_at) && Date.parse(item.removed_at) >= Date.parse(item.added_at)))
    && (dependsOn.includes(stage) ? item.removed_at === undefined : item.removed_at !== undefined))
  && dependsOn.every((stage) => Object.hasOwn(epochs, stage));
const validEvents = new Set(["session.started", "session.renamed", "session.handed_off", "session.closed", "session.abandoned"]);
const validateEvent = (item) => {
  if (!item || item.schema !== 1 || Object.keys(item).some((key) => !["schema", "event_id", "event", "occurred_at", "session_id", "workspace", "stage", "ordinal", "actor", "data"].includes(key)) || !validEvents.has(item.event) || typeof item.event_id !== "string" || !item.event_id.trim() || !validTimestamp(item.occurred_at) || typeof item.session_id !== "string" || !item.session_id.trim() || !/^\d{6}$/.test(item.workspace) || !/^\d{2}$/.test(item.stage) || !Number.isInteger(item.ordinal) || item.ordinal < 1 || typeof item.actor !== "string" || !item.actor.trim() || !item.data || typeof item.data !== "object" || Array.isArray(item.data)) fail(ERROR_CODES.STORAGE_ERROR, "Invalid session event");
  const keys = Object.keys(item.data);
  const allowed = item.event === "session.started" ? ["summary", "opencode_session_id", "branch"] : item.event === "session.renamed" ? ["summary"] : ["reason", "forced"];
  if (keys.some((key) => !allowed.includes(key)) || (item.event === "session.started" && (typeof item.data.summary !== "string" || !item.data.summary.trim() || (item.data.opencode_session_id !== null && item.data.opencode_session_id !== undefined && typeof item.data.opencode_session_id !== "string") || (item.data.branch !== null && item.data.branch !== undefined && typeof item.data.branch !== "string"))) || (item.event === "session.renamed" && (typeof item.data.summary !== "string" || !item.data.summary.trim())) || (item.event !== "session.started" && item.event !== "session.renamed" && (typeof item.data.reason !== "string" || !item.data.reason.trim()) || (item.data.forced !== undefined && typeof item.data.forced !== "boolean"))) fail(ERROR_CODES.STORAGE_ERROR, "Invalid session event data");
};
export const validateEventStream = (events) => {
  const ids = new Set();
  const sessions = new Map();
  const stages = new Map();
  let previousTimestamp = null;
  for (const item of events) {
    validateEvent(item);
    if (previousTimestamp && Date.parse(item.occurred_at) < Date.parse(previousTimestamp)) fail(ERROR_CODES.STORAGE_ERROR, "Session event timestamps are not ordered");
    previousTimestamp = item.occurred_at;
    if (ids.has(item.event_id)) fail(ERROR_CODES.STORAGE_ERROR, "Duplicate session event ID");
    ids.add(item.event_id);
    const current = sessions.get(item.session_id);
    if (item.event === "session.started") {
      if (current || typeof item.data.summary !== "string" || !item.data.summary.trim()) fail(ERROR_CODES.STORAGE_ERROR, "Invalid session start event");
      const stageKey = `${item.workspace}:${item.stage}`;
      const stageState = stages.get(stageKey) || { active: false, maxOrdinal: 0 };
      if (stageState.active || item.ordinal !== stageState.maxOrdinal + 1) fail(ERROR_CODES.STORAGE_ERROR, "Invalid session ordinal or active session stream");
      stageState.active = true; stageState.maxOrdinal = item.ordinal; stages.set(stageKey, stageState);
      sessions.set(item.session_id, { ...item, state: "active" });
      continue;
    }
    if (!current || current.workspace !== item.workspace || current.stage !== item.stage || current.ordinal !== item.ordinal || current.state !== "active") fail(ERROR_CODES.STORAGE_ERROR, "Invalid session event transition");
    if (item.event === "session.renamed" && (typeof item.data.summary !== "string" || !item.data.summary.trim())) fail(ERROR_CODES.STORAGE_ERROR, "Invalid session rename event");
    if (["session.handed_off", "session.closed", "session.abandoned"].includes(item.event)) {
      current.state = item.event.slice("session.".length);
      stages.get(`${item.workspace}:${item.stage}`).active = false;
    }
  }
};
function validateMetadata(data, kind, workspace, stage = null) {
  const allowed = kind === "workspace" ? ["schema", "workspace", "title", "status", "mode", "commit_mode", "created_at", "updated_at", "tracker_links", "reopen_history"] : ["schema", "workspace", "stage", "title", "status", "goal", "prompt", "depends_on", "dependency_epochs", "delegation", "owner", "commit_mode", "execution_profile", "execution_depth", "execution_classification", "review_profile", "created_at", "updated_at", "tracker_links", "reopen_history", "archive_history"];
  if (Object.keys(data).some((key) => !allowed.includes(key)) || data.schema !== 1 || !requiredString(data, "workspace") || !/^\d{6}$/.test(data.workspace) || data.workspace !== workspace) fail(ERROR_CODES.STORAGE_ERROR, `Invalid ${kind} metadata`);
  if (!requiredString(data, "title") || !validTimestamp(data.created_at) || !validTimestamp(data.updated_at) || Date.parse(data.updated_at) < Date.parse(data.created_at) || !Array.isArray(data.tracker_links)) fail(ERROR_CODES.STORAGE_ERROR, `Invalid ${kind} metadata`);
  if (!validTrackerLinks(data.tracker_links) || data.tracker_links.some((link) => !link.provider.trim() || !link.project.trim() || ((link.provider === "gitlab" || link.provider === "github") ? (!Number.isInteger(link.iid) || link.iid < 1) : !link.key?.trim()))) fail(ERROR_CODES.STORAGE_ERROR, `Invalid ${kind} tracker links`);
  const statuses = kind === "workspace" ? ["in_progress", "completed", "cancelled"] : ["planned", "in_progress", "completed", "cancelled", "archived"];
  if (!statuses.includes(data.status)) fail(ERROR_CODES.STORAGE_ERROR, `Invalid ${kind} status`);
  const invalidWorkspaceHistory = kind === "workspace" && ((data.mode !== undefined && !["standard", "startup"].includes(data.mode)) || (data.commit_mode !== undefined && !["manual", "per_item"].includes(data.commit_mode)) || (data.reopen_history !== undefined && !validReopenHistory(data.reopen_history)));
  const invalidStageMetadata = kind === "stage" && (
    data.stage !== stage || !/^\d{2}$/.test(data.stage) || !requiredString(data, "goal")
    || (data.prompt !== undefined && !requiredString(data, "prompt")) || !requiredString(data, "owner")
    || !Array.isArray(data.depends_on) || new Set(data.depends_on).size !== data.depends_on.length
    || data.depends_on.includes(data.stage) || data.depends_on.some((item) => typeof item !== "string" || !/^\d{2}$/.test(item))
    || (data.dependency_epochs !== undefined && !validDependencyEpochs(data.dependency_epochs, data.depends_on))
    || (data.reopen_history !== undefined && !validReopenHistory(data.reopen_history))
    || (data.archive_history !== undefined && !validArchiveHistory(data.archive_history))
    || (data.delegation !== undefined && (!validDelegation(data.delegation) || data.delegation.dependent_stage === data.stage))
    || (data.execution_profile !== undefined && !CAPABILITY_PROFILES.includes(data.execution_profile))
    || (data.execution_depth !== undefined && !CAPABILITY_DEPTHS.includes(data.execution_depth))
    || (data.execution_classification !== undefined && !CAPABILITY_CLASSIFICATIONS.includes(data.execution_classification))
    || (data.review_profile !== undefined && !CAPABILITY_PROFILES.includes(data.review_profile))
    || (data.commit_mode !== undefined && !["manual", "per_item"].includes(data.commit_mode))
    || (data.execution_depth !== undefined && data.execution_profile === undefined)
    || (data.execution_classification !== undefined && (data.execution_profile === undefined || data.execution_depth === undefined))
    || (data.execution_profile !== undefined && data.execution_depth !== undefined && data.execution_classification === undefined)
  );
  if (invalidWorkspaceHistory || invalidStageMetadata) fail(ERROR_CODES.STORAGE_ERROR, `Invalid ${kind} metadata`);
}
export function atomicWrite(file, content) {
  ensure(path.dirname(file));
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try { fs.writeFileSync(temp, content, { encoding: "utf8", flag: "wx" }); fs.renameSync(temp, file); }
  catch (error) { try { fs.rmSync(temp, { force: true }); } catch {} throw new WorkContextError(ERROR_CODES.STORAGE_ERROR, `Cannot write ${file}`, { cause: error.message }); }
}
export function withLock(lockPath, fn, { owner = "work-context", session = null, staleAfterMs = 86400000 } = {}) {
  ensure(path.dirname(lockPath));
  try { fs.mkdirSync(lockPath, { recursive: false }); }
  catch (error) {
    if (error.code !== "EEXIST") throw new WorkContextError(ERROR_CODES.STORAGE_ERROR, "Cannot create lock", { cause: error.message });
    let metadata = {};
    try { metadata = JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8")); } catch {}
    const ageMs = metadata.created_at ? Date.now() - Date.parse(metadata.created_at) : null;
    if (ageMs !== null && ageMs > staleAfterMs) fail(ERROR_CODES.STALE_LOCK, "Stale lock requires explicit removal", { lockPath, metadata, ageMs });
    fail(ERROR_CODES.LOCKED, "Work context is locked", { lockPath, metadata, ageMs });
  }
  const token = randomUUID();
  try { atomicWrite(path.join(lockPath, "owner.json"), JSON.stringify({ owner, session, pid: process.pid, token, created_at: now() }, null, 2) + "\n"); return fn(); }
  finally {
    try { const current = JSON.parse(fs.readFileSync(path.join(lockPath, "owner.json"), "utf8")); if (current.token === token) fs.rmSync(lockPath, { recursive: true, force: true }); } catch {}
  }
}

export class FileStorage {
  #readScope = null;

  constructor(projectRoot, config = {}) {
    this.projectRoot = projectRoot;
    const storage = config.storage || {};
    this.config = { mode: "hybrid", root: ".work-context", personal_root: ".work-context/local", title: { issue_prefix: "short" }, tracker: { provider: null }, capability_profiles: { mode: "advisory" }, delivery: { secret_path_patterns: [] }, knowledge: { drift_enforcement: "warn" }, ...config, ...storage, title: { issue_prefix: "short", ...(config.title || {}) }, tracker: { provider: null, ...(config.tracker || {}) }, capability_profiles: { mode: "advisory", ...(config.capability_profiles || {}) }, delivery: { secret_path_patterns: [], ...(config.delivery || {}) }, knowledge: { drift_enforcement: "warn", ...(config.knowledge || {}) } };
    this.config.delivery.secret_path_patterns = validateSecretPathPatterns(this.config.delivery.secret_path_patterns);
    this.root = path.resolve(projectRoot, this.config.root);
    this.personalRoot = path.resolve(projectRoot, this.config.personal_root);
    const project = path.resolve(projectRoot);
    const insideProject = (target) => { const relative = path.relative(project, target); return relative && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative); };
    if (!insideProject(this.root) || !insideProject(this.personalRoot)) fail(ERROR_CODES.INVALID_ARGUMENT, "Storage roots must be non-root paths inside the project");
    const personalContainsRoot = this.root.startsWith(`${this.personalRoot}${path.sep}`);
    if (this.root === this.personalRoot || personalContainsRoot) fail(ERROR_CODES.INVALID_ARGUMENT, "Storage roots overlap unsafely");
    if (this.personalRoot === path.join(this.root, ".locks") || this.personalRoot.startsWith(`${path.join(this.root, ".locks")}${path.sep}`)) fail(ERROR_CODES.INVALID_ARGUMENT, "Personal root cannot overlap the lock directory");
  }
  configure(create = true) { this.assertSafeRoots(); if (create) { this.assertWriteAllowed(); ensure(this.root); ensure(this.personalRoot); } return this; }
  withReadScope(callback) {
    if (typeof callback !== "function") fail(ERROR_CODES.INVALID_ARGUMENT, "Read scope requires a callback");
    if (callback.constructor?.name === "AsyncFunction") fail(ERROR_CODES.INVALID_STATE, "Read scope callback must be synchronous");
    if (this.#readScope) fail(ERROR_CODES.INVALID_STATE, "Read scope cannot be nested or re-entered");
    this.assertNoSymlinks();
    this.#readScope = { eventsLoaded: false, events: null };
    try {
      const result = callback();
      if (result && typeof result.then === "function") {
        Promise.resolve(result).catch(() => {});
        fail(ERROR_CODES.INVALID_STATE, "Read scope callback must be synchronous");
      }
      return result;
    } finally { this.#readScope = null; }
  }
  assertWriteAllowed() {
    if (this.#readScope) fail(ERROR_CODES.INVALID_STATE, "Mutations are not allowed inside a read scope");
  }
  workspaceDir(id) { return path.join(this.root, id); }
  workspaceFile(id) { return path.join(this.workspaceDir(id), "workspace.md"); }
  knowledgeFile(id) { return path.join(this.workspaceDir(id), "KNOWLEDGE.md"); }
  stageFile(id, stage) { return path.join(this.workspaceDir(id), "stages", `${stage}.md`); }
  stageExecutionFile(id, stage) { return path.join(this.workspaceDir(id), "stages", `${stage}.execution.json`); }
  dependencyHandoffsFile(id) { return path.join(this.workspaceDir(id), "dependency-handoffs.json"); }
  researchOutcomesFile(id) { return path.join(this.workspaceDir(id), "research-outcomes.jsonl"); }
  researchReceiptsFile() { return path.join(this.personalRoot, "research-receipts.json"); }
  sessionFile() { return path.join(this.personalRoot, "sessions.jsonl"); }
  lockPath(name = "write") { return path.join(this.root, ".locks", `${name}.lock`); }
  readWorkspace(id) { const record = this.readCanonical(this.workspaceFile(id)); validateMetadata(record.data, "workspace", id); return record; }
  readStage(id, stage) { const record = this.readCanonical(this.stageFile(id, stage)); validateMetadata(record.data, "stage", id, stage); return record; }
  readStageExecution(id, stage) {
    try { return validateExecutionRecord(JSON.parse(fs.readFileSync(this.stageExecutionFile(id, stage), "utf8")), id, stage); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      if (error.code === ERROR_CODES.STORAGE_ERROR) throw error;
      fail(ERROR_CODES.STORAGE_ERROR, "Invalid stage execution state", { cause: error.message });
    }
  }
  writeStageExecution(id, stage, record) {
    this.assertWriteAllowed();
    validateExecutionRecord(record, id, stage);
    atomicWrite(this.stageExecutionFile(id, stage), `${JSON.stringify(record, null, 2)}\n`);
  }
  readKnowledge(id) { try { return fs.readFileSync(this.knowledgeFile(id), "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; } }
  transactionFile() { return path.join(this.root, ".locks", "transaction.json"); }
  writeTransaction(snapshot) { this.assertWriteAllowed(); atomicWrite(this.transactionFile(), JSON.stringify({ schema: 1, files: snapshot.files.map((item) => ({ file: item.file, content: item.content.toString("base64") })), externalRoots: snapshot.externalRoots }) + "\n"); }
  clearTransaction() { this.assertWriteAllowed(); fs.rmSync(this.transactionFile(), { force: true }); }
  recoverTransaction() {
    this.assertWriteAllowed();
    if (!fs.existsSync(this.transactionFile())) return;
    const journalStat = fs.lstatSync(this.transactionFile());
    if (journalStat.isSymbolicLink() || !journalStat.isFile()) fail(ERROR_CODES.STORAGE_ERROR, "Invalid transaction journal path");
    let journal;
    try { journal = JSON.parse(fs.readFileSync(this.transactionFile(), "utf8")); } catch { fail(ERROR_CODES.STORAGE_ERROR, "Invalid transaction journal"); }
    if (!journal || journal.schema !== 1 || !Array.isArray(journal.files) || !Array.isArray(journal.externalRoots) || journal.files.some((item) => !item || Object.keys(item).some((key) => !["file", "content"].includes(key)) || typeof item.file !== "string" || typeof item.content !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.content)) || new Set(journal.files.map((item) => item.file)).size !== journal.files.length) fail(ERROR_CODES.STORAGE_ERROR, "Invalid transaction journal");
    const rootPrefix = `${this.root}${path.sep}`;
    const personalPrefix = `${this.personalRoot}${path.sep}`;
    for (const item of journal.files) {
      const resolved = path.resolve(item.file);
      if ((!resolved.startsWith(rootPrefix) && !resolved.startsWith(personalPrefix)) || resolved === path.join(this.root, ".locks") || resolved.startsWith(`${this.root}${path.sep}.locks${path.sep}`) || (fs.existsSync(resolved) && !fs.lstatSync(resolved).isFile())) fail(ERROR_CODES.STORAGE_ERROR, "Transaction journal path is outside storage roots");
    }
    const externalRoots = this.personalRoot.startsWith(rootPrefix) ? [] : [this.personalRoot];
    this.assertNoSymlinks();
    this.restore({ files: journal.files.map((item) => ({ file: item.file, content: Buffer.from(item.content, "base64") })), externalRoots });
    this.clearTransaction();
  }
  snapshot() {
    const files = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dir === this.root && entry.name === ".locks") continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile()) files.push({ file, content: fs.readFileSync(file) });
      }
    };
    walk(this.root);
    const rootPrefix = `${this.root}${path.sep}`;
    const externalPersonalRoot = !this.personalRoot.startsWith(rootPrefix) && this.personalRoot !== this.root;
    if (externalPersonalRoot) walk(this.personalRoot);
    return { files, externalRoots: externalPersonalRoot ? [this.personalRoot] : [] };
  }
  assertSafeRoots() {
    const check = (target) => {
      const parsed = path.parse(target);
      let current = parsed.root;
      for (const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        try {
          if (fs.lstatSync(current).isSymbolicLink()) fail(ERROR_CODES.STORAGE_ERROR, `Symlink path component is not supported: ${current}`);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          break;
        }
      }
    };
    check(this.root);
    check(this.personalRoot);
    const locks = path.join(this.root, ".locks");
    try {
      const stat = fs.lstatSync(locks);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail(ERROR_CODES.STORAGE_ERROR, `Invalid lock directory: ${locks}`);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  assertNoSymlinks() {
    if (this.#readScope) return;
    this.assertSafeRoots();
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (dir === this.root && entry.name === ".locks") {
          if (entry.isSymbolicLink() || !entry.isDirectory()) fail(ERROR_CODES.STORAGE_ERROR, `Invalid lock directory: ${path.join(dir, entry.name)}`);
          continue;
        }
        const file = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) fail(ERROR_CODES.STORAGE_ERROR, `Symlinks are not supported in work-context storage: ${file}`);
        if (entry.isDirectory()) walk(file);
      }
    };
    walk(this.root);
    if (this.personalRoot !== this.root && !this.personalRoot.startsWith(`${this.root}${path.sep}`)) walk(this.personalRoot);
  }
  restore(snapshot) {
    this.assertWriteAllowed();
    const keep = path.join(this.root, ".locks");
    if (fs.existsSync(this.root)) {
      for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (path.join(this.root, entry.name) !== keep) fs.rmSync(path.join(this.root, entry.name), { recursive: true, force: true });
      }
    }
    const existing = new Set(snapshot.files.map((item) => item.file));
    for (const root of snapshot.externalRoots) {
      if (!fs.existsSync(root)) continue;
      const removeNew = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) removeNew(file);
          else if (entry.isFile() && !existing.has(file)) fs.rmSync(file, { force: true });
        }
      };
      removeNew(root);
    }
    for (const item of snapshot.files) {
      ensure(path.dirname(item.file));
      fs.writeFileSync(item.file, item.content);
    }
  }
  readCanonical(file) { try { return parseFrontmatter(fs.readFileSync(file, "utf8")); } catch (error) { if (error.code === "ENOENT") fail(ERROR_CODES.NOT_FOUND, `Missing ${file}`); throw error; } }
  writeMarkdown(file, data, body) { this.assertWriteAllowed(); atomicWrite(file, renderMarkdown(data, body)); }
  appendEvents(events) {
    this.assertWriteAllowed();
    ensure(path.dirname(this.sessionFile()));
    const current = fs.existsSync(this.sessionFile()) ? fs.readFileSync(this.sessionFile(), "utf8") : "";
    let previousTimestamp = current.trim().split("\n").filter(Boolean).at(-1);
    previousTimestamp = previousTimestamp ? JSON.parse(previousTimestamp).occurred_at : null;
    const monotonic = events.map((item) => {
      const currentTime = Date.parse(item.occurred_at);
      const previousTime = previousTimestamp ? Date.parse(previousTimestamp) : null;
      if (previousTime !== null && currentTime < previousTime) {
        item.occurred_at = new Date(previousTime + 1).toISOString();
      }
      previousTimestamp = item.occurred_at;
      return item;
    });
    atomicWrite(this.sessionFile(), current + monotonic.map((item) => JSON.stringify(item)).join("\n") + "\n");
  }
  readEvents() {
    if (this.#readScope?.eventsLoaded) return this.#readScope.events.map((item) => ({ ...item, data: { ...item.data } }));
    this.assertNoSymlinks();
    try {
      const events = fs.readFileSync(this.sessionFile(), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      validateEventStream(events);
      if (this.#readScope) {
        this.#readScope.events = Object.freeze(events.map((item) => Object.freeze({ ...item, data: Object.freeze({ ...item.data }) })));
        this.#readScope.eventsLoaded = true;
        return this.#readScope.events.map((item) => ({ ...item, data: { ...item.data } }));
      }
      return events;
    } catch (error) {
      if (error.code === "ENOENT") {
        if (this.#readScope) {
          this.#readScope.events = Object.freeze([]);
          this.#readScope.eventsLoaded = true;
        }
        return [];
      }
      if (error.code === ERROR_CODES.STORAGE_ERROR) throw error;
      fail(ERROR_CODES.STORAGE_ERROR, "Invalid session event log", { cause: error.message });
    }
  }
}

export function loadConfig(projectRoot, configFile = path.resolve(projectRoot, ".work-context", "config.yaml")) {
  if (!fs.existsSync(configFile)) return {};
  const data = Object.assign(Object.create(null), { storage: Object.create(null), title: Object.create(null), tracker: Object.create(null), notifications: Object.create(null), capability_profiles: Object.create(null), delivery: Object.create(null), knowledge: Object.create(null) });
  let section = null;
  for (const line of fs.readFileSync(configFile, "utf8").split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = line.match(/^(\s*)([\w-]+):\s*(.*)$/); if (!match) fail(ERROR_CODES.STORAGE_ERROR, "Invalid config syntax");
    if (!match[1]) { section = match[3] ? null : match[2]; if (match[3]) data[match[2]] = scalarConfig(match[3]); else if (!data[match[2]] || typeof data[match[2]] !== "object") data[match[2]] = Object.create(null); continue; }
    if (section && data[section] && typeof data[section] === "object") data[section][match[2]] = scalarConfig(match[3]);
  }
  if (Object.keys(data).some((key) => !["schema", "storage", "title", "tracker", "notifications", "capability_profiles", "delivery", "knowledge"].includes(key)) || Object.keys(data.storage).some((key) => !["mode", "root", "personal_root"].includes(key)) || Object.keys(data.title).some((key) => key !== "issue_prefix") || Object.keys(data.tracker).some((key) => key !== "provider") || !data.notifications || typeof data.notifications !== "object" || Array.isArray(data.notifications) || Object.keys(data.notifications).some((key) => key !== "desktop") || !data.capability_profiles || typeof data.capability_profiles !== "object" || Array.isArray(data.capability_profiles) || Object.keys(data.capability_profiles).some((key) => key !== "mode") || (data.capability_profiles.mode !== undefined && !["advisory", "off"].includes(data.capability_profiles.mode)) || !data.delivery || typeof data.delivery !== "object" || Array.isArray(data.delivery) || Object.keys(data.delivery).some((key) => key !== "secret_path_patterns") || !data.knowledge || typeof data.knowledge !== "object" || Array.isArray(data.knowledge) || Object.keys(data.knowledge).some((key) => key !== "drift_enforcement") || (data.knowledge.drift_enforcement !== undefined && !["warn", "block"].includes(data.knowledge.drift_enforcement)) || data.schema !== 1 || !data.storage || !["personal", "shared-git", "hybrid"].includes(data.storage.mode) || typeof data.storage.root !== "string" || typeof data.storage.personal_root !== "string" || !data.title || !["none", "short", "full"].includes(data.title.issue_prefix) || !data.tracker || (data.tracker.provider !== null && typeof data.tracker.provider !== "string") || (data.notifications.desktop !== undefined && typeof data.notifications.desktop !== "boolean")) fail(ERROR_CODES.STORAGE_ERROR, "Invalid work-context config");
  data.capability_profiles.mode ||= "advisory";
  data.delivery.secret_path_patterns = validateSecretPathPatterns(data.delivery.secret_path_patterns || []);
  data.knowledge.drift_enforcement ||= "warn";
  return data;
}
const scalarConfig = (value) => {
  if (value === "null") return null;
  if (value === "[]") return [];
  if (value === "{}") return {};
  if (/^(true|false)$/.test(value)) return value === "true";
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
};
export const defaultConfig = () => `schema: 1\nstorage:\n  mode: hybrid\n  root: .work-context\n  personal_root: .work-context/local\ntitle:\n  issue_prefix: short\ntracker:\n  provider: null\nnotifications:\n  desktop: true\ndelivery:\n  secret_path_patterns: []\nknowledge:\n  drift_enforcement: warn\n`;
