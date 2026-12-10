import fs from "node:fs";
import path from "node:path";
import { readStagesSnapshot } from "../src/stages-snapshot.js";
import { contextFor, titleFor } from "../src/opencode-adapter.js";
import { formatStageIds, renderDependencyTree, renderStagesPanel, workspaceStatusLines } from "../src/stages-renderer.js";
import { jsx } from "@opentui/solid/jsx-runtime";
import { createSignal } from "solid-js";
import { attentionSummaryText } from "./attention.js";
import { createStageSwitcherFlow } from "./stage-switcher.js";
import { readTuiState, updateTuiState } from "./tui-state.js";
import { resolveProjectRoot, withProjectRoot } from "./project-root.js";
import { capabilitySummaryText, sessionModelLabel } from "./session-model.js";

const DEBOUNCE_MS = 150;
const POLL_MS = 1000;
const LOADER_MS = 80;
const LOADER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const WORK_CONTEXT_PREFIX = "work" + "_" + "context_";
const activeTuiInstances = new WeakMap();
const ACTIVE_TUI_KEY = Symbol.for("opencode-work-context.stages-tui");
const DEPENDENCIES_COMMAND = "work_context.toggle_dependencies";
const DEPENDENCIES_SHORTCUT = "<leader>d";
const TREE_COMMAND = "work_context.show_dependency_tree";
const TREE_SHORTCUT = "<leader>t";
const CHECKLIST_COMMAND = "work_context.show_checklist";
const CHECKLIST_SHORTCUT = "<leader>2";
const statusMarker = (status) => ({
  planned: "[ ]",
  in_progress: "[•]",
  completed: "[✓]",
  cancelled: "[!]",
  archived: "[-]",
}[status] || "[?]");
const trackerLinkText = (link) => {
  const identifier = link.key || link.iid;
  if (link.provider === "gitlab") return `GL#${identifier}`;
  if (link.provider === "github") return `GH#${identifier}`;
  return `JIRA ${identifier}`;
};
const stageCandidateText = (stage) => {
  const projection = stage.candidates;
  if (!projection || !(projection.draft || projection.ready)) return null;
  if (projection.draft + projection.ready > 1) return `Pending: ${projection.draft} draft · ${projection.ready} ready`;
  const [candidate] = projection.items;
  const others = candidate.related_stages.filter((related) => related !== stage.id);
  return `Pending: ${candidate.status} · ${candidate.strategy}${others.length ? ` · also ${others.join(", ")}` : ""}`;
};
const stageCoverageText = (stage) => {
  const coverage = stage.committed_coverage;
  if (!coverage?.count) return null;
  if (coverage.count > 1) return `Published Current: ${coverage.count} integration commits${coverage.truncated ? " (details truncated)" : ""}`;
  const [item] = coverage.items;
  const others = item.covered_stages.filter((covered) => covered !== stage.id);
  return `Published Current: ${item.candidate} · ${item.commit_hash.slice(0, 8)}${others.length ? ` · also ${others.join(", ")}` : ""}`;
};
const stageHandoffText = (stage) => {
  const context = stage.dependency_context;
  if (!context) return null;
  const state = context.blocked ? "blocked" : "satisfied";
  if (!context.handoffs?.count) return `Dependencies: ${state}`;
  const latest = context.handoffs.items[0];
  return `Dependencies: ${state} · Handoff: ${latest.kind} from ${latest.source_stage}${context.handoffs.count > 1 ? ` · ${context.handoffs.count} total` : ""}`;
};
export const checklistSummaryText = (execution) => {
  if (!execution) return null;
  const done = execution.completed?.length || 0;
  const remaining = execution.remaining?.length || 0;
  const total = done + remaining;
  const parts = [];
  if (total) parts.push(`✓ ${done}/${total}`);
  if (remaining) parts.push(`• ${done + 1}/${total}`);
  if (remaining > 1) parts.push(`… ${remaining - 1}`);
  if (execution.blockers?.length) parts.push(`! ${execution.blockers.length}`);
  return parts.length ? `Todo · ${parts.join(" · ")}` : null;
};
const visibleAttentionSnapshot = (attention, workspace, stages) => {
  const byStage = new Map(stages.map((stage) => [stage.id, attention?.attentionForStage?.(workspace, stage.id) || null]));
  const bySession = new Map();
  for (const unread of byStage.values()) {
    for (const item of unread?.items || []) bySession.set(item.sessionId, item);
  }
  const items = [...bySession.values()];
  return { byStage, workspace: items.length ? { count: items.length, items } : null };
};

export { readStagesSnapshot, renderStagesPanel };

const defaultRuntime = { jsx };
const renderStagesContent = (result, theme, runtime = defaultRuntime, attention, showDependencies = true, onStageSelect, activityFrame = () => LOADER_FRAMES[0], currentModel = () => null) => {
  if (!result?.ok || !result.data?.workspace) return [
    runtime.jsx("text", { children: runtime.jsx("b", { children: "Stages" }) }),
    ...renderStagesPanel(result).split("\n").slice(1).map((line) => runtime.jsx("text", { children: line })),
  ];
  const attentionSnapshot = visibleAttentionSnapshot(attention, result.data.workspace.id, result.data.stages);
  const workspaceAttention = attentionSummaryText(attentionSnapshot.workspace, { alwaysCount: true });
  const workspaceStatus = workspaceStatusLines(result.data.workspace, workspaceAttention);
  return [
    runtime.jsx("box", {
      marginBottom: 1,
      flexDirection: "column",
        children: [
          runtime.jsx("text", { wrapMode: "word", children: runtime.jsx("b", { children: result.data.workspace.title }) }),
          ...workspaceStatus.map((line) => runtime.jsx("text", { wrapMode: "word", fg: theme?.current?.textMuted, children: line })),
        ],
    }),
    runtime.jsx("box", {
      flexDirection: "row",
      children: [
        runtime.jsx("text", { children: runtime.jsx("b", { children: "Stages" }) }),
        runtime.jsx("text", { fg: theme?.current?.textMuted, children: ` · ${result.data.workspace.status}` }),
      ],
    }),
    ...result.data.stages.flatMap((stage) => {
      const unread = attentionSnapshot.byStage.get(stage.id);
      const working = attention?.activityForStage?.(result.data.workspace.id, stage.id);
      const current = stage.current || stage.id === result.data.currentStage;
      const recommendation = capabilitySummaryText(stage, current ? currentModel() : null);
      const stageMetadata = [
        stage.tracker_links?.length && `Tasks: ${stage.tracker_links.map(trackerLinkText).join(", ")}`,
        stage.depends_on?.length && `Deps: ${formatStageIds(stage.depends_on)}`,
      ].filter(Boolean).join(" · ");
      const metadata = showDependencies ? [recommendation, stage.commit_mode && `Commits: ${stage.commit_mode.replace("_", "-")} (override)`, stageMetadata, stageHandoffText(stage), stageCandidateText(stage), stageCoverageText(stage), stage.current && checklistSummaryText(stage.execution)].filter(Boolean).join("\n") : "";
      const attentionSignal = attentionSummaryText(unread);
      const onMouseDown = (event) => {
        if (event?.button != null && event.button !== 0) return;
        return onStageSelect?.(stage);
      };
      const stageRow = runtime.jsx("box", {
        flexDirection: "row",
        onMouseDown,
        children: [
          runtime.jsx("text", {
            flexShrink: 0,
            marginRight: 1,
            fg: working || current ? theme?.current?.warning : theme?.current?.textMuted,
            children: attentionSignal ? runtime.jsx("b", { children: attentionSignal }) : working ? activityFrame() : " ",
          }),
          runtime.jsx("text", { flexShrink: 0, marginRight: 1, fg: current ? theme?.current?.warning : theme?.current?.textMuted, children: statusMarker(stage.status) }),
          runtime.jsx("box", {
            flexGrow: 1,
            flexShrink: 1,
            flexDirection: "column",
            children: [
              runtime.jsx("text", { wrapMode: "word", fg: current ? theme?.current?.warning : theme?.current?.text, children: `${stage.id}. ${stage.title}` }),
              metadata && runtime.jsx("text", { wrapMode: "word", fg: theme?.current?.textMuted, children: metadata }),
            ].filter(Boolean),
          }),
        ],
      });
      return stageRow;
    }),
  ];
};

export const renderStagesElement = (result, theme, runtime = defaultRuntime, attention, showDependencies = true, onStageSelect, activityFrame, currentModel) => {
  return runtime.jsx("box", {
   flexDirection: "column",
    children: () => renderStagesContent(typeof result === "function" ? result() : result, theme, runtime, attention, typeof showDependencies === "function" ? showDependencies() : showDependencies, onStageSelect, activityFrame, currentModel),
  });
};

const sessionIdFromEvent = (event) => event?.properties?.info?.id
  || event?.properties?.sessionID
  || event?.sessionID
  || event?.sessionId
  || event?.data?.info?.id
  || event?.data?.sessionID
  || event?.properties?.part?.sessionID;
const workContextToolState = (event) => {
  const part = event?.properties?.part;
  if (event?.type !== "message.part.updated" || part?.type !== "tool" || !part.tool?.startsWith(WORK_CONTEXT_PREFIX)) return null;
  const sessionId = sessionIdFromEvent(event);
  const callId = part.callID || part.callId || part.id || event?.properties?.callID || event?.properties?.callId;
  return { sessionId, status: part.state?.status, callKey: `${sessionId || "unknown"}\0${callId || part.tool}` };
};
export const sessionIdForSlot = (api, initialSessionId, slotContext = {}, slotState = {}) => slotState.session_id
  || slotState.sessionID
  || slotState.sessionId
  || slotState.session
  || slotContext.session_id
  || slotContext.sessionID
  || slotContext.sessionId
  || slotContext.session
  || api.route?.current?.params?.sessionID
  || api.route?.current?.params?.sessionId
  || api.route?.current?.params?.session_id
  || api.route?.current?.params?.session
  || initialSessionId;
const disposeRegistration = (registration) => {
  if (typeof registration === "function") registration();
  else registration?.dispose?.();
};

export const createStagesTuiController = ({ projectRoot, read = readStagesSnapshot, debounceMs = DEBOUNCE_MS, pollMs = POLL_MS, loaderMs = LOADER_MS, loaderClock = globalThis, createSignal: makeSignal = createSignal, attention } = {}) => {
  const snapshots = new Map();
  const generations = new Map();
  const timers = new Map();
  const pollers = new Map();
  let blocked = false;
  const dirtySessions = new Set();
  const [version, setVersion] = makeSignal(0);
  const [showDependencies, setShowDependencies] = makeSignal(readTuiState(projectRoot).sidebar_dependencies === true);
  let loaderFrame = 0;
  let loaderTimer;
  let visibleSessionId;
  let disposed = false;
  const visibleActivity = () => {
    const result = snapshots.get(visibleSessionId)?.result;
    const workspace = result?.ok && result.data?.workspace;
    return Boolean(workspace && result.data.stages.some((stage) => attention?.activityForStage?.(workspace.id, stage.id)));
  };
  const syncLoader = () => {
    const working = visibleActivity();
    if (working && !loaderTimer && loaderMs) {
      loaderTimer = loaderClock.setInterval(() => {
        loaderFrame = (loaderFrame + 1) % LOADER_FRAMES.length;
        setVersion((value) => value + 1);
      }, loaderMs);
    } else if (!working && loaderTimer) {
      loaderClock.clearInterval(loaderTimer);
      loaderTimer = undefined;
      loaderFrame = 0;
    }
  };
  const unsubscribeAttention = attention?.subscribe?.(() => {
    syncLoader();
    setVersion((value) => value + 1);
  });
  syncLoader();

  const readSnapshot = async (sessionId) => {
    if (disposed || !sessionId) return;
    if (blocked) {
      dirtySessions.add(sessionId);
      return;
    }
    const currentGeneration = (generations.get(sessionId) || 0) + 1;
    generations.set(sessionId, currentGeneration);
    const entry = snapshots.get(sessionId) || { result: null, successful: null };
    snapshots.set(sessionId, entry);
    syncLoader();
    setVersion((value) => value + 1);
    try {
      const result = await read({ projectRoot, sessionId });
      if (disposed || currentGeneration !== generations.get(sessionId)) return;
      if (result?.ok) {
        entry.successful = result;
        entry.result = result;
      } else {
        entry.result = entry.successful
          ? { ...entry.successful, stale: true, error: result?.error || { code: "STORAGE_ERROR" } }
          : result;
      }
    } catch (error) {
      if (disposed || currentGeneration !== generations.get(sessionId)) return;
      entry.result = entry.successful
        ? { ...entry.successful, stale: true, error: { code: error.code || "STORAGE_ERROR", message: error.message } }
        : { ok: false, error: { code: error.code || "STORAGE_ERROR", message: error.message } };
    }
    snapshots.set(sessionId, entry);
    syncLoader();
    setVersion((value) => value + 1);
  };

  const scheduleRefresh = (sessionId) => {
    if (disposed || !sessionId) return;
    if (blocked) {
      dirtySessions.add(sessionId);
      return;
    }
    const previous = timers.get(sessionId);
    if (previous) clearTimeout(previous);
    timers.set(sessionId, setTimeout(() => {
      timers.delete(sessionId);
      void readSnapshot(sessionId);
    }, debounceMs));
  };

  const watch = (sessionId) => {
    if (disposed || !sessionId || pollers.has(sessionId) || !pollMs) return;
    pollers.set(sessionId, setInterval(() => scheduleRefresh(sessionId), pollMs));
  };

  const resultFor = (sessionId) => {
    version();
    visibleSessionId = sessionId;
    syncLoader();
    watch(sessionId);
    const entry = snapshots.get(sessionId);
    if (!entry) {
      void readSnapshot(sessionId);
      return { ok: true, data: { schema: 1, workspace: null, stages: [], currentStage: null }, loading: true };
    }
    return entry.result || { ok: true, data: { schema: 1, workspace: null, stages: [], currentStage: null }, loading: true };
  };

  return {
    load: readSnapshot,
    scheduleRefresh,
    setBlocked: (value) => {
      if (blocked === value) return;
      blocked = value;
      if (value) {
        for (const [sessionId, timer] of timers) {
          clearTimeout(timer);
          dirtySessions.add(sessionId);
        }
        timers.clear();
      } else {
        const sessions = [...dirtySessions];
        dirtySessions.clear();
        for (const sessionId of sessions) scheduleRefresh(sessionId);
      }
    },
    resultFor,
    activityFrame: () => {
      version();
      return LOADER_FRAMES[loaderFrame];
    },
    showDependencies,
    toggleDependencies: () => {
      const visible = !showDependencies();
      setShowDependencies(visible);
      updateTuiState(projectRoot, (state) => ({ ...state, sidebar_dependencies: visible }));
      return visible;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      generations.clear();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const poller of pollers.values()) clearInterval(poller);
      pollers.clear();
      dirtySessions.clear();
      snapshots.clear();
      if (loaderTimer) loaderClock.clearInterval(loaderTimer);
      loaderTimer = undefined;
      unsubscribeAttention?.();
    },
  };
};

export { resolveProjectRoot } from "./project-root.js";

const renderStagesSlot = (controller, theme, sessionId, runtime = defaultRuntime, attention, onStageSelect, currentModel) => runtime.jsx("box", {
  flexDirection: "column",
  children: renderStagesElement(() => controller.resultFor(sessionId), theme, runtime, attention, controller.showDependencies, onStageSelect, controller.activityFrame, currentModel),
});

const updateSessionTitle = async (api, projectRoot) => {
  const sessionId = api?.route?.current?.params?.sessionID
    || api?.route?.current?.params?.sessionId
    || api?.route?.current?.params?.session_id;
  if (!sessionId || typeof api?.client?.session?.update !== "function") return;
  try {
    const context = contextFor(projectRoot, sessionId);
    const affinity = context.sessionAffinityByOpenCodeId(sessionId);
    const session = affinity
      ? context.sessionByOpenCodeId(sessionId, affinity.workspace, affinity.stage) || affinity
      : context.sessionById(sessionId);
    if (!session) return;
    const title = titleFor(context, session.workspace, session.stage, sessionId, session, readTuiState(projectRoot).sidebar_dependencies === true);
    await api.client.session.update({ path: { id: sessionId }, query: { directory: projectRoot }, body: { title } });
  } catch {}
};

const registerDependencyToggle = (api, controller, projectRoot) => {
  if (typeof api?.keymap?.registerLayer !== "function") return () => {};
  const command = {
    name: DEPENDENCIES_COMMAND,
    title: "Toggle sidebar details",
    desc: "Show or hide stage tasks, dependencies, and pending candidates",
    category: "Work Context",
    namespace: "palette",
    run: () => {
      const visible = controller.toggleDependencies();
      void updateSessionTitle(api, projectRoot);
      return visible;
    },
  };
  return api.keymap.registerLayer({
    commands: [command],
    bindings: [{ key: DEPENDENCIES_SHORTCUT, cmd: DEPENDENCIES_COMMAND, desc: command.title }],
  });
};

export const dependencyTreeOptions = (stages, width = 80) => {
  const narrow = width < 50;
  const tree = renderDependencyTree(stages, {
    compact: narrow,
    maxTitleLength: narrow ? Math.max(12, width - 18) : undefined,
  });
  return [
    { title: "Close", value: "close", category: "Dependency tree" },
    ...tree.split("\n").map((line) => ({ title: line, value: line, category: "Dependency tree" })),
  ];
};

export const openDependencyTreeDialog = (api, result) => {
  if (typeof api?.ui?.DialogSelect !== "function" || typeof api?.ui?.dialog?.replace !== "function") return false;
  if (!result?.ok || !result.data?.workspace) {
    api.ui?.toast?.({ message: "No work-context stages are available", variant: "warning" });
    return false;
  }
  const width = api.renderer?.width || 80;
  api.ui.dialog.setSize?.(width < 50 ? "small" : "large");
  api.ui.dialog.replace(() => api.ui.DialogSelect({
    title: `Dependency tree · ${result.data.workspace.title}`,
    placeholder: "Dependency tree",
    options: dependencyTreeOptions(result.data.stages, width),
    onSelect: (option) => {
      if (option.value === "close") api.ui.dialog.clear?.();
    },
  }));
  return true;
};

export const checklistOptions = (execution, width = 80) => {
  if (!execution) return [{ title: "No checklist is available for the current stage.", value: "empty", disabled: true }];
  const compact = width < 50;
  const truncate = (text) => compact && text.length > Math.max(12, width - 12) ? `${text.slice(0, Math.max(9, width - 15))}...` : text;
  const structuredItems = (section) => execution.items?.[section] || execution[section] || [];
  const item = (value, section, index) => typeof value === "string"
    ? { id: `${section}-${index}`, text: value }
    : value;
  const option = (value, section, index, title, category) => {
    const entry = item(value, section, index);
    return { title: title(entry.text), value: `execution-${entry.id}`, category, ...(entry.details ? { guidance: entry.details } : {}) };
  };
  const options = [];
  const current = execution.current || structuredItems("remaining")[0];
  const queued = execution.queued || structuredItems("remaining").slice(1);
  if (current) options.push(option(current, "remaining", 0, (text) => `[•] ${truncate(text)}`, "Current"));
  queued.forEach((entry, index) => options.push(option(entry, "remaining", index + 1, (text) => `[ ] ${truncate(text)}`, "Queued")));
  structuredItems("completed").forEach((entry, index) => options.push(option(entry, "completed", index, (text) => `[✓] ${truncate(text)}`, "Completed")));
  structuredItems("blockers").forEach((entry, index) => options.push(option(entry, "blockers", index, (text) => `[!] ${truncate(text)}`, "Blockers")));
  structuredItems("verification").forEach((entry, index) => options.push(option(entry, "verification", index, (text) => `[ ] ${truncate(text)}`, "Verification")));
  structuredItems("scope").forEach((entry, index) => options.push(option(entry, "scope", index, truncate, "Scope")));
  structuredItems("decisions").forEach((entry, index) => options.push(option(entry, "decisions", index, truncate, "Decisions")));
  return options.length ? [{ title: "Close", value: "close", category: "Checklist" }, ...options] : [{ title: "Checklist is empty.", value: "empty", disabled: true }];
};

export const checklistDetailsOptions = (details, width = 80) => {
  const limit = Math.max(20, width - 12);
  const lines = [];
  for (const paragraph of details.split(/\r?\n/)) {
    if (!paragraph) {
      lines.push(" ");
      continue;
    }
    let rest = paragraph;
    while (rest.length > limit) {
      let split = rest.lastIndexOf(" ", limit);
      if (split < 1) split = limit;
      lines.push(rest.slice(0, split));
      rest = rest.slice(split).trimStart();
    }
    if (rest) lines.push(rest);
  }
  return [
    { title: "Back", value: "back", category: "Checklist" },
    ...lines.map((title, index) => ({ title, value: `details-${index}`, category: "Details" })),
  ];
};

export const openChecklistDialog = (api, result) => {
  if (typeof api?.ui?.DialogSelect !== "function" || typeof api?.ui?.dialog?.replace !== "function") return false;
  const current = result?.data?.stages?.find((stage) => stage.current || stage.id === result.data.currentStage);
  if (!result?.ok || !result.data?.workspace || !current?.execution) {
    api.ui?.toast?.({ message: "No checklist is available for the current stage", variant: "warning" });
    return false;
  }
  const width = api.renderer?.width || 80;
  api.ui.dialog.setSize?.(width < 50 ? "small" : "large");
  const showChecklist = () => api.ui.dialog.replace(() => api.ui.DialogSelect({
    title: `Checklist · ${current.title}`,
    placeholder: "Checklist",
    options: checklistOptions(current.execution, width),
    onSelect: (option) => {
      if (option.value === "close") api.ui.dialog.clear?.();
      else if (option.guidance) api.ui.dialog.replace(() => api.ui.DialogSelect({
        title: `Checklist details · ${option.title}`,
        placeholder: "Details",
        options: checklistDetailsOptions(option.guidance, width),
        onSelect: (detailOption) => { if (detailOption.value === "back") showChecklist(); },
      }));
    },
  }));
  showChecklist();
  return true;
};

const registerDependencyTree = (api, controller, sessionId) => {
  if (typeof api?.keymap?.registerLayer !== "function") return () => {};
  const command = {
    name: TREE_COMMAND,
    title: "Show dependency tree",
    desc: "Open the full work-context dependency tree",
    category: "Work Context",
    namespace: "palette",
    run: () => openDependencyTreeDialog(api, controller.resultFor(sessionId())),
  };
  return api.keymap.registerLayer({
    commands: [command],
    bindings: [{ key: TREE_SHORTCUT, cmd: TREE_COMMAND, desc: command.title }],
  });
};

const registerChecklist = (api, controller, sessionId) => {
  if (typeof api?.keymap?.registerLayer !== "function") return () => {};
  const command = {
    name: CHECKLIST_COMMAND,
    title: "Show current stage checklist",
    desc: "Open the current stage's read-only checklist",
    category: "Work Context",
    namespace: "palette",
    run: () => openChecklistDialog(api, controller.resultFor(sessionId())),
  };
  return api.keymap.registerLayer({
    commands: [command],
    bindings: [{ key: CHECKLIST_SHORTCUT, cmd: CHECKLIST_COMMAND, desc: command.title }],
  });
};

const ACTIVE_WORKSPACE_SESSION = "__active_" + "work" + "_context_workspace__";

// Optional TUI entry point. It is deliberately not imported by the server plugin.
export const tui = async (api, options = {}) => {
  if (activeTuiInstances.has(api) || api?.[ACTIVE_TUI_KEY]) return activeTuiInstances.get(api) || api[ACTIVE_TUI_KEY];
  if (!api?.slots?.register) return;
  const projectRoot = await resolveProjectRoot(api, options);
  if (!projectRoot) return;
  const projectApi = withProjectRoot(api, projectRoot);

  const initialSessionId = api.route?.current?.name === "session"
    ? api.route.current.params?.sessionID
      || api.route.current.params?.sessionId
      || api.route.current.params?.session_id
    : undefined;
  const controller = createStagesTuiController({
    projectRoot,
    read: api.stagesSnapshotProvider || readStagesSnapshot,
    debounceMs: options.debounceMs,
    pollMs: options.pollMs,
    loaderMs: options.loaderMs,
    createSignal: options.runtime?.createSignal,
    attention: api.workContextAttention,
  });
  const stageSwitcher = createStageSwitcherFlow(projectApi);
  const unregisterDependencyToggle = registerDependencyToggle(api, controller, projectRoot);
  let currentSessionId = initialSessionId;
  const unregisterDependencyTree = registerDependencyTree(api, controller, () => currentSessionId || ACTIVE_WORKSPACE_SESSION);
  const unregisterChecklist = registerChecklist(api, controller, () => currentSessionId || ACTIVE_WORKSPACE_SESSION);
  let storageWatcher;
  const activeToolCalls = new Map();
  const activeToolParts = new Map();
  let attentionRefreshTimer;
  const refreshAttention = () => {
    if (activeToolCalls.size > 0) return;
    if (attentionRefreshTimer) clearTimeout(attentionRefreshTimer);
    attentionRefreshTimer = setTimeout(() => {
      attentionRefreshTimer = undefined;
      void api.workContextAttention?.refresh?.();
    }, options.debounceMs ?? DEBOUNCE_MS);
  };
  try {
    storageWatcher = fs.watch(path.join(projectRoot, ".work-context"), { recursive: true }, () => {
      refreshAttention();
      controller.scheduleRefresh(currentSessionId);
    });
  } catch {
    // Missing storage is valid; the provider will continue to expose an empty state.
  }

  let cleanup = () => {};
  const unregisterSlot = api.slots.register({
      dispose: () => cleanup(),
      slots: {
      sidebar_content: (slotContext = {}, slotState = {}) => {
        const sessionId = sessionIdForSlot(api, initialSessionId, slotContext, slotState) || ACTIVE_WORKSPACE_SESSION;
        currentSessionId = sessionId;
        return renderStagesSlot(controller, api.theme, sessionId, options.runtime, api.workContextAttention, (stage) => stageSwitcher.select(stage.id), () => sessionModelLabel(api, sessionId));
      },
    },
  });
  const unsubscribe = api.event?.on?.("session.updated", (event) => {
    refreshAttention();
    controller.scheduleRefresh(sessionIdFromEvent(event));
  });
  const setToolBarrier = (value) => {
    controller.setBlocked(value);
    void api.workContextAttention?.setBlocked?.(value);
  };
  const releaseCall = (callKey) => {
    const active = activeToolCalls.get(callKey);
    if (!active) return false;
    clearTimeout(active.timer);
    activeToolCalls.delete(callKey);
    if (active.partId) activeToolParts.delete(`${active.sessionId}\0${active.partId}`);
    controller.scheduleRefresh(active.sessionId);
    if (activeToolCalls.size === 0) {
      void api.workContextAttention?.refresh?.();
      setToolBarrier(false);
    }
    return true;
  };
  const releaseSession = (sessionId) => {
    for (const [callKey, active] of activeToolCalls) {
      if (active.sessionId === sessionId) releaseCall(callKey);
    }
  };
  const unsubscribeTool = api.event?.on?.("message.part.updated", (event) => {
    const toolState = workContextToolState(event);
    if (!toolState?.sessionId) return;
    if (["completed", "error"].includes(toolState.status)) {
      if (!releaseCall(toolState.callKey)) {
        controller.scheduleRefresh(toolState.sessionId);
        refreshAttention();
      }
    } else {
      if (activeToolCalls.size === 0) setToolBarrier(true);
      if (!activeToolCalls.has(toolState.callKey)) {
        const timer = setTimeout(() => releaseCall(toolState.callKey), 5 * 60 * 1000);
        timer.unref?.();
        const partId = event?.properties?.part?.id;
        activeToolCalls.set(toolState.callKey, { sessionId: toolState.sessionId, partId, timer });
        if (partId) activeToolParts.set(`${toolState.sessionId}\0${partId}`, toolState.callKey);
      }
    }
  });
  const unsubscribeRemoved = api.event?.on?.("message.part.removed", (event) => {
    const part = event?.properties?.part;
    const sessionId = sessionIdFromEvent(event);
    const partId = event?.properties?.partID || part?.id;
    const callId = part?.callID || part?.callId || event?.properties?.callID || event?.properties?.callId;
    const callKey = sessionId && partId ? activeToolParts.get(`${sessionId}\0${partId}`) : null;
    if (callKey) releaseCall(callKey);
    else if (sessionId && callId) releaseCall(`${sessionId}\0${callId}`);
  });
  const unsubscribeIdle = api.event?.on?.("session.idle", (event) => releaseSession(sessionIdFromEvent(event)));
  const unsubscribeError = api.event?.on?.("session.error", (event) => releaseSession(sessionIdFromEvent(event)));
  await controller.load(initialSessionId);

  let cleaned = false;
  cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (activeTuiInstances.get(api) === cleanup) activeTuiInstances.delete(api);
    if (api?.[ACTIVE_TUI_KEY] === cleanup) delete api[ACTIVE_TUI_KEY];
    controller.dispose();
    if (attentionRefreshTimer) clearTimeout(attentionRefreshTimer);
    attentionRefreshTimer = undefined;
    for (const active of activeToolCalls.values()) clearTimeout(active.timer);
    if (activeToolCalls.size > 0) void api.workContextAttention?.setBlocked?.(false);
    activeToolCalls.clear();
    activeToolParts.clear();
    storageWatcher?.close();
    disposeRegistration(unsubscribe);
    disposeRegistration(unsubscribeTool);
    disposeRegistration(unsubscribeRemoved);
    disposeRegistration(unsubscribeIdle);
    disposeRegistration(unsubscribeError);
    disposeRegistration(unregisterSlot);
    disposeRegistration(unregisterDependencyToggle);
    disposeRegistration(unregisterDependencyTree);
    disposeRegistration(unregisterChecklist);
  };
  api[ACTIVE_TUI_KEY] = cleanup;
  activeTuiInstances.set(api, cleanup);
  api.lifecycle?.onDispose?.(cleanup);
  return cleanup;
};

export default { id: "work-context-stages", tui };
