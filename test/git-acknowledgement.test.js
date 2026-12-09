import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { WorkContext } from "../src/index.js";
import { ERROR_CODES } from "../src/errors.js";
import tools from "../src/tool-definitions.js";

const git = (root, args, options = {}) => execFileSync("git", args, { cwd: root, encoding: "utf8", ...options });
const cleanup = (root) => fs.rmSync(root, { recursive: true, force: true });
const makeRepository = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-context-acknowledgement-test-"));
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Acknowledgement Test"]);
  git(root, ["config", "user.email", "acknowledgement@example.test"]);
  fs.writeFileSync(path.join(root, ".gitignore"), ".work-context/local/\n");
  fs.writeFileSync(path.join(root, "app.txt"), "initial\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "initial"]);
  return root;
};
const activeContext = (root, sessionId = "session-1") => {
  const context = WorkContext.open(root, { actor: "test" });
  context.createWorkspace("Acknowledgement", { workspace: "990001", sessionId, opencodeSessionId: `oc-${sessionId}` });
  return context;
};
const commit = (root, message = "advance") => {
  fs.writeFileSync(path.join(root, "app.txt"), `${message}\n`);
  git(root, ["add", "app.txt"]);
  git(root, ["commit", "-qm", message]);
  return git(root, ["rev-parse", "HEAD"]).trim();
};

test("acknowledges short and full current-HEAD commit hashes without changing canonical state", () => {
  const root = makeRepository();
  try {
    const context = activeContext(root);
    const before = fs.readFileSync(path.join(root, ".work-context", "990001", "workspace.md"));
    const first = commit(root, "first");
    assert.deepEqual(context.acknowledgeCommit("990001", "01", "session-1", first.slice(0, 7)).data, { acknowledged: true, commit: first });
    const second = commit(root, "second");
    assert.deepEqual(context.acknowledgeCommit("990001", "01", "session-1", second).data, { acknowledged: true, commit: second });
    assert.deepEqual(fs.readFileSync(path.join(root, ".work-context", "990001", "workspace.md")), before);
    assert.equal(fs.existsSync(path.join(root, ".work-context", "local", "candidates")), false);
  } finally { cleanup(root); }
});

test("rejects invalid, missing, and non-HEAD commit hashes", () => {
  const root = makeRepository();
  try {
    const context = activeContext(root);
    const initial = git(root, ["rev-parse", "HEAD"]).trim();
    const current = commit(root);
    for (const value of ["not-a-hash", "dead", "0".repeat(40)]) {
      assert.throws(() => context.acknowledgeCommit("990001", "01", "session-1", value), (error) => error.code === ERROR_CODES.GIT_ACKNOWLEDGEMENT_INVALID_SHA);
    }
    assert.throws(() => context.acknowledgeCommit("990001", "01", "session-1", initial), (error) => error.code === ERROR_CODES.GIT_ACKNOWLEDGEMENT_NOT_HEAD);
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), current);
  } finally { cleanup(root); }
});

test("rejects changed branches, rewritten history, detached HEAD, and active Git operations", () => {
  const root = makeRepository();
  try {
    let context = activeContext(root);
    const head = commit(root, "branch change");
    git(root, ["checkout", "-qb", "other"]);
    assert.throws(() => context.acknowledgeCommit("990001", "01", "session-1", head), (error) => error.code === ERROR_CODES.GIT_ACKNOWLEDGEMENT_REF_CHANGED);

    const branch = git(root, ["symbolic-ref", "--short", "HEAD"]).trim();
    git(root, ["checkout", "-q", branch]);
    context.startSession("990001", "01", { sessionId: "session-2", takeover: true });
    const advanced = commit(root, "rewritten");
    git(root, ["reset", "--hard", "HEAD~2"]);
    const rewritten = commit(root, "replacement");
    assert.throws(() => context.acknowledgeCommit("990001", "01", "session-2", rewritten), (error) => error.code === ERROR_CODES.GIT_ACKNOWLEDGEMENT_NON_FAST_FORWARD);
    assert.notEqual(advanced, rewritten);

    context.startSession("990001", "01", { sessionId: "session-3", takeover: true });
    const detached = commit(root, "detached");
    git(root, ["checkout", "--detach", "-q"]);
    assert.throws(() => context.acknowledgeCommit("990001", "01", "session-3", detached), (error) => error.code === ERROR_CODES.GIT_ACKNOWLEDGEMENT_DETACHED_HEAD);

    git(root, ["checkout", "-q", branch]);
    context.startSession("990001", "01", { sessionId: "session-4", takeover: true });
    const operation = commit(root, "operation");
    fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), operation + "\n");
    assert.throws(() => context.acknowledgeCommit("990001", "01", "session-4", operation), (error) => error.code === ERROR_CODES.GIT_ACKNOWLEDGEMENT_GIT_OPERATION);
  } finally { cleanup(root); }
});

test("checkpoints are isolated per concurrent active session and the structured tool uses the active OpenCode session", async () => {
  const root = makeRepository();
  try {
    const context = activeContext(root, "first");
    context.addStage("990001", "Concurrent stage", { prompt: "Continue independently." });
    context.startSession("990001", "02", { sessionId: "second", opencodeSessionId: "oc-second" });
    const head = commit(root, "shared commit");
    assert.deepEqual(context.acknowledgeCommit("990001", "02", "second", head.slice(0, 7)).data, { acknowledged: true, commit: head });
    assert.deepEqual(context.acknowledgeCommit("990001", "01", "first", head).data, { acknowledged: true, commit: head });

    const toolResult = JSON.parse((await tools.work_context_acknowledge_commit.execute({ sha: head }, {
      directory: root, worktree: root, sessionID: "oc-second", metadata: async () => {},
    })).output);
    assert.equal(toolResult.ok, true);
    assert.equal(toolResult.data.commit, head);

    context.handoff("990001", "02", "second");
    context.startSession("990001", "02", { sessionId: "second-resumed", opencodeSessionId: "oc-second" });
    const resumedHead = commit(root, "resumed session commit");
    const resumedResult = JSON.parse((await tools.work_context_acknowledge_commit.execute({ sha: resumedHead }, {
      directory: root, worktree: root, sessionID: "oc-second", metadata: async () => {},
    })).output);
    assert.equal(resumedResult.ok, true);
    assert.equal(resumedResult.data.commit, resumedHead);
  } finally { cleanup(root); }
});

test("non-Git sessions remain usable and acknowledgement requires their missing checkpoint", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-context-acknowledgement-no-git-"));
  try {
    const context = activeContext(root);
    assert.throws(() => context.acknowledgeCommit("990001", "01", "session-1", "abcd"), (error) => error.code === ERROR_CODES.GIT_ACKNOWLEDGEMENT_CHECKPOINT_MISSING);
  } finally { cleanup(root); }
});

test("direct commit acknowledgement satisfies one exact startup per-item Current", () => {
  const root = makeRepository();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Per-item acknowledgement", { workspace: "990002", sessionId: "planning", mode: "startup" });
    context.handoff("990002", "01", "planning");
    context.addStage("990002", "Implementation", { prompt: "Implement and publish Current." });
    context.setWorkspaceCommitMode("990002", "per_item");
    context.startSession("990002", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation" });
    const execution = context.replaceStageExecution("990002", "02", "implementation", 0, { remaining: ["First change", "Second change"] }).data;
    const head = commit(root, "first item");

    assert.throws(() => context.completeCurrentExecution("990002", "02", "implementation", execution.revision), (error) => error.code === ERROR_CODES.EXECUTION_PUBLICATION_REQUIRED);
    const acknowledged = context.acknowledgeCommit("990002", "02", "implementation", head).data;
    assert.equal(acknowledged.publication.current_item_id, execution.current.id);
    assert.equal(acknowledged.publication.execution_revision, execution.revision);
    fs.writeFileSync(path.join(root, "indexed.txt"), "keep staged\n");
    git(root, ["add", "indexed.txt"]);
    fs.writeFileSync(path.join(root, "wip.txt"), "keep untracked\n");
    const indexBefore = fs.readFileSync(path.join(root, ".git", "index"));
    const completed = context.completeCurrentExecution("990002", "02", "implementation", execution.revision).data;
    assert.equal(completed.current.text, "Second change");
    assert.equal(completed.completion_commit.previous_head, head);
    assert.equal(completed.completion_commit.publication_commit, head);
    assert.equal(completed.completion_commit.current_item_id, execution.current.id);
    assert.equal(completed.completion_commit.execution_revision, completed.revision);
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), completed.completion_commit.commit);
    assert.equal(git(root, ["rev-parse", "HEAD^"]).trim(), head);
    assert.equal(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).trim(), ".work-context/990002/stages/02.execution.json");
    assert.match(git(root, ["show", "-s", "--format=%B", "HEAD"]), new RegExp(`Work-Context-Item: ${execution.current.id}`));
    assert.match(git(root, ["show", "-s", "--format=%B", "HEAD"]), new RegExp(`Work-Context-Publication: ${head}`));
    assert.notDeepEqual(fs.readFileSync(path.join(root, ".git", "index")), indexBefore);
    assert.match(git(root, ["diff", "--cached", "--name-only"]), /indexed\.txt/);
    assert.equal(fs.readFileSync(path.join(root, "indexed.txt"), "utf8"), "keep staged\n");
    assert.equal(fs.readFileSync(path.join(root, "wip.txt"), "utf8"), "keep untracked\n");
    assert.equal(git(root, ["status", "--short", "--", ".work-context/990002/stages/02.execution.json"]), "");
    const completionHead = completed.completion_commit.commit;
    assert.throws(() => context.completeCurrentExecution("990002", "02", "implementation", completed.revision), (error) => error.code === ERROR_CODES.EXECUTION_PUBLICATION_REQUIRED);
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), completionHead);
  } finally { cleanup(root); }
});

test("per-item completion rolls back the ledger when the branch changes before publication", () => {
  const root = makeRepository();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Completion race", { workspace: "990003", sessionId: "planning", mode: "startup" });
    context.handoff("990003", "01", "planning");
    context.addStage("990003", "Implementation", { prompt: "Implement Current." });
    context.setWorkspaceCommitMode("990003", "per_item");
    context.startSession("990003", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation-race" });
    const execution = context.replaceStageExecution("990003", "02", "implementation", 0, { remaining: ["Change app"] }).data;
    const publication = commit(root, "published work");
    context.acknowledgeCommit("990003", "02", "implementation", publication);

    assert.throws(() => context.completeCurrentExecution("990003", "02", "implementation", execution.revision, {
      beforeCompletionUpdateRef: () => {
        const current = git(root, ["rev-parse", "HEAD"]).trim();
        const concurrent = git(root, ["commit-tree", `${current}^{tree}`, "-p", current], { input: "concurrent commit\n" }).trim();
        const branch = git(root, ["symbolic-ref", "HEAD"]).trim();
        git(root, ["update-ref", branch, concurrent, current]);
      },
    }), (error) => error.code === ERROR_CODES.EXECUTION_COMPLETION_REF_RACE);

    assert.equal(context.readStageExecution("990003", "02").data.revision, execution.revision);
    assert.equal(context.readStageExecution("990003", "02").data.current.id, execution.current.id);
    assert.equal(git(root, ["log", "-1", "--format=%s"]).trim(), "concurrent commit");
  } finally { cleanup(root); }
});

test("per-item completion compensates a post-publication storage failure", () => {
  const root = makeRepository();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Completion rollback", { workspace: "990004", sessionId: "planning", mode: "startup" });
    context.handoff("990004", "01", "planning");
    context.addStage("990004", "Implementation", { prompt: "Implement Current." });
    context.setWorkspaceCommitMode("990004", "per_item");
    context.startSession("990004", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation-rollback" });
    const execution = context.replaceStageExecution("990004", "02", "implementation", 0, { remaining: ["Change app"] }).data;
    const publication = commit(root, "published work");
    context.acknowledgeCommit("990004", "02", "implementation", publication);

    assert.throws(() => context.completeCurrentExecution("990004", "02", "implementation", execution.revision, {
      afterCompletionUpdateRef: () => { throw new Error("injected failure"); },
    }), /injected failure/);

    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), publication);
    assert.equal(context.readStageExecution("990004", "02").data.revision, execution.revision);
    assert.equal(context.readStageExecution("990004", "02").data.current.id, execution.current.id);
  } finally { cleanup(root); }
});

test("per-item completion rejects an active Git operation before changing execution", () => {
  const root = makeRepository();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Unsafe completion", { workspace: "990005", sessionId: "planning", mode: "startup" });
    context.handoff("990005", "01", "planning");
    context.addStage("990005", "Implementation", { prompt: "Implement Current." });
    context.setWorkspaceCommitMode("990005", "per_item");
    context.startSession("990005", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation-unsafe" });
    const execution = context.replaceStageExecution("990005", "02", "implementation", 0, { remaining: ["Change app"] }).data;
    const publication = commit(root, "published work");
    context.acknowledgeCommit("990005", "02", "implementation", publication);
    fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), `${publication}\n`);

    assert.throws(
      () => context.completeCurrentExecution("990005", "02", "implementation", execution.revision),
      (error) => error.code === ERROR_CODES.EXECUTION_COMPLETION_UNSAFE_GIT_STATE,
    );
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), publication);
    assert.equal(context.readStageExecution("990005", "02").data.revision, execution.revision);
    assert.equal(context.readStageExecution("990005", "02").data.current.id, execution.current.id);
  } finally { cleanup(root); }
});

test("per-item completion retains recovery state when the checked-out branch changes after publication", () => {
  const root = makeRepository();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Branch switch", { workspace: "990007", sessionId: "planning", mode: "startup" });
    context.handoff("990007", "01", "planning");
    context.addStage("990007", "Implementation", { prompt: "Implement Current." });
    context.setWorkspaceCommitMode("990007", "per_item");
    context.startSession("990007", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation-switch" });
    const execution = context.replaceStageExecution("990007", "02", "implementation", 0, { remaining: ["Change app"] }).data;
    const publication = commit(root, "published work");
    context.acknowledgeCommit("990007", "02", "implementation", publication);

    const completed = context.completeCurrentExecution("990007", "02", "implementation", execution.revision, {
      beforeCompletionIndexSync: (published) => {
        git(root, ["update-ref", "refs/heads/switched", published.previous_head]);
        git(root, ["symbolic-ref", "HEAD", "refs/heads/switched"]);
      },
    }).data;

    assert.equal(git(root, ["symbolic-ref", "--short", "HEAD"]).trim(), "switched");
    assert.equal(completed.completion_commit.index_sync.status, "blocked");
    assert.match(completed.completion_commit.index_sync.reason, /^(?:branch|head)_changed$/);
    assert.equal(completed.completion_commit.recovery_cleanup, "pending");
    assert.equal(fs.existsSync(path.join(root, ".work-context", "local", "completion-publication.json")), true);
  } finally { cleanup(root); }
});

test("per-item completion recovers the durable ledger after process termination following ref publication", () => {
  const root = makeRepository();
  try {
    const context = WorkContext.open(root, { actor: "test" });
    context.createWorkspace("Crash recovery", { workspace: "990006", sessionId: "planning", mode: "startup" });
    context.handoff("990006", "01", "planning");
    context.addStage("990006", "Implementation", { prompt: "Implement Current." });
    context.setWorkspaceCommitMode("990006", "per_item");
    context.startSession("990006", "02", { sessionId: "implementation", opencodeSessionId: "oc-implementation-crash" });
    const execution = context.replaceStageExecution("990006", "02", "implementation", 0, { remaining: ["Change app"] }).data;
    const publication = commit(root, "published work");
    context.acknowledgeCommit("990006", "02", "implementation", publication);
    fs.writeFileSync(path.join(root, "indexed.txt"), "unrelated staged work\n");
    git(root, ["add", "indexed.txt"]);

    const moduleUrl = new URL("../src/index.js", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const { WorkContext } = await import(${JSON.stringify(moduleUrl)});
      const context = WorkContext.open(${JSON.stringify(root)}, { actor: "crash-test" });
      context.completeCurrentExecution("990006", "02", "implementation", ${execution.revision}, {
        afterCompletionUpdateRef: () => process.exit(42),
      });
    `], { cwd: root, encoding: "utf8" });
    assert.equal(child.status, 42);
    const completionHead = git(root, ["rev-parse", "HEAD"]).trim();
    assert.notEqual(completionHead, publication);
    assert.equal(fs.existsSync(path.join(root, ".work-context", ".locks", "transaction.json")), true);
    assert.equal(fs.existsSync(path.join(root, ".work-context", "local", "completion-publication.json")), true);

    fs.rmSync(path.join(root, ".work-context", ".locks", "write.lock"), { recursive: true, force: true });
    fs.rmSync(path.join(root, ".work-context", ".locks", "candidate-git.lock"), { recursive: true, force: true });
    const recovered = WorkContext.open(root, { actor: "recovery-test" });
    recovered.renameSession("990006", "02", "implementation", "Recovered completion publication");

    const state = recovered.readStageExecution("990006", "02").data;
    assert.equal(state.revision, execution.revision + 1);
    assert.equal(state.current, null);
    assert.deepEqual(state.completed, ["Change app"]);
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), completionHead);
    assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "indexed.txt");
    assert.equal(git(root, ["diff", "--cached", "--quiet", "HEAD", "--", ".work-context/990006/stages/02.execution.json"], { stdio: "pipe" }), "");
    assert.equal(fs.existsSync(path.join(root, ".work-context", ".locks", "transaction.json")), false);
    assert.equal(fs.existsSync(path.join(root, ".work-context", "local", "completion-publication.json")), false);
  } finally { cleanup(root); }
});
