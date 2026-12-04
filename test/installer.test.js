import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "../src/storage.js";
import { WORK_CONTEXT_PROTOCOL_MARKER } from "../src/protocol.js";
import { WORK_CONTEXT_COMMAND_ROUTES } from "../src/command-help.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageManifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
const cli = path.join(packageRoot, "bin", "opencode-work-context.js");
const fixtureRoot = path.join(os.tmpdir(), "opencode");
fs.mkdirSync(fixtureRoot, { recursive: true });
const makeRoot = () => fs.mkdtempSync(path.join(fixtureRoot, "installer-test-"));
const removeRoot = (root) => fs.rmSync(root, { recursive: true, force: true });

const runInit = (root, extra = {}, args = ["init"]) => spawnSync(process.execPath, [cli, ...args], {
  cwd: root,
  encoding: "utf8",
  env: {
    ...process.env,
    PATH: `${extra.bin}:${process.env.PATH}`,
    OPENCODE_WORK_CONTEXT_SOURCE: packageRoot,
    OPENCODE_PLUGIN_SOURCE: path.join(packageRoot, "node_modules", "@opencode-ai", "plugin"),
  },
});

const runCli = (root, args, extra = {}) => runInit(root, extra, args);

const installMock = (root, mode = "success") => {
  const bin = fs.mkdtempSync(path.join(fixtureRoot, "npm-bin-"));
  const npm = path.join(bin, "npm");
  fs.writeFileSync(npm, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
if (${JSON.stringify(mode === "fail")}) process.exit(17);
const source = process.env.OPENCODE_WORK_CONTEXT_SOURCE;
const pluginSource = process.env.OPENCODE_PLUGIN_SOURCE;
const packageManifest = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
const manifestFile = path.join(process.cwd(), "package.json");
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
 manifest.devDependencies = { ...(manifest.devDependencies || {}), "opencode-work-context": "=" + packageManifest.version };
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\\n");
fs.writeFileSync(path.join(process.cwd(), "package-lock.json"), JSON.stringify({ name: manifest.name, lockfileVersion: 3 }) + "\\n");
const packageLink = path.join(process.cwd(), "node_modules", "opencode-work-context");
fs.mkdirSync(path.dirname(packageLink), { recursive: true });
fs.symlinkSync(source, packageLink, "dir");
const pluginLink = path.join(process.cwd(), "node_modules", "@opencode-ai", "plugin");
fs.mkdirSync(path.dirname(pluginLink), { recursive: true });
fs.symlinkSync(pluginSource, pluginLink, "dir");
if (${JSON.stringify(mode === "fail-after-mutation")}) process.exit(17);
`);
  fs.chmodSync(npm, 0o755);
  return bin;
};

const assertIntegration = (root) => {
  for (const relative of [".work-context/config.yaml", ".opencode/commands/wc.md", ".opencode/plugins/work-context.js", ".opencode/tui-plugins/work-context-stages.js", ".opencode/tui.json"]) {
    assert.equal(fs.existsSync(path.join(root, relative)), true, relative);
  }
};

test("checked-in slash command matches the packaged source", () => {
  const command = fs.readFileSync(path.join(packageRoot, "commands", "wc.md"), "utf8");
  assert.equal(
    fs.readFileSync(path.join(packageRoot, ".opencode", "commands", "wc.md"), "utf8"),
    command,
  );
  assert.match(command, new RegExp(WORK_CONTEXT_PROTOCOL_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.ok(command.length < 12000, `slash command must remain compact, received ${command.length} bytes`);
  assert.match(command, /call `work_context_help` with the\ncanonical command selector/);
  assert.match(command, /Materially broad, decomposable scope may be a genuine unresolved decision/);
  assert.match(command, /Sequential stage creation is not batch-atomic/);
  assert.doesNotMatch(command, /candidate publication revalidates confirmed coverage/);
  const mappings = [...command.matchAll(/^- `([^`]+)`(?: \([^)]*\))? -> `([^`]+)`$/gm)]
    .map((match) => ({ selector: match[1], tool: match[2] }));
  assert.deepEqual(mappings, WORK_CONTEXT_COMMAND_ROUTES.map(({ selector, tool }) => ({ selector, tool })));
});

test("installer keeps standalone npm files at project root", () => {
  const root = makeRoot();
  const bin = installMock(root);
  try {
    const result = runInit(root, { bin });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(root, "package.json")), true);
    assert.equal(fs.existsSync(path.join(root, ".opencode", "package.json")), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).type, "module");
    assert.match(fs.readFileSync(path.join(root, ".work-context", "config.yaml"), "utf8"), /delivery:\n  secret_path_patterns: \[\]/);
    assertIntegration(root);
    assert.equal(
      fs.readFileSync(path.join(root, ".opencode", "commands", "wc.md"), "utf8"),
      fs.readFileSync(path.join(packageRoot, "commands", "wc.md"), "utf8"),
    );
    assert.match(fs.readFileSync(path.join(root, ".opencode", "commands", "wc.md"), "utf8"), new RegExp(WORK_CONTEXT_PROTOCOL_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(fs.readFileSync(path.join(root, ".opencode", "tui-plugins", "work-context-stages.js"), "utf8"), /runtime: \{ createSignal, jsx \}/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, ".opencode", "tui.json"), "utf8")), {
      $schema: "https://opencode.ai/tui.json",
      plugin: ["./tui-plugins/work-context-stages.js"],
    });
  } finally { removeRoot(root); removeRoot(bin); }
});

test("installer uses root package and preserves ESM plugin scope", async () => {
  const root = makeRoot();
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "host", version: "1.0.0", type: "module" }) + "\n");
  const bin = installMock(root);
  try {
    assert.equal(runInit(root, { bin }).status, 0);
    assert.equal(fs.existsSync(path.join(root, ".opencode", "package.json")), false);
    const loaded = await import(path.join(root, ".opencode", "plugins", "work-context.js"));
    assert.equal(typeof loaded.default, "function");
    const tui = await import("opencode-work-context/tui");
    assert.equal(typeof tui.default.tui, "function");
  } finally { removeRoot(root); removeRoot(bin); }
});

test("installer uses .opencode package without creating root npm infrastructure", async () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, ".opencode"));
  fs.writeFileSync(path.join(root, ".opencode", "package.json"), JSON.stringify({ name: "opencode-host", version: "1.0.0" }) + "\n");
  const bin = installMock(root);
  try {
    assert.equal(runInit(root, { bin }).status, 0);
    assert.equal(fs.existsSync(path.join(root, "package.json")), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".opencode", "package.json"), "utf8")).type, "module");
    assert.equal(fs.existsSync(path.join(root, "node_modules")), false);
    assert.equal(fs.existsSync(path.join(root, ".opencode", "node_modules")), true);
    const loaded = await import(path.join(root, ".opencode", "plugins", "work-context.js"));
    assert.equal(typeof loaded.default, "function");
  } finally { removeRoot(root); removeRoot(bin); }
});

test("activate configures a managed package without creating local storage or loaders", () => {
  const root = makeRoot();
  try {
    const result = runCli(root, ["activate"]);
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "opencode.json"), "utf8"));
    assert.deepEqual(config.plugin, [`opencode-work-context@${packageManifest.version}`]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, ".opencode", "tui.json"), "utf8")), {
      $schema: "https://opencode.ai/tui.json",
      plugin: [`opencode-work-context@${packageManifest.version}`],
    });
    assert.equal(config.plugins, undefined);
    assert.equal(fs.existsSync(path.join(root, ".work-context")), false);
    assert.equal(fs.existsSync(path.join(root, "package.json")), false);
    assert.equal(fs.existsSync(path.join(root, ".opencode", "plugins", "work-context.js")), false);
    assert.equal(fs.existsSync(path.join(root, ".opencode", "tui-plugins")), false);
    assert.equal(fs.existsSync(path.join(root, ".opencode", "commands", "wc.md")), true);
    assert.match(fs.readFileSync(path.join(root, ".opencode", "commands", "wc.md"), "utf8"), new RegExp(WORK_CONTEXT_PROTOCOL_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(fs.readFileSync(path.join(root, ".opencode", "opencode.json"), "utf8"), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally { removeRoot(root); }
});

test("activation preserves supported project configuration and project overrides", () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, ".opencode"));
    fs.writeFileSync(path.join(root, ".opencode", "opencode.json"), JSON.stringify({ model: "test/model", plugin: ["other-plugin"] }) + "\n");
    fs.writeFileSync(path.join(root, ".opencode", "tui.json"), JSON.stringify({ $schema: "https://opencode.ai/tui.json", theme: "custom", plugin: ["other-tui-plugin"] }) + "\n");
    assert.equal(runCli(root, ["activate"]).status, 0);
    let config = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "opencode.json"), "utf8"));
    assert.deepEqual(config.plugin, ["other-plugin", `opencode-work-context@${packageManifest.version}`]);
    let tui = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "tui.json"), "utf8"));
    assert.deepEqual(tui, { $schema: "https://opencode.ai/tui.json", theme: "custom", plugin: ["other-tui-plugin", `opencode-work-context@${packageManifest.version}`] });
    assert.equal(runCli(root, ["deactivate"]).status, 0);
    config = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "opencode.json"), "utf8"));
    assert.deepEqual(config.plugin, ["other-plugin", "-work-context"]);
    tui = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "tui.json"), "utf8"));
    assert.deepEqual(tui.plugin, ["other-tui-plugin", "-work-context"]);
  } finally { removeRoot(root); }
});

test("activation migrates the legacy plugins field into canonical plugin entries", () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, ".opencode"));
    fs.writeFileSync(path.join(root, ".opencode", "opencode.json"), JSON.stringify({
      model: "test/model",
      plugin: ["other-plugin", "shared-plugin", "opencode-work-context@0.4.15", "-work-context"],
      plugins: ["shared-plugin", "legacy-other", "opencode-work-context"],
    }) + "\n");
    fs.writeFileSync(path.join(root, ".opencode", "tui.json"), JSON.stringify({
      $schema: "https://opencode.ai/tui.json",
      plugin: ["other-tui-plugin", "opencode-work-context", "opencode-work-context@0.4.15"],
    }) + "\n");

    assert.equal(runCli(root, ["activate"]).status, 0);
    let config = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "opencode.json"), "utf8"));
    assert.deepEqual(config.plugin, ["other-plugin", "shared-plugin", "legacy-other", `opencode-work-context@${packageManifest.version}`]);
    assert.equal(config.plugins, undefined);
    let tui = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "tui.json"), "utf8"));
    assert.deepEqual(tui.plugin, ["other-tui-plugin", `opencode-work-context@${packageManifest.version}`]);

    assert.equal(runCli(root, ["deactivate"]).status, 0);
    config = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "opencode.json"), "utf8"));
    assert.deepEqual(config.plugin, ["other-plugin", "shared-plugin", "legacy-other", "-work-context"]);
    assert.equal(config.plugins, undefined);
    tui = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "tui.json"), "utf8"));
    assert.deepEqual(tui.plugin, ["other-tui-plugin", "-work-context"]);
  } finally { removeRoot(root); }
});

test("deactivation directly migrates the legacy plugins field", () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, ".opencode"));
    fs.writeFileSync(path.join(root, ".opencode", "opencode.json"), JSON.stringify({
      plugin: ["other-plugin", "shared-plugin"],
      plugins: ["shared-plugin", "legacy-other", "opencode-work-context"],
    }) + "\n");

    assert.equal(runCli(root, ["deactivate"]).status, 0);
    const config = JSON.parse(fs.readFileSync(path.join(root, ".opencode", "opencode.json"), "utf8"));
    assert.deepEqual(config.plugin, ["other-plugin", "shared-plugin", "legacy-other", "-work-context"]);
    assert.equal(config.plugins, undefined);
  } finally { removeRoot(root); }
});

test("activation refuses local integration to prevent duplicate server and TUI registrations", () => {
  const root = makeRoot();
  const bin = installMock(root);
  try {
    assert.equal(runInit(root, { bin }).status, 0);
    const result = runCli(root, ["activate"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /project-local integration is already active/);
    assert.equal(fs.existsSync(path.join(root, ".opencode", "opencode.json")), false);
  } finally { removeRoot(root); removeRoot(bin); }
});

test("repeated init is idempotent and conflicts require force", () => {
  const root = makeRoot();
  const bin = installMock(root);
  try {
    assert.equal(runInit(root, { bin }).status, 0);
    assert.equal(runInit(root, { bin }).status, 0);
    fs.writeFileSync(path.join(root, ".opencode", "commands", "wc.md"), "user file\n");
    const conflict = runInit(root, { bin });
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /--force/);
    assert.equal(runInit(root, { bin }, ["init", "--force"]).status, 0);
  } finally { removeRoot(root); removeRoot(bin); }
});

test("force updates package files while preserving project config and TUI extensions", () => {
  const root = makeRoot();
  const bin = installMock(root);
  try {
    fs.mkdirSync(path.join(root, ".work-context"), { recursive: true });
    fs.mkdirSync(path.join(root, ".opencode"), { recursive: true });
    const config = defaultConfig().replace("issue_prefix: short", "issue_prefix: full");
    const projectConfig = `${config}delivery:\n  secret_path_patterns: ["secret/**"]\n`;
    fs.writeFileSync(path.join(root, ".work-context", "config.yaml"), projectConfig);
    fs.writeFileSync(path.join(root, ".opencode", "tui.json"), JSON.stringify({ $schema: "https://opencode.ai/tui.json", theme: "custom", plugin: ["./tui-plugins/project.js"] }, null, 2) + "\n");

    const result = runInit(root, { bin }, ["init", "--force"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(root, ".work-context", "config.yaml"), "utf8"), projectConfig);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, ".opencode", "tui.json"), "utf8")), {
      $schema: "https://opencode.ai/tui.json",
      theme: "custom",
      plugin: ["./tui-plugins/project.js", "./tui-plugins/work-context-stages.js"],
    });
  } finally { removeRoot(root); removeRoot(bin); }
});

test("sync-command refreshes only the generated slash command", () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, ".opencode", "commands"), { recursive: true });
    fs.writeFileSync(path.join(root, ".opencode", "commands", "wc.md"), "stale command\n");
    fs.writeFileSync(path.join(root, ".opencode", "sentinel"), "preserve\n");
    fs.writeFileSync(path.join(root, ".opencode", "work-context.md"), "Project-specific workflow\n");

    const refused = runInit(root, { bin: "" }, ["sync-command"]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /--force/);
    assert.equal(fs.readFileSync(path.join(root, ".opencode", "commands", "wc.md"), "utf8"), "stale command\n");

    const result = runInit(root, { bin: "" }, ["sync-command", "--force"]);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(root, ".opencode", "commands", "wc.md"), "utf8"), fs.readFileSync(path.join(packageRoot, "commands", "wc.md"), "utf8"));
    assert.equal(fs.readFileSync(path.join(root, ".opencode", "commands", "commited.md"), "utf8"), fs.readFileSync(path.join(packageRoot, "commands", "commited.md"), "utf8"));
    assert.match(fs.readFileSync(path.join(root, ".opencode", "commands", "wc.md"), "utf8"), new RegExp(WORK_CONTEXT_PROTOCOL_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(fs.readFileSync(path.join(root, ".opencode", "commands", "wc.md"), "utf8"), /call `work_context_help` with the\ncanonical command selector/);
    assert.equal(fs.readFileSync(path.join(root, ".opencode", "sentinel"), "utf8"), "preserve\n");
    assert.equal(fs.readFileSync(path.join(root, ".opencode", "work-context.md"), "utf8"), "Project-specific workflow\n");
    assert.equal(fs.existsSync(path.join(root, "package.json")), false);
    assert.match(result.stdout, /Updated \.opencode\/commands\/wc\.md/);
  } finally { removeRoot(root); }
});

test("npm failure rolls back dependency and integration files", () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, ".opencode"));
  fs.writeFileSync(path.join(root, ".opencode", "package.json"), "{\"name\":\"host\"}\n");
  const original = fs.readFileSync(path.join(root, ".opencode", "package.json"));
  const bin = installMock(root, "fail-after-mutation");
  try {
    fs.mkdirSync(path.join(root, ".opencode", "node_modules"));
    fs.writeFileSync(path.join(root, ".opencode", "node_modules", "sentinel"), "original\n");
    assert.notEqual(runInit(root, { bin }).status, 0);
    assert.deepEqual(fs.readFileSync(path.join(root, ".opencode", "package.json")), original);
    assert.equal(fs.existsSync(path.join(root, ".work-context")), false);
    assert.equal(fs.readFileSync(path.join(root, ".opencode", "node_modules", "sentinel"), "utf8"), "original\n");
  } finally { removeRoot(root); removeRoot(bin); }
});
