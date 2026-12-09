import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ERROR_CODES, fail } from "./errors.js";

const git = (root, args, options = {}) => {
  const env = { ...process.env, ...options.env };
  for (const name of options.unsetEnv || []) delete env[name];
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: options.encoding === null ? null : "utf8",
    env,
    input: options.input,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
  if (result.error?.code === "ENOENT") fail(ERROR_CODES.GIT_UNAVAILABLE, "Git executable is unavailable");
  if (result.error?.code === "ENOBUFS") fail(options.code || ERROR_CODES.GIT_UNAVAILABLE, options.message || "Git output exceeded the supported limit", { maxBuffer: options.maxBuffer });
  if (result.error) fail(ERROR_CODES.GIT_UNAVAILABLE, "Cannot execute Git", { cause: result.error.message });
  if (result.status !== 0 && !options.allowFailure) {
    fail(options.code || ERROR_CODES.CANDIDATE_INVALID_PATCH, options.message || "Git operation failed", {
      stderr: String(result.stderr || "").trim(),
    });
  }
  return result;
};

export function repositoryState(projectRoot) {
  const rootResult = git(projectRoot, ["rev-parse", "--show-toplevel"], {
    allowFailure: true,
  });
  if (rootResult.status !== 0) fail(ERROR_CODES.NOT_GIT_REPOSITORY, "Work context is not at a Git repository root");
  const root = fs.realpathSync(rootResult.stdout.trim());
  if (root !== fs.realpathSync(projectRoot)) fail(ERROR_CODES.NOT_GIT_REPOSITORY, "Work context must be at the Git repository root", { repositoryRoot: root });
  const head = git(root, ["rev-parse", "--verify", "HEAD"], {
    allowFailure: true,
  });
  if (head.status !== 0) fail(ERROR_CODES.CANDIDATE_STALE_BASE, "Git repository has no valid HEAD");
  return { root, head: head.stdout.trim() };
}

const assertCommitHash = (value, label) => {
  if (typeof value !== "string" || !/^[0-9a-f]{40,64}$/.test(value)) fail(ERROR_CODES.INVALID_ARGUMENT, `${label} must be a full commit hash`);
  return value;
};

const commitExists = (root, commit) => git(root, ["cat-file", "-e", `${commit}^{commit}`], { allowFailure: true }).status === 0;

export function isCommitAncestor(projectRoot, ancestor, descendant) {
  const repository = repositoryState(projectRoot);
  ancestor = assertCommitHash(ancestor, "Ancestor");
  descendant = assertCommitHash(descendant, "Descendant");
  if (!commitExists(repository.root, ancestor) || !commitExists(repository.root, descendant)) return false;
  return git(repository.root, ["merge-base", "--is-ancestor", ancestor, descendant], { allowFailure: true }).status === 0;
}

export function inspectCommitRange(projectRoot, from, to) {
  const repository = repositoryState(projectRoot);
  from = assertCommitHash(from, "Range start");
  to = assertCommitHash(to, "Range end");
  if (!commitExists(repository.root, from) || !commitExists(repository.root, to) || !isCommitAncestor(repository.root, from, to)) {
    fail(ERROR_CODES.DELIVERY_INVALID_RANGE, "Delivery range must contain available commits in ancestor order", { from, to });
  }
  const commitCount = Number(git(repository.root, ["rev-list", "--count", `${from}..${to}`]).stdout.trim());
  const commits = git(repository.root, ["rev-list", "--reverse", `--skip=${Math.max(0, commitCount - 500)}`, "--max-count=500", `${from}..${to}`]).stdout.trim().split("\n").filter(Boolean);
  const names = git(repository.root, ["diff", "--name-only", "-z", from, to, "--"], {
    encoding: null,
    maxBuffer: 4 * 1024 * 1024,
    code: ERROR_CODES.DELIVERY_RANGE_TOO_LARGE,
    message: "Delivery changed-path output exceeds the supported 4 MiB limit",
  }).stdout.toString("utf8").split("\0").filter(Boolean);
  return {
    from,
    to,
    commit_count: commitCount,
    commits,
    commits_truncated: commitCount > commits.length,
    changed_path_count: names.length,
    changed_paths: names.slice(0, 500),
    paths_truncated: names.length > 500,
  };
}

function withTemporaryIndex(root, base, fn) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "work-context-candidate-"));
  const index = path.join(directory, "index");
  const env = { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" };
  try {
    const baseCheck = git(root, ["cat-file", "-e", `${base}^{commit}`], { allowFailure: true });
    if (baseCheck.status !== 0) fail(ERROR_CODES.CANDIDATE_STALE_BASE, "Candidate base commit is unavailable", { base });
    git(root, ["read-tree", base], { env, code: ERROR_CODES.CANDIDATE_STALE_BASE, message: "Cannot populate the candidate index" });
    return fn(env);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const attachedBranch = (root) => {
  const result = git(root, ["symbolic-ref", "--quiet", "HEAD"], { allowFailure: true });
  const branch = result.stdout.trim();
  return result.status === 0 && branch.startsWith("refs/heads/") ? branch : null;
};

const currentBranch = (root) => {
  const branch = attachedBranch(root);
  if (!branch) {
    fail(ERROR_CODES.CANDIDATE_DETACHED_HEAD, "Candidate commits require an attached local branch");
  }
  return branch;
};

const rejectUnsupportedPatch = (patchText) => {
  if (typeof patchText !== "string" || !patchText.trim()) fail(ERROR_CODES.CANDIDATE_INVALID_PATCH, "A non-empty unified patch is required");
  if (patchText.includes("\0") || /^(?:GIT binary patch|Binary files .* differ)$/m.test(patchText)) {
    fail(ERROR_CODES.CANDIDATE_UNSUPPORTED, "Binary candidate patches are not supported");
  }
  if (/^(?:(?:old|new|new file|deleted file) mode 160000|index [0-9a-f]+\.\.[0-9a-f]+ 160000)$/m.test(patchText)) {
    fail(ERROR_CODES.CANDIDATE_UNSUPPORTED, "Gitlink and submodule candidate patches are not supported");
  }
  if (!/^diff --git a\/.+ b\/.+/m.test(patchText)) fail(ERROR_CODES.CANDIDATE_INVALID_PATCH, "Expected a Git unified patch");
};

const patchFromIndex = (root, base, env) => {
  const result = git(root, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--full-index", "--find-renames", base, "--"], { env });
  rejectUnsupportedPatch(result.stdout);
  return result.stdout;
};

const nulPaths = (value) => value.toString("utf8").split("\0").filter(Boolean);

const indexHash = (content) => createHash("sha256").update(content).digest("hex");

const ordinaryIndexPath = (root) => {
  const result = git(root, ["rev-parse", "--git-path", "index"], { unsetEnv: ["GIT_INDEX_FILE"] });
  return path.resolve(root, result.stdout.trim());
};

const ordinaryIndexTree = (root, index) => {
  const result = git(root, ["write-tree"], {
    env: { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" },
    allowFailure: true,
  });
  return result.status === 0 ? result.stdout.trim() : null;
};

const ordinaryIndexTreeFromContent = (root, index, content) => {
  const temporary = path.join(path.dirname(index), `.work-context-index-${process.pid}-${Date.now()}-${indexHash(content).slice(0, 12)}`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, content);
    fs.closeSync(descriptor);
    descriptor = undefined;
    return ordinaryIndexTree(root, temporary);
  } finally {
    if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {}
    try { fs.rmSync(temporary); } catch {}
  }
};

const ordinaryIndexContentForCommit = (root, fingerprint, commit) => {
  const temporary = path.join(path.dirname(fingerprint.index), `.work-context-index-sync-${process.pid}-${Date.now()}-${fingerprint.content_hash.slice(0, 12)}`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, fingerprint.content);
    fs.closeSync(descriptor);
    descriptor = undefined;
    // Seed from the guarded ordinary index so Git can retain compatible index
    // extensions and sparse/skip-worktree metadata while changing only entries
    // required by the published tree. -i forbids working-tree updates.
    git(root, ["read-tree", "-i", "--reset", commit], {
      env: { GIT_INDEX_FILE: temporary, GIT_OPTIONAL_LOCKS: "0" },
      code: ERROR_CODES.CANDIDATE_COMMIT_FAILED,
      message: "Cannot populate the synchronized ordinary index",
    });
    return fs.readFileSync(temporary);
  } finally {
    if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {}
    try { fs.rmSync(temporary); } catch {}
  }
};

export function diagnoseOrdinaryIndex(projectRoot, options = {}) {
  const repository = repositoryState(projectRoot);
  const index = ordinaryIndexPath(repository.root);
  let content;
  try { content = fs.readFileSync(index); }
  catch (error) {
    return { status: "unavailable", head: repository.head, reason: "index_unreadable", error: error.code || error.message };
  }
  const tree = ordinaryIndexTreeFromContent(repository.root, index, content);
  if (!tree) return { status: "unavailable", head: repository.head, reason: "index_unreadable" };
  const headTree = git(repository.root, ["rev-parse", `${repository.head}^{tree}`]).stdout.trim();
  const diff = git(repository.root, ["diff", "--cached", "--quiet", repository.head, "--"], {
    env: { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" },
    allowFailure: true,
  });
  if (tree === headTree && diff.status === 0) return { status: "clean", head: repository.head, index_tree: tree, head_tree: headTree };
  const limit = Number.isInteger(options.ancestorLimit) && options.ancestorLimit > 0 ? Math.min(options.ancestorLimit, 500) : 100;
  const ancestors = git(repository.root, ["rev-list", `--max-count=${limit}`, repository.head], { allowFailure: true }).stdout.trim().split("\n").filter(Boolean);
  const ancestor = ancestors.find((commit) => git(repository.root, ["rev-parse", `${commit}^{tree}`], { allowFailure: true }).stdout.trim() === tree) || null;
  if (diff.status === 1 && ancestor && ancestor !== repository.head) return {
    status: "stale_ancestor",
    head: repository.head,
    ancestor,
    index_tree: tree,
    head_tree: headTree,
    staged_paths: stagedPaths(repository.root, repository.head, index),
    message: `Ordinary Git index is stale and matches ancestor ${ancestor}.\nHEAD is ${repository.head}.\nCandidate commits may appear as staged rollback.\nNo files were changed.`,
    recovery: "git reset --mixed HEAD",
  };
  return {
    status: diff.status === 1 ? "staged_changes" : "unavailable",
    head: repository.head,
    index_tree: tree,
    head_tree: headTree,
    staged_paths: stagedPaths(repository.root, repository.head, index),
  };
}

const stagedPaths = (root, head, index) => {
  const result = git(root, ["diff", "--cached", "--name-only", "-z", head, "--"], {
    env: { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" },
    encoding: null,
    allowFailure: true,
  });
  return nulPaths(result.stdout || Buffer.alloc(0));
};

function blockedIndex(message, details = {}) {
  fail(ERROR_CODES.COMMIT_BLOCKED_INDEX_CHANGED, message, {
    status: ERROR_CODES.COMMIT_BLOCKED_INDEX_CHANGED,
    commit_created: false,
    index_sync: { status: details.reason === "preexisting_staging" ? "blocked_preexisting_staging" : "not_needed" },
    ...details,
  });
}

export function preflightOrdinaryIndex(projectRoot, head = undefined) {
  const repository = repositoryState(projectRoot);
  head ||= repository.head;
  const index = ordinaryIndexPath(repository.root);
  const lock = `${index}.lock`;
  if (fs.existsSync(lock)) blockedIndex("The ordinary Git index is locked by another process", { reason: "index_locked" });
  let content;
  try { content = fs.readFileSync(index); }
  catch (error) { blockedIndex("The ordinary Git index is unavailable or unreadable", { reason: "index_unreadable", cause: error.code || error.message }); }
  const tree = ordinaryIndexTreeFromContent(repository.root, index, content);
  const headTreeResult = git(repository.root, ["rev-parse", `${head}^{tree}`], { allowFailure: true });
  const diff = git(repository.root, ["diff", "--cached", "--quiet", head, "--"], {
    env: { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" },
    allowFailure: true,
  });
  if (!tree || headTreeResult.status !== 0 || diff.status > 1) {
    blockedIndex("The ordinary Git index could not be validated", { reason: "index_unreadable" });
  }
  const headTree = headTreeResult.stdout.trim();
  if (tree !== headTree || diff.status === 1) {
    const diagnosis = diagnoseOrdinaryIndex(repository.root);
    blockedIndex(diagnosis.status === "stale_ancestor" ? diagnosis.message : "Pre-existing staged changes block exact candidate publication", {
      reason: "preexisting_staging",
      staged_paths: stagedPaths(repository.root, head, index),
      index_tree: tree,
      head_tree: headTree,
      ...(diagnosis.status === "stale_ancestor" ? { stale_ancestor: diagnosis.ancestor, recovery: diagnosis.recovery } : {}),
    });
  }
  return { index, lock, content, content_hash: indexHash(content), tree, head, head_tree: headTree };
}

const ordinaryIndexUnchanged = (root, fingerprint) => {
  let content;
  try { content = fs.readFileSync(fingerprint.index); } catch { return false; }
  return indexHash(content) === fingerprint.content_hash
    && content.equals(fingerprint.content)
    && ordinaryIndexTreeFromContent(root, fingerprint.index, content) === fingerprint.tree;
};

function synchronizeOrdinaryIndex(root, fingerprint, publication, options = {}) {
  let descriptor;
  let ownsLock = false;
  try {
    options.beforeIndexSync?.(publication);
    try {
      descriptor = fs.openSync(fingerprint.lock, "wx", 0o666);
      ownsLock = true;
    } catch (error) {
      if (error.code === "EEXIST") return { status: "skipped_concurrent_change", reason: "index_locked" };
      throw error;
    }
    if (attachedBranch(root) !== publication.branch) return { status: "skipped_concurrent_change", reason: "branch_changed" };
    const publishedTip = git(root, ["rev-parse", "--verify", publication.branch], { allowFailure: true }).stdout.trim();
    if (publishedTip !== publication.commit) return { status: "skipped_concurrent_change", reason: "head_changed" };
    if (!ordinaryIndexUnchanged(root, fingerprint)) return { status: "skipped_concurrent_change", reason: "index_changed" };
    options.failIndexSync?.(publication);
    const content = ordinaryIndexContentForCommit(root, fingerprint, publication.commit);
    fs.writeFileSync(descriptor, content);
    fs.fsyncSync(descriptor);
    if (attachedBranch(root) !== publication.branch) return { status: "skipped_concurrent_change", reason: "branch_changed" };
    const tipBeforeRename = git(root, ["rev-parse", "--verify", publication.branch], { allowFailure: true }).stdout.trim();
    if (tipBeforeRename !== publication.commit) return { status: "skipped_concurrent_change", reason: "head_changed" };
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(fingerprint.lock, fingerprint.index);
    ownsLock = false;
    const cached = git(root, ["diff", "--cached", "--quiet", publication.commit, "--"], {
      env: { GIT_INDEX_FILE: fingerprint.index, GIT_OPTIONAL_LOCKS: "0" },
      allowFailure: true,
    });
    if (cached.status !== 0 || ordinaryIndexTree(root, fingerprint.index) !== publication.tree) {
      throw new Error("The synchronized ordinary index does not match the published commit");
    }
    return { status: "synced", previous_tree: fingerprint.tree, new_tree: publication.tree };
  } catch (error) {
    return { status: "failed", previous_tree: fingerprint.tree, new_tree: publication.tree, error: error.message };
  } finally {
    if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {}
    if (ownsLock) try { fs.rmSync(fingerprint.lock); } catch {}
  }
}

export function synchronizePublishedIndex(projectRoot, prepared, options = {}) {
  if (!prepared?.fingerprint || !prepared?.publication) fail(ERROR_CODES.INVALID_ARGUMENT, "A verified published-index synchronization token is required");
  return synchronizeOrdinaryIndex(projectRoot, prepared.fingerprint, prepared.publication, options);
}

export function recoverPublishedIndex(projectRoot, pending) {
  const repository = repositoryState(projectRoot);
  if (!pending || pending.schema !== 1 || typeof pending.branch !== "string" || !pending.branch.startsWith("refs/heads/")
    || !/^[0-9a-f]{40,64}$/.test(pending.commit || "") || !/^[0-9a-f]{40,64}$/.test(pending.previous_head || "")
    || !/^[0-9a-f]{64}$/.test(pending.content_hash || "") || !/^[0-9a-f]{40,64}$/.test(pending.index_tree || "")) {
    fail(ERROR_CODES.STORAGE_ERROR, "Invalid pending ordinary-index synchronization record");
  }
  const tipResult = git(repository.root, ["rev-parse", "--verify", pending.branch], { allowFailure: true });
  if (tipResult.status !== 0) return { status: "not_needed", reason: "branch_unavailable" };
  const tip = tipResult.stdout.trim();
  if (!isCommitAncestor(repository.root, pending.commit, tip)) return { status: "not_needed", reason: "commit_not_reachable" };
  const index = ordinaryIndexPath(repository.root);
  let content;
  try { content = fs.readFileSync(index); }
  catch (error) { return { status: "failed", reason: "index_unreadable", error: error.code || error.message }; }
  if (indexHash(content) !== pending.content_hash || ordinaryIndexTreeFromContent(repository.root, index, content) !== pending.index_tree) {
    return { status: "skipped_concurrent_change", reason: "index_changed" };
  }
  const tree = git(repository.root, ["rev-parse", `${tip}^{tree}`]).stdout.trim();
  return synchronizeOrdinaryIndex(repository.root, {
    index,
    lock: `${index}.lock`,
    content,
    content_hash: pending.content_hash,
    tree: pending.index_tree,
  }, { branch: pending.branch, previous_head: pending.previous_head, commit: tip, tree });
}
const unsafeName = (relative) => {
  const parts = relative.split("/");
  const name = parts.at(-1).toLowerCase();
  if (parts.some((part) => ["node_modules", "coverage", ".cache", ".next", ".nuxt", ".output", "vendor"].includes(part))
    || ["dist", "build", "tmp"].includes(parts[0]) || /\.(?:log|tmp|swp)$/.test(name)) return "generated_or_local";
  if (relative === ".work-context/local" || relative.startsWith(".work-context/local/")) return "local_only";
  if (name === ".env" || name.startsWith(".env.") || /(?:^|[._-])(secret|secrets|credential|credentials|private)(?:[._-]|$)/.test(name)
    || /\.(?:pem|key|p12|pfx)$/i.test(name) || ["id_rsa", "id_ed25519"].includes(name)) return "potential_secret";
  return null;
};

const secretContent = (root, relative) => {
  const absolute = path.join(root, relative);
  let stat;
  try { stat = fs.statSync(absolute); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
  if (!stat.isFile() || stat.size > 1024 * 1024) return false;
  const content = fs.readFileSync(absolute);
  if (content.includes(0)) return false;
  const text = content.toString("utf8");
  return /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)
    || /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/.test(text)
    || /\b(?:ghp|github_pat|glpat)-?[A-Za-z0-9_]{20,}\b/.test(text)
    || /(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["']?(?!example|placeholder|changeme)[A-Za-z0-9_+/.=-]{12,}/i.test(text);
};

function nestedRepository(root, relative) {
  let absolute = path.join(root, relative);
  while (absolute !== root) {
    if (fs.existsSync(absolute) && fs.statSync(absolute).isDirectory()) {
      const result = git(absolute, ["rev-parse", "--show-toplevel"], { allowFailure: true });
      if (result.status === 0 && fs.realpathSync(result.stdout.trim()) !== root) return true;
    }
    absolute = path.dirname(absolute);
  }
  return false;
}

const gitOperation = (root) => {
  const result = git(root, ["rev-parse", "--git-dir"], { allowFailure: true });
  if (result.status !== 0) return "unknown";
  const directory = path.resolve(root, result.stdout.trim());
  return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-apply", "rebase-merge", "sequencer"]
    .find((entry) => fs.existsSync(path.join(directory, entry))) || null;
};

export function gitPublicationSafety(projectRoot) {
  const repository = repositoryState(projectRoot);
  const operation = gitOperation(repository.root);
  const unmerged = git(repository.root, ["ls-files", "--unmerged", "-z"], { encoding: null, env: { GIT_OPTIONAL_LOCKS: "0" } }).stdout;
  return { safe: !operation && !unmerged.length, operation, unmerged: Boolean(unmerged.length) };
}

export function acquireGitIndexGuard(projectRoot, options = {}) {
  const repository = repositoryState(projectRoot);
  const gitDirectory = git(repository.root, ["rev-parse", "--git-dir"]).stdout.trim();
  const lock = path.join(path.resolve(repository.root, gitDirectory), "index.lock");
  let descriptor;
  try { descriptor = fs.openSync(lock, "wx"); }
  catch (error) {
    fail(options.code || ERROR_CODES.CANDIDATE_COMMIT_FAILED, options.message || "The Git index is locked by another operation", { cause: error.code });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { fs.closeSync(descriptor); } catch {}
    try { fs.rmSync(lock, { force: true }); } catch {}
  };
}

export function isCommitReachableFromRef(projectRoot, commit, ref) {
  const repository = repositoryState(projectRoot);
  commit = assertCommitHash(commit, "Commit");
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) fail(ERROR_CODES.INVALID_ARGUMENT, "Git ref must be an attached local branch");
  const tip = git(repository.root, ["rev-parse", "--verify", ref], { allowFailure: true });
  return tip.status === 0 && isCommitAncestor(repository.root, commit, tip.stdout.trim());
}

const explicitExclusion = (relative, exclusions) => exclusions.some((item) => relative === item || relative.startsWith(`${item}/`));

export function inspectCommitAll(root, personalRoot, options = {}) {
  const repository = repositoryState(root);
  const readOnlyEnv = { GIT_OPTIONAL_LOCKS: "0" };
  const operation = gitOperation(repository.root);
  if (operation) fail(ERROR_CODES.COMMIT_ALL_UNSAFE_STATE, "Commit all is unavailable while another Git operation is in progress", { operation });
  const unmerged = git(repository.root, ["ls-files", "--unmerged", "-z"], { encoding: null, env: readOnlyEnv }).stdout;
  if (unmerged.length) fail(ERROR_CODES.COMMIT_ALL_UNSAFE_STATE, "Commit all is unavailable while the Git index contains unresolved conflicts");
  const explicitExclusions = options.excludePaths?.length ? normalizeCandidatePaths(repository.root, personalRoot, options.excludePaths) : [];
  const changed = nulPaths(git(repository.root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "HEAD", "--"], { encoding: null, env: readOnlyEnv }).stdout);
  const untracked = nulPaths(git(repository.root, ["ls-files", "--others", "--exclude-standard", "-z"], { encoding: null, env: readOnlyEnv }).stdout);
  const gitlinks = new Set(nulPaths(git(repository.root, ["ls-files", "--stage", "-z"], { encoding: null, env: readOnlyEnv }).stdout)
    .filter((entry) => entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1)));
  const included = [];
  const excluded = [];
  for (const relative of [...new Set([...changed, ...untracked])].sort()) {
    if ([".work-context/.locks", ".work-context/.transactions"].some((item) => relative === item || relative.startsWith(`${item}/`))) continue;
    if (relative === ".work-context/local" || relative.startsWith(".work-context/local/")) {
      excluded.push({ path: relative, reason: "local_only" });
      continue;
    }
    const normalized = normalizeCandidatePaths(repository.root, personalRoot, [relative])[0];
    const reason = explicitExclusion(normalized, explicitExclusions) ? "user_excluded"
      : normalized === ".gitmodules" && gitlinks.size ? "submodule_metadata"
      : gitlinks.has(normalized) || [...gitlinks].some((gitlink) => normalized.startsWith(`${gitlink}/`))
      ? "submodule"
      : nestedRepository(repository.root, normalized) ? "nested_repository" : unsafeName(normalized) || (secretContent(repository.root, normalized) ? "potential_secret" : null);
    if (reason) excluded.push({ path: normalized, reason });
    else included.push(normalized);
  }
  if (!included.length) return { repository_root: repository.root, base_head: repository.head, included_paths: [], excluded_paths: excluded, patch: "", patch_fingerprint: null, stat: "" };
  let captured;
  try { captured = capturePaths(repository.root, personalRoot, repository.head, included); }
  catch (error) {
    if (error.code === ERROR_CODES.CANDIDATE_UNSUPPORTED) fail(ERROR_CODES.COMMIT_ALL_INCOHERENT_BOUNDARY, "Commit-all changes cannot form one supported text patch", { cause: error.message });
    throw error;
  }
  const preview = previewPatch(repository.root, repository.head, captured.patch);
  if (preview.patch !== captured.patch) fail(ERROR_CODES.COMMIT_ALL_VERIFICATION_FAILED, "Commit-all preview did not reproduce the inspected patch");
  return {
    repository_root: repository.root,
    base_head: repository.head,
    included_paths: captured.paths,
    excluded_paths: excluded,
    patch: captured.patch,
    patch_fingerprint: createHash("sha256").update(captured.patch).digest("hex"),
    stat: preview.stat,
    recent_subjects: git(repository.root, ["log", "-5", "--format=%s"], { env: readOnlyEnv }).stdout.trim().split("\n").filter(Boolean),
  };
}

export function normalizeCandidatePaths(root, personalRoot, values) {
  if (!Array.isArray(values) || !values.length) fail(ERROR_CODES.INVALID_ARGUMENT, "At least one path is required");
  const personal = fs.existsSync(personalRoot) ? fs.realpathSync(personalRoot) : path.resolve(personalRoot);
  const normalized = values.map((value) => {
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) fail(ERROR_CODES.INVALID_ARGUMENT, "Candidate paths must be non-empty strings");
    const absolute = path.resolve(root, value);
    const relative = path.relative(root, absolute);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail(ERROR_CODES.INVALID_ARGUMENT, "Candidate path must be inside the repository", { path: value });
    if (absolute === personal || absolute.startsWith(`${personal}${path.sep}`)) fail(ERROR_CODES.INVALID_ARGUMENT, "Candidate storage cannot be captured", { path: value });
    return relative.split(path.sep).join("/");
  });
  return [...new Set(normalized)].sort();
}

export function capturePaths(root, personalRoot, base, values) {
  const paths = normalizeCandidatePaths(root, personalRoot, values);
  return withTemporaryIndex(root, base, (env) => {
    const result = git(root, ["add", "-A", "--", ...paths], { env, allowFailure: true });
    if (result.status !== 0) fail(ERROR_CODES.CANDIDATE_UNSUPPORTED, "Cannot capture one or more candidate paths", { stderr: result.stderr.trim() });
    return { patch: patchFromIndex(root, base, env), paths };
  });
}

export function capturePatch(root, personalRoot, base, patchText) {
  rejectUnsupportedPatch(patchText);
  const worktreeCheck = git(root, ["apply", "--check", "--reverse", "--whitespace=nowarn", "-"], { input: patchText, allowFailure: true });
  if (worktreeCheck.status !== 0) fail(ERROR_CODES.CANDIDATE_INVALID_PATCH, "Patch does not match the current working tree", { stderr: worktreeCheck.stderr.trim() });
  return withTemporaryIndex(root, base, (env) => {
    const check = git(root, ["apply", "--cached", "--check", "--whitespace=nowarn", "-"], { env, input: patchText, allowFailure: true });
    if (check.status !== 0) fail(ERROR_CODES.CANDIDATE_INVALID_PATCH, "Patch does not apply safely to the candidate base", { stderr: check.stderr.trim() });
    git(root, ["apply", "--cached", "--whitespace=nowarn", "-"], { env, input: patchText });
    const patch = patchFromIndex(root, base, env);
    const names = git(root, ["diff", "--cached", "--name-only", "-z", base, "--"], { env, encoding: null }).stdout;
    return { patch, paths: normalizeCandidatePaths(root, personalRoot, names.toString("utf8").split("\0").filter(Boolean)) };
  });
}

export function previewPatch(root, base, patchText) {
  rejectUnsupportedPatch(patchText);
  return withTemporaryIndex(root, base, (env) => {
    const applied = git(root, ["apply", "--cached", "--check", "--whitespace=nowarn", "-"], { env, input: patchText, allowFailure: true });
    if (applied.status !== 0) fail(ERROR_CODES.CANDIDATE_INVALID_PATCH, "Stored candidate patch is invalid", { stderr: applied.stderr.trim() });
    git(root, ["apply", "--cached", "--whitespace=nowarn", "-"], { env, input: patchText });
    const patch = patchFromIndex(root, base, env);
    const stat = git(root, ["diff", "--cached", "--stat", "--no-color", base, "--"], { env }).stdout.trimEnd();
    const currentHead = repositoryState(root).head;
    return { patch, stat, stale: currentHead !== base, current_head: currentHead };
  });
}

export function commitPatch(root, base, patchText, message, options = {}) {
  rejectUnsupportedPatch(patchText);
  if (typeof message !== "string" || !message.trim()) fail(ERROR_CODES.INVALID_ARGUMENT, "Commit message is required");
  const repository = repositoryState(root);
  if (options.expectedHead && repository.head !== options.expectedHead) fail(ERROR_CODES.COMMIT_ALL_STALE_PLAN, "Git HEAD no longer matches the confirmed commit-all plan", { expected_head: options.expectedHead, actual_head: repository.head });
  const branch = currentBranch(repository.root);
  const ordinaryIndex = options.indexSyncMode === "deferred_paths" ? null : preflightOrdinaryIndex(repository.root, repository.head);
  const baseCheck = git(repository.root, ["cat-file", "-e", `${base}^{commit}`], { allowFailure: true });
  if (baseCheck.status !== 0) fail(ERROR_CODES.CANDIDATE_STALE_BASE, "Candidate base commit is unavailable", { base });

  return withTemporaryIndex(repository.root, repository.head, (env) => {
    const applied = git(repository.root, ["apply", "--cached", "--check", "--whitespace=nowarn", "-"], { env, input: patchText, allowFailure: true });
    if (applied.status !== 0) {
      const stale = repository.head !== base;
      fail(stale ? ERROR_CODES.CANDIDATE_CONFLICT : ERROR_CODES.CANDIDATE_INVALID_PATCH,
        stale ? "Candidate overlaps changes made since its base" : "Stored candidate patch is invalid",
        { base, currentHead: repository.head, stderr: applied.stderr.trim() });
    }
    git(repository.root, ["apply", "--cached", "--whitespace=nowarn", "-"], { env, input: patchText });
    const tree = git(repository.root, ["write-tree"], { env, code: ERROR_CODES.CANDIDATE_COMMIT_FAILED, message: "Cannot write candidate tree" }).stdout.trim();
    const commitResult = git(repository.root, ["commit-tree", tree, "-p", repository.head], {
      env,
      input: `${message.trim()}\n`,
      allowFailure: true,
    });
    if (commitResult.status !== 0) fail(ERROR_CODES.CANDIDATE_COMMIT_FAILED, "Cannot create candidate commit", { stderr: commitResult.stderr.trim() });
    const commit = commitResult.stdout.trim();
    options.beforeUpdateRef?.({
      branch,
      commit,
      head: repository.head,
      index_sync_guard: ordinaryIndex ? { content_hash: ordinaryIndex.content_hash, tree: ordinaryIndex.tree } : null,
    });
    if (ordinaryIndex && !ordinaryIndexUnchanged(repository.root, ordinaryIndex)) {
      blockedIndex("The ordinary Git index changed before candidate publication", { reason: "index_changed" });
    }
    const updated = git(repository.root, ["update-ref", branch, commit, repository.head], { allowFailure: true });
    if (updated.status !== 0) fail(ERROR_CODES.CANDIDATE_REF_RACE, "Branch changed while publishing the candidate", {
      branch,
      expectedHead: repository.head,
      stderr: updated.stderr.trim(),
    });
    const publication = { branch, previous_head: repository.head, commit, tree, stale: repository.head !== base };
    options.afterUpdateRef?.(publication);
    options.failPostPublicationVerification?.(publication);
    const parent = git(repository.root, ["rev-parse", `${commit}^`]).stdout.trim();
    const committedTree = git(repository.root, ["rev-parse", `${commit}^{tree}`]).stdout.trim();
    const currentHead = git(repository.root, ["rev-parse", "HEAD"]).stdout.trim();
    if (!commitExists(repository.root, commit) || parent !== repository.head || committedTree !== tree || currentHead !== commit) {
      fail(ERROR_CODES.CANDIDATE_COMMIT_FAILED, "Created candidate commit failed post-publication verification", {
        commit_created: true,
        commit_hash: commit,
        expected_parent: repository.head,
        actual_parent: parent,
        expected_tree: tree,
        actual_tree: committedTree,
        current_head: currentHead,
      });
    }
    if (!ordinaryIndex) return { ...publication, commit_created: true, index_sync: { status: "not_needed" } };
    if (options.deferIndexSync) {
      options.afterVerifiedPublication?.({ fingerprint: ordinaryIndex, publication });
      return { ...publication, commit_created: true, index_sync: { status: "not_needed" } };
    }
    const indexSync = synchronizeOrdinaryIndex(repository.root, ordinaryIndex, publication, options);
    if (indexSync.status === "skipped_concurrent_change") return {
      ...publication,
      status: ERROR_CODES.COMMIT_CREATED_INDEX_CHANGED,
      commit_created: true,
      index_sync: indexSync,
      diagnostic: "The commit was created, but the ordinary index changed concurrently and was left untouched. Do not retry the commit; inspect HEAD and the ordinary index read-only.",
    };
    if (indexSync.status === "failed") return {
      ...publication,
      status: ERROR_CODES.COMMIT_CREATED_INDEX_SYNC_FAILED,
      commit_created: true,
      index_sync: indexSync,
      diagnostic: "The commit was created, but ordinary-index synchronization failed. Do not retry or amend the commit; inspect HEAD and the ordinary index read-only.",
    };
    return { ...publication, commit_created: true, index_sync: indexSync };
  });
}

export function rollbackCommitRef(root, publication) {
  const repository = repositoryState(root);
  const updated = git(repository.root, ["update-ref", publication.branch, publication.previous_head, publication.commit], { allowFailure: true });
  if (updated.status !== 0) fail(ERROR_CODES.CANDIDATE_REF_RACE, "Cannot roll back a candidate commit after a storage failure", {
    branch: publication.branch,
    expectedHead: publication.commit,
    stderr: updated.stderr.trim(),
  });
}

export function syncIndexPaths(projectRoot, values, options = {}) {
  const repository = repositoryState(projectRoot);
  if (!Array.isArray(values) || !values.length) fail(ERROR_CODES.INVALID_ARGUMENT, "At least one index path is required");
  const paths = [...new Set(values.map((value) => {
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) fail(ERROR_CODES.INVALID_ARGUMENT, "Index paths must be non-empty strings");
    const relative = path.relative(repository.root, path.resolve(repository.root, value));
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail(ERROR_CODES.INVALID_ARGUMENT, "Index path must be inside the repository", { path: value });
    return relative.split(path.sep).join("/");
  }))].sort();
  const safety = gitPublicationSafety(repository.root);
  if (!safety.safe) return { status: "blocked", head: repository.head, paths, reason: safety.operation ? "git_operation" : "unmerged_index" };
  const targetHead = options.targetHead || repository.head;
  const expectedHead = options.expectedHead;
  const expectedBranch = options.expectedBranch;
  const index = ordinaryIndexPath(repository.root);
  const lock = `${index}.lock`;
  let before;
  try { before = fs.readFileSync(index); }
  catch (error) { return { status: "blocked", head: targetHead, paths, reason: "index_unreadable", error: error.code || error.message }; }
  let descriptor;
  let ownsLock = false;
  const temporary = path.join(path.dirname(index), `.work-context-index-paths-${process.pid}-${Date.now()}-${indexHash(before).slice(0, 12)}`);
  try {
    try {
      descriptor = fs.openSync(lock, "wx", 0o666);
      ownsLock = true;
    } catch (error) {
      return { status: "blocked", head: targetHead, paths, reason: error.code === "EEXIST" ? "index_locked" : "index_lock_failed", error: error.code || error.message };
    }
    const current = fs.readFileSync(index);
    if (!current.equals(before)) return { status: "blocked", head: targetHead, paths, reason: "index_changed" };
    if (expectedBranch && attachedBranch(repository.root) !== expectedBranch) return { status: "blocked", head: targetHead, paths, reason: "branch_changed" };
    if (expectedBranch && git(repository.root, ["rev-parse", "--verify", expectedBranch], { allowFailure: true }).stdout.trim() !== targetHead) {
      return { status: "blocked", head: targetHead, paths, reason: "head_changed" };
    }
    if (repositoryState(repository.root).head !== targetHead) return { status: "blocked", head: targetHead, paths, reason: "head_changed" };
    fs.writeFileSync(temporary, current, { mode: 0o600, flag: "wx" });
    const env = { GIT_INDEX_FILE: temporary, GIT_OPTIONAL_LOCKS: "0" };
    const already = git(repository.root, ["diff", "--cached", "--quiet", targetHead, "--", ...paths], { env, allowFailure: true });
    if (already.status === 0) return { status: "not_needed", head: targetHead, paths };
    if (!expectedHead) return { status: "blocked", head: targetHead, paths, reason: "expected_head_required" };
    const expected = git(repository.root, ["diff", "--cached", "--quiet", expectedHead, "--", ...paths], { env, allowFailure: true });
    if (expected.status !== 0) return { status: "blocked", head: targetHead, paths, reason: "selected_paths_changed" };
    const synced = git(repository.root, ["reset", "--quiet", targetHead, "--", ...paths], { env, allowFailure: true });
    if (synced.status !== 0) return { status: "blocked", head: targetHead, paths, reason: "reset_failed", stderr: synced.stderr.trim() };
    const content = fs.readFileSync(temporary);
    fs.writeFileSync(descriptor, content);
    fs.fsyncSync(descriptor);
    if (expectedBranch && attachedBranch(repository.root) !== expectedBranch) return { status: "blocked", head: targetHead, paths, reason: "branch_changed" };
    if (expectedBranch && git(repository.root, ["rev-parse", "--verify", expectedBranch], { allowFailure: true }).stdout.trim() !== targetHead) {
      return { status: "blocked", head: targetHead, paths, reason: "head_changed" };
    }
    if (repositoryState(repository.root).head !== targetHead) return { status: "blocked", head: targetHead, paths, reason: "head_changed" };
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(lock, index);
    ownsLock = false;
    return { status: "synced", head: targetHead, paths };
  } catch (error) {
    return { status: "blocked", head: targetHead, paths, reason: "index_sync_failed", error: error.code || error.message };
  } finally {
    if (descriptor !== undefined) try { fs.closeSync(descriptor); } catch {}
    if (ownsLock) try { fs.rmSync(lock); } catch {}
    try { fs.rmSync(temporary); } catch {}
  }
}
