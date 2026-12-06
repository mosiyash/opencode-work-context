import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";
import { WorkContext, renderKnowledge } from "../src/index.js";
import { ERROR_CODES } from "../src/errors.js";

const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "work-context-research-"));
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
const setup = () => {
  const dir = root(); git(dir, "init"); git(dir, "config", "user.email", "test@example.com"); git(dir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "anchor.txt"), "one\n"); git(dir, "add", "anchor.txt"); git(dir, "commit", "-m", "initial");
  const context = WorkContext.open(dir, { actor: "test" }); context.createWorkspace("Research", { workspace: "999901", sessionId: "session" });
  return { dir, context };
};
const close = (context, prepared, input) => context.closeResearch("999901", "01", "session", { receiptId: prepared.data.receipt.id, ...input });

test("research closes a technical observation and detects uncommitted and deleted drift", () => {
  const { dir, context } = setup();
  try {
    const prepared = context.prepareResearch("999901", "01", "session", "inspect anchor");
    const created = close(context, prepared, { disposition: "create", summary: "Anchor behavior is established.", knowledge: { title: "Anchor behavior", text: "The anchor is read as text.", sources: ["anchor.txt"], scope: "research", technical: "file-content", anchors: ["anchor.txt"] } });
    assert.equal(created.data.outcome.disposition, "create");
    assert.equal(context.listKnowledge("999901").data[0].freshness, "current");
    fs.writeFileSync(path.join(dir, "anchor.txt"), "two\n");
    const drifted = context.prepareResearch("999901", "01", "session", "anchor behavior");
    assert.deepEqual(drifted.data.drift.changed.map((item) => item.path), ["anchor.txt"]);
    assert.equal(context.listKnowledge("999901").data[0].freshness, "needs_review");
    fs.rmSync(path.join(dir, "anchor.txt"));
    const deleted = context.prepareResearch("999901", "01", "session", "anchor behavior");
    assert.equal(deleted.data.drift.changed[0].deleted, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("research receipts are one-use, session-bound, and expiry removes open state", () => {
  const { dir, context } = setup();
  try {
    const prepared = context.prepareResearch("999901", "01", "session", "no finding");
    close(context, prepared, { disposition: "no_durable_findings", reason: "No reusable conclusion." });
    assert.throws(() => close(context, prepared, { disposition: "no_durable_findings", reason: "again" }), (error) => error.code === ERROR_CODES.RESEARCH_RECEIPT_CONSUMED);
    const second = context.prepareResearch("999901", "01", "session", "expired finding");
    const state = JSON.parse(fs.readFileSync(context.storage.researchReceiptsFile(), "utf8")); state.receipts[0].created_at = "2000-01-01T00:00:00.000Z"; state.receipts[0].expires_at = "2000-01-31T00:00:00.000Z";
    fs.writeFileSync(context.storage.researchReceiptsFile(), `${JSON.stringify(state)}\n`);
    assert.throws(() => close(context, second, { disposition: "no_durable_findings", reason: "late" }), (error) => error.code === ERROR_CODES.RESEARCH_RECEIPT_EXPIRED);
    assert.equal(JSON.parse(fs.readFileSync(context.storage.researchReceiptsFile(), "utf8")).receipts.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("blocking drift policy requires an explicit corrective disposition", () => {
  const { dir, context } = setup();
  try {
    let prepared = context.prepareResearch("999901", "01", "session", "anchor");
    close(context, prepared, { disposition: "create", summary: "Technical fact.", knowledge: { title: "Anchor", text: "One.", sources: ["anchor.txt"], scope: "scope", technical: "file", anchors: ["anchor.txt"] } });
    fs.writeFileSync(path.join(dir, ".work-context", "config.yaml"), "schema: 1\nstorage:\n  mode: hybrid\n  root: .work-context\n  personal_root: .work-context/local\ntitle:\n  issue_prefix: short\ntracker:\n  provider: null\nnotifications:\n  desktop: true\ndelivery:\n  secret_path_patterns: []\nknowledge:\n  drift_enforcement: block\n");
    const blocked = WorkContext.open(dir, { actor: "test", initialize: false }); fs.writeFileSync(path.join(dir, "anchor.txt"), "changed\n");
    prepared = blocked.prepareResearch("999901", "01", "session", "anchor");
    assert.throws(() => close(blocked, prepared, { disposition: "no_durable_findings", reason: "nothing" }), (error) => error.code === ERROR_CODES.RESEARCH_DRIFT_BLOCKED);
    close(blocked, prepared, { disposition: "conflict", summary: "The observation conflicts with current bytes.", knowledgeIds: ["KC-0001"] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("research rejects malformed claims and unsafe anchors without corrupting the ledger", () => {
  const { dir, context } = setup();
  try {
    const prepared = context.prepareResearch("999901", "01", "session", "unsafe anchor");
    assert.throws(() => close(context, prepared, { disposition: "create", summary: "bad", knowledge: { title: "Bad\ntitle", text: "Claim.", sources: ["anchor.txt"] } }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(context.listKnowledge("999901").data.length, 0);
    assert.throws(() => close(context, prepared, { disposition: "create", summary: "bad", knowledge: { title: "Bad", text: "Claim.", sources: ["anchor.txt"], scope: "scope", technical: "file", anchors: ["../anchor.txt"] } }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    fs.symlinkSync("anchor.txt", path.join(dir, "linked.txt"));
    assert.throws(() => close(context, prepared, { disposition: "create", summary: "bad", knowledge: { title: "Bad", text: "Claim.", sources: ["anchor.txt"], scope: "scope", technical: "file", anchors: ["linked.txt"] } }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(context.listKnowledge("999901").data.length, 0);
    fs.symlinkSync(".", path.join(dir, "parent-link"));
    assert.throws(() => close(context, prepared, { disposition: "create", summary: "bad", knowledge: { title: "Bad", text: "Claim.", sources: ["anchor.txt"], scope: "scope", technical: "file", anchors: ["parent-link/anchor.txt"] } }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("prepare reports bounded duplicate, conflicting, and related review candidates", () => {
  const { dir, context } = setup();
  try {
    context.addKnowledge("999901", { title: "Cache policy", kind: "contract", text: "Cache for one minute.", sources: ["test"], scope: "runtime" });
    context.addKnowledge("999901", { title: "Cache policy", kind: "contract", text: "Cache for one minute.", sources: ["test"], scope: "runtime" });
    context.addKnowledge("999901", { title: "Cache policy", kind: "contract", text: "Do not cache.", sources: ["test"], scope: "runtime" });
    context.addKnowledge("999901", { title: "Cache metrics", text: "Measure cache usage.", sources: ["test"] });
    const prepared = context.prepareResearch("999901", "01", "session", "cache policy");
    assert.deepEqual(prepared.data.review.candidates, [{ kind: "contract", title: "Cache policy", scope: null, exact_duplicate_ids: ["KC-0001", "KC-0002"], conflicting_claim_ids: ["KC-0001", "KC-0002", "KC-0003"] }]);
    assert.deepEqual(prepared.data.review.related_ids, ["KC-0004"]);
    const records = context.listKnowledge("999901").data;
    for (const record of records.slice(0, 3)) record.scope = "runtime";
    Object.assign(records[0], { technical: "file", freshness: "current", observedRevision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(), anchors: [{ path: "anchor.txt", digest: createHash("sha256").update(fs.readFileSync(path.join(dir, "anchor.txt"))).digest("hex") }] });
    fs.writeFileSync(context.storage.knowledgeFile("999901"), renderKnowledge(records));
    const confirm = context.prepareResearch("999901", "01", "session", "cache policy");
    assert.throws(() => close(context, confirm, { disposition: "confirm", summary: "Cannot confirm duplicates.", knowledgeId: "KC-0001" }), (error) => error.code === ERROR_CODES.CONFLICT);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("research receipt and outcome stores reject malformed or duplicate canonical state", () => {
  const { dir, context } = setup();
  try {
    fs.writeFileSync(context.storage.researchReceiptsFile(), `${JSON.stringify({ schema: 1, receipts: [{ id: "not-a-uuid" }] })}\n`);
    assert.throws(() => context.prepareResearch("999901", "01", "session", "invalid"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
    fs.writeFileSync(context.storage.researchReceiptsFile(), `${JSON.stringify({ schema: 1, receipts: [] })}\n`);
    const prepared = context.prepareResearch("999901", "01", "session", "outcome");
    close(context, prepared, { disposition: "no_durable_findings", reason: "No finding." });
    const outcome = JSON.parse(fs.readFileSync(context.storage.researchOutcomesFile("999901"), "utf8"));
    fs.writeFileSync(context.storage.researchOutcomesFile("999901"), `${JSON.stringify(outcome)}\n${JSON.stringify(outcome)}\n`);
    assert.throws(() => context.prepareResearch("999901", "01", "session", "invalid outcome"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("research rejects invalid writer session and actor values and treats stored newline tasks as storage errors", () => {
  const { dir, context } = setup();
  try {
    assert.throws(() => context.prepareResearch("999901", "01", " session ", "task"), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    const prepared = context.prepareResearch("999901", "01", "session", "task");
    const normalizedActor = WorkContext.open(dir, { actor: "  review\tactor  ", initialize: false });
    close(normalizedActor, prepared, { disposition: "no_durable_findings", reason: "No finding." });
    assert.equal(JSON.parse(fs.readFileSync(context.storage.researchOutcomesFile("999901"), "utf8")).actor, "review actor");
    const next = context.prepareResearch("999901", "01", "session", "task two");
    const badActor = WorkContext.open(dir, { actor: "x".repeat(501), initialize: false });
    assert.throws(() => close(badActor, next, { disposition: "no_durable_findings", reason: "No finding." }), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    assert.throws(() => context.prepareResearch("999901", "01", "x".repeat(501), "task"), (error) => error.code === ERROR_CODES.INVALID_ARGUMENT);
    const state = JSON.parse(fs.readFileSync(context.storage.researchReceiptsFile(), "utf8")); state.receipts.find((receipt) => receipt.id === next.data.receipt.id).task = "bad\ntask";
    fs.writeFileSync(context.storage.researchReceiptsFile(), `${JSON.stringify(state)}\n`);
    assert.throws(() => context.prepareResearch("999901", "01", "session", "task"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
    fs.writeFileSync(context.storage.researchReceiptsFile(), `${JSON.stringify({ schema: 1, receipts: [] })}\n`);
    const closed = context.prepareResearch("999901", "01", "session", "outcome");
    close(context, closed, { disposition: "no_durable_findings", reason: "No finding." });
    const outcome = JSON.parse(fs.readFileSync(context.storage.researchOutcomesFile("999901"), "utf8").trim().split("\n").at(-1)); outcome.task = "bad\ntask";
    fs.writeFileSync(context.storage.researchOutcomesFile("999901"), `${JSON.stringify(outcome)}\n`);
    assert.throws(() => context.prepareResearch("999901", "01", "session", "outcome"), (error) => error.code === ERROR_CODES.STORAGE_ERROR);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("research receipt detects changed retrieved knowledge and binds closure to its session", () => {
  const { dir, context } = setup();
  try {
    context.addKnowledge("999901", { title: "Known", text: "Original claim.", sources: ["test"] });
    const prepared = context.prepareResearch("999901", "01", "session", "known");
    context.updateKnowledge("999901", "KC-0001", { text: "Changed claim." });
    assert.throws(() => close(context, prepared, { disposition: "no_durable_findings", reason: "No result." }), (error) => error.code === ERROR_CODES.RESEARCH_RECEIPT_STALE);
    context.addStage("999901", "Second", { prompt: "Research." });
    context.startSession("999901", "02", { sessionId: "other" });
    const second = context.prepareResearch("999901", "01", "session", "known");
    assert.throws(() => context.closeResearch("999901", "02", "other", { receiptId: second.data.receipt.id, disposition: "no_durable_findings", reason: "Wrong session." }), (error) => error.code === ERROR_CODES.RESEARCH_RECEIPT_SESSION_MISMATCH);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("confirm preserves a technical claim while update rejects exact duplicates", () => {
  const { dir, context } = setup();
  try {
    let prepared = context.prepareResearch("999901", "01", "session", "anchor");
    close(context, prepared, { disposition: "create", summary: "Technical fact.", knowledge: { title: "Anchor", kind: "contract", text: "Original text.", sources: ["anchor.txt"], scope: "scope", technical: "file", anchors: ["anchor.txt"] } });
    const before = context.listKnowledge("999901").data[0];
    fs.writeFileSync(path.join(dir, "anchor.txt"), "two\n");
    prepared = context.prepareResearch("999901", "01", "session", "anchor");
    close(context, prepared, { disposition: "confirm", summary: "Reobserved.", knowledgeId: "KC-0001", knowledge: { title: "Attempted replacement", text: "Attempted replacement.", scope: "other", technical: "other" } });
    const confirmed = context.listKnowledge("999901").data[0];
    assert.deepEqual({ title: confirmed.title, kind: confirmed.kind, text: confirmed.text, sources: confirmed.sources, scope: confirmed.scope, technical: confirmed.technical }, { title: before.title, kind: before.kind, text: before.text, sources: before.sources, scope: before.scope, technical: before.technical });
    prepared = context.prepareResearch("999901", "01", "session", "second");
    close(context, prepared, { disposition: "create", summary: "Second fact.", knowledge: { title: "Second", kind: "contract", text: "Second text.", sources: ["test"], scope: "other" } });
    prepared = context.prepareResearch("999901", "01", "session", "anchor");
    assert.throws(() => close(context, prepared, { disposition: "update", summary: "Duplicate.", knowledgeId: "KC-0001", knowledge: { title: "Second", scope: "other", technical: "file", sources: ["anchor.txt"], anchors: ["anchor.txt"] } }), (error) => error.code === ERROR_CODES.CONFLICT);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("drift warnings include unreachable revisions and block mode rejects unrelated resolution", () => {
  const { dir, context } = setup();
  try {
    let prepared = context.prepareResearch("999901", "01", "session", "anchor");
    close(context, prepared, { disposition: "create", summary: "Technical fact.", knowledge: { title: "Anchor", text: "Text.", sources: ["anchor.txt"], scope: "scope", technical: "file", anchors: ["anchor.txt"] } });
    context.addKnowledge("999901", { title: "Other", text: "Other text.", sources: ["test"] });
    const records = context.listKnowledge("999901").data; records[0].observedRevision = "0".repeat(40);
    fs.writeFileSync(context.storage.knowledgeFile("999901"), renderKnowledge(records));
    fs.writeFileSync(path.join(dir, "anchor.txt"), "changed\n");
    fs.writeFileSync(path.join(dir, ".work-context", "config.yaml"), "schema: 1\nstorage:\n  mode: hybrid\n  root: .work-context\n  personal_root: .work-context/local\ntitle:\n  issue_prefix: short\ntracker:\n  provider: null\nnotifications:\n  desktop: true\ndelivery:\n  secret_path_patterns: []\nknowledge:\n  drift_enforcement: block\n");
    const blocked = WorkContext.open(dir, { actor: "test", initialize: false });
    prepared = blocked.prepareResearch("999901", "01", "session", "anchor other");
    assert.equal(prepared.data.drift.warnings[0].reason, "observed_revision_unreachable");
    assert.throws(() => close(blocked, prepared, { disposition: "conflict", summary: "Wrong record.", knowledgeIds: ["KC-0002"] }), (error) => error.code === ERROR_CODES.RESEARCH_DRIFT_BLOCKED);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a later agent retrieves persisted findings before repeating project research", () => {
  const { dir, context } = setup();
  try {
    const first = context.prepareResearch("999901", "01", "session", "ordinary acceptance flow");
    close(context, first, {
      disposition: "create",
      summary: "The acceptance flow is now durable.",
      knowledge: {
        title: "Ordinary acceptance flow",
        kind: "procedure",
        text: "Reuse the persisted acceptance flow instead of rediscovering it.",
        sources: ["test/research.test.js"],
      },
    });
    context.handoff("999901", "01", "session");

    const later = WorkContext.open(dir, { actor: "later-agent", initialize: false });
    later.startSession("999901", "01", { sessionId: "later-session" });
    const prepared = later.prepareResearch("999901", "01", "later-session", "ordinary acceptance flow");

    assert.deepEqual(prepared.data.knowledge.map((record) => record.id), ["KC-0001"]);
    assert.equal(prepared.data.knowledge[0].text, "Reuse the persisted acceptance flow instead of rediscovering it.");
    const closed = later.closeResearch("999901", "01", "later-session", {
      receiptId: prepared.data.receipt.id,
      disposition: "no_durable_findings",
      reason: "The persisted finding fully answered the question.",
    });
    assert.equal(closed.data.outcome.disposition, "no_durable_findings");
    assert.equal(later.listKnowledge("999901").data.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
