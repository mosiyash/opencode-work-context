import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import plugin from "../plugin/work-context.js";
import { WorkContext } from "../src/core.js";
import { appendIntegrationNotices, consumeIntegrationNotices, enqueueIntegrationNotice } from "../src/integration-notices.js";
import { event } from "../src/sessions.js";

const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "integration-notices-"));
const remove = (directory) => fs.rmSync(directory, { recursive: true, force: true });
const writeSessions = (directory, events) => {
  const local = path.join(directory, ".work-context", "local");
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, "sessions.jsonl"), `${events.map(JSON.stringify).join("\n")}\n`);
};
const started = (native = "oc-1", workspace = "000001", stage = "01", session = "internal-1") => event("session.started", workspace, stage, 1, session, "test", { summary: "Test", opencode_session_id: native });
const currentItemId = `legacy-${"a".repeat(24)}`;

test("a queued notice is appended for its own active native session", () => {
  const directory = root();
  try {
    writeSessions(directory, [started()]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "a".repeat(40), currentItemId, selectedStages: ["01", "02"] }), true);
    const output = { system: ["base"] };
    appendIntegrationNotices(output.system, consumeIntegrationNotices(directory, "oc-1"));
    assert.equal(output.system.length, 2);
    assert.match(output.system[1], /CC-000001/);
    assert.match(output.system[1], /aaaaaaaa/);
    assert.match(output.system[1], /Other selected stages: 02/);
  } finally { remove(directory); }
});

test("a notice is delivered at most once per native session", () => {
  const directory = root();
  try {
    writeSessions(directory, [started()]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "b".repeat(40), currentItemId }), true);
    assert.equal(consumeIntegrationNotices(directory, "oc-1").length, 1);
    assert.deepEqual(consumeIntegrationNotices(directory, "oc-1"), []);
  } finally { remove(directory); }
});

test("notice delivery recognizes a legacy direct native session ID", () => {
  const directory = root();
  try {
    writeSessions(directory, [event("session.started", "000001", "01", 1, "oc-legacy", "test", { summary: "Legacy" })]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "9".repeat(40), currentItemId }), true);
    const notices = consumeIntegrationNotices(directory, "oc-legacy");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].candidate, "CC-000001");
  } finally { remove(directory); }
});

test("an immutable system array does not consume a pending notice", async () => {
  const directory = root();
  try {
    writeSessions(directory, [started()]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "1".repeat(40), currentItemId }), true);
    const hooks = await plugin({ client: { session: {} }, directory, worktree: directory });
    await hooks["experimental.chat.system.transform"]({ sessionID: "oc-1", model: "test" }, { system: Object.freeze(["base"]) });
    assert.equal(consumeIntegrationNotices(directory, "oc-1").length, 1);
  } finally { remove(directory); }
});

test("the system transform repeats mandatory startup per-item Current policy", async () => {
  const directory = root();
  try {
    const context = WorkContext.open(directory, { actor: "test" });
    context.createWorkspace("Reminder", { workspace: "000001", sessionId: "planning", mode: "startup" });
    context.handoff("000001", "01", "planning");
    context.addStage("000001", "Implementation", { prompt: "Implement Current." });
    context.setWorkspaceCommitMode("000001", "per_item");
    context.startSession("000001", "02", { sessionId: "internal-1", opencodeSessionId: "oc-1" });
    context.replaceStageExecution("000001", "02", "internal-1", 0, { remaining: ["Bounded change"] });
    const hooks = await plugin({ client: { session: {} }, directory, worktree: directory });
    const output = { system: ["base"] };

    await hooks["experimental.chat.system.transform"]({ sessionID: "oc-1", model: "test" }, output);
    assert.equal(output.system.length, 2);
    assert.match(output.system[1], /work only on Current \(Bounded change\)/);
    assert.match(output.system[1], /Native OpenCode Todos do not replace this ledger/);
  } finally { remove(directory); }
});

test("notice consumption does not initialize absent work-context storage", () => {
  const directory = root();
  try {
    assert.deepEqual(consumeIntegrationNotices(directory, "oc-1"), []);
    assert.equal(fs.existsSync(path.join(directory, ".work-context")), false);
  } finally { remove(directory); }
});

test("a notice cannot leak to another active stage", () => {
  const directory = root();
  try {
    writeSessions(directory, [started("oc-1", "000001", "01", "internal-1"), started("oc-2", "000001", "02", "internal-2")]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "d".repeat(40), currentItemId }), true);
    assert.deepEqual(consumeIntegrationNotices(directory, "oc-2"), []);
    assert.equal(consumeIntegrationNotices(directory, "oc-1").length, 1);
  } finally { remove(directory); }
});

test("inactive, split-brain, and malformed state fail closed without cross-stage delivery", () => {
  const directory = root();
  try {
    const first = started();
    writeSessions(directory, [first, event("session.closed", "000001", "01", 1, "internal-1", "test", { reason: "done" })]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "c".repeat(40), currentItemId }), false);

    writeSessions(directory, [first, started("oc-1", "000001", "02", "internal-2")]);
    assert.deepEqual(consumeIntegrationNotices(directory, "oc-1"), []);

    fs.writeFileSync(path.join(directory, ".work-context", "local", "sessions.jsonl"), "not json\n");
    assert.deepEqual(consumeIntegrationNotices(directory, "oc-1"), []);
  } finally { remove(directory); }
});

test("sessions without a native OpenCode association do not block targeted delivery", () => {
  const directory = root();
  try {
    writeSessions(directory, [started(), event("session.started", "000001", "02", 1, "internal-only", "test", { summary: "No native association", opencode_session_id: null })]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "e".repeat(40), currentItemId }), true);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "02", candidate: "CC-000002", commitHash: "4".repeat(40), currentItemId }), false);
    assert.equal(consumeIntegrationNotices(directory, "oc-1").length, 1);
  } finally { remove(directory); }
});

test("notice transport fails closed on an abandoned local lock", () => {
  const directory = root();
  try {
    writeSessions(directory, [started()]);
    const lock = path.join(directory, ".work-context", "local", ".integration-notices.lock");
    fs.mkdirSync(lock);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "f".repeat(40), currentItemId }), false);
    assert.deepEqual(consumeIntegrationNotices(directory, "oc-1"), []);
  } finally { remove(directory); }
});

test("notice transport honors an explicit validated personal storage root", () => {
  const directory = root();
  try {
    const personalRoot = path.join(directory, ".private-work-context");
    fs.mkdirSync(personalRoot, { recursive: true });
    fs.writeFileSync(path.join(personalRoot, "sessions.jsonl"), `${JSON.stringify(started())}\n`);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "2".repeat(40), currentItemId, personalRoot }), true);
    assert.equal(consumeIntegrationNotices(directory, "oc-1", { personalRoot }).length, 1);
    assert.equal(fs.existsSync(path.join(directory, ".work-context", "local", "integration-notices.json")), false);
  } finally { remove(directory); }
});

test("syntactically valid but noncanonical session state fails closed", () => {
  const directory = root();
  try {
    writeSessions(directory, [{ schema: 1, event: "session.started", session_id: "internal-1", workspace: "000001", stage: "01", data: { summary: "Missing canonical fields", opencode_session_id: "oc-1" } }]);
    assert.equal(enqueueIntegrationNotice(directory, { workspace: "000001", stage: "01", candidate: "CC-000001", commitHash: "3".repeat(40), currentItemId }), false);
  } finally { remove(directory); }
});
