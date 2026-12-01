import { contextFor } from "../src/opencode-adapter.js";
import { nativeSessionId } from "../src/sessions.js";
import { isDependencySatisfied } from "../src/stage-status.js";
import { readTuiState, updateTuiState } from "./tui-state.js";
import { acknowledgeNavigation, attentionForSession, attentionIndicatorText, attentionReasonText } from "./attention.js";

const TERMINAL_STATUSES = new Set(["completed", "cancelled", "archived"]);
const SESSION_STATE_RANK = { active: 0, handed_off: 1, abandoned: 2, closed: 3 };
const RECENT_STAGE_LIMIT = 5;
const recentStagesByApi = new WeakMap();

const errorResult = (code, message, details = {}) => ({ ok: false, error: { code, message, details } });
const currentSessionId = (api) => api?.route?.current?.params?.sessionID || api?.route?.current?.params?.sessionId;
const projectRoot = (api) => api?.state?.path?.worktree || api?.state?.path?.directory;

const readRecentState = (root) => {
  const recent = readTuiState(root).recent_stages;
  if (!recent || typeof recent !== "object" || Array.isArray(recent)) return {};
  return Object.fromEntries(Object.entries(recent).map(([workspace, stages]) => [
    workspace,
    Array.isArray(stages) ? stages.filter((stage) => /^\d{2}$/.test(stage)).slice(0, RECENT_STAGE_LIMIT) : [],
  ]));
};

const persistRecentState = (root, store) => {
  updateTuiState(root, (state) => ({ ...state, recent_stages: Object.fromEntries(store) }));
};

const recentStageStore = (api) => {
  let store = recentStagesByApi.get(api);
  if (!store) {
    store = new Map(Object.entries(readRecentState(projectRoot(api))));
    recentStagesByApi.set(api, store);
  }
  return store;
};

/** Keep navigation history in the plugin session; work-context storage stays unchanged. */
export const rememberRecentStage = (api, workspace, stage) => {
  if (!api || !workspace || !stage) return;
  const store = recentStageStore(api);
  const recent = store.get(workspace) || [];
  store.set(workspace, [stage, ...recent.filter((id) => id !== stage)].slice(0, RECENT_STAGE_LIMIT));
  persistRecentState(projectRoot(api), store);
};

export const recentStageIds = (api, workspace) => [...(recentStageStore(api).get(workspace) || [])];

export const selectStageSession = (sessions = [], attention) => sessions
  .filter((session) => nativeSessionId(session))
  .sort((left, right) => Number(Boolean(attention?.(nativeSessionId(right)))) - Number(Boolean(attention?.(nativeSessionId(left))))
    || (SESSION_STATE_RANK[left.state] ?? 9) - (SESSION_STATE_RANK[right.state] ?? 9)
    || String(right.updated_at || right.started_at || "").localeCompare(String(left.updated_at || left.started_at || ""))
    || Number(right.ordinal || 0) - Number(left.ordinal || 0))[0] || null;

/** Read the current workspace, including terminal stages omitted from the overview modal. */
export const readStageSwitcherSnapshot = ({ projectRoot: root, sessionId } = {}) => {
  try {
    const context = contextFor(root, sessionId, "OpenCode TUI");
    const current = context.sessionAffinityByOpenCodeId(sessionId) || context.sessionById(sessionId);
    if (!current) return errorResult("STAGE_CONTEXT_REQUIRED", "The current OpenCode session is not associated with a work-context stage");
    const listed = context.listStages(current.workspace).data;
    const workspace = context.listWorkspaces().data.find((item) => item.workspace === current.workspace);
    if (!workspace) return errorResult("NOT_FOUND", "The current work-context workspace no longer exists");
    return {
      ok: true,
      data: {
        workspace: { id: current.workspace, title: workspace.title, status: workspace.status },
        currentStage: current.stage,
        stages: listed.stages.map((stage) => {
          const sessions = listed.sessions.filter((session) => session.stage === stage.stage);
          const blockers = (stage.depends_on || []).filter((dependency) => !isDependencySatisfied(listed.stages.find((item) => item.stage === dependency)));
          return {
            id: stage.stage,
            title: stage.title,
            description: stage.description,
            status: stage.status,
            current: stage.stage === current.stage,
            blockers,
            blocked: blockers.length > 0,
            sessions,
            selectedSession: selectStageSession(sessions),
          };
        }),
      },
    };
  } catch (error) {
    return errorResult(error.code || "STORAGE_ERROR", error.message || "Cannot read work-context storage", error.details || {});
  }
};

const navigateToSession = (api, sessionID) => {
  if (typeof api?.route?.navigate !== "function") return errorResult("SESSION_SWITCH_UNAVAILABLE", "This OpenCode host cannot switch sessions from a TUI plugin");
  try {
    const observed = attentionForSession(api, sessionID)?.eventKey;
    api.ui?.dialog?.clear?.();
    api.route.navigate("session", { sessionID });
    acknowledgeNavigation(api, sessionID, observed);
    return { ok: true, data: { opencode_session_id: sessionID, created: false } };
  } catch (error) {
    return errorResult(error.code || "SESSION_SWITCH_ERROR", error.message || "OpenCode could not open the selected session");
  }
};

export const startStageSession = async (api, { workspace, stage, title }, { readContext = contextFor } = {}) => {
  const root = projectRoot(api);
  if (!root) return errorResult("PROJECT_ROOT_REQUIRED", "The OpenCode project root is unavailable");
  if (typeof api?.client?.session?.create !== "function") return errorResult("SESSION_CREATE_UNAVAILABLE", "This OpenCode host cannot create sessions from a TUI plugin");
  if (typeof api?.client?.session?.command !== "function") return errorResult("SESSION_COMMAND_UNAVAILABLE", "This OpenCode host cannot run the work-context resume command in a new session");
  let opencodeSessionId;
  try {
    const response = await api.client.session.create({
      directory: root,
      title,
      metadata: { work_context_workspace: workspace, work_context_stage: stage },
    }, { throwOnError: true });
    const created = response?.data || response;
    opencodeSessionId = created?.id;
    if (!opencodeSessionId) return errorResult("SESSION_CREATE_ERROR", "OpenCode did not return the created session ID");
    const switched = navigateToSession(api, opencodeSessionId);
    if (!switched.ok) throw Object.assign(new Error(switched.error.message), { code: switched.error.code });
    await api.client.session.command({
      sessionID: opencodeSessionId,
      directory: root,
      command: "wc",
      arguments: `resume ${workspace} ${stage}`,
    }, { throwOnError: true });
    const context = readContext(root, opencodeSessionId, "OpenCode TUI");
    const bound = context.sessionByOpenCodeId(opencodeSessionId, workspace, stage, null);
    if (!bound) return errorResult("SESSION_START_INCOMPLETE", "The resume command completed without binding the new OpenCode session", { opencode_session_id: opencodeSessionId });
    return { ok: true, data: { ...bound, opencode_session_id: opencodeSessionId, created: true, opened: true } };
  } catch (error) {
    const current = currentSessionId(api);
    if (opencodeSessionId && current !== opencodeSessionId && typeof api?.client?.session?.delete === "function") {
      try { await api.client.session.delete({ sessionID: opencodeSessionId, directory: root }, { throwOnError: true }); } catch {}
    }
    return errorResult(error.code || "SESSION_START_ERROR", error.message || "Could not start the work-context session", error.details || {});
  }
};

export const switchToStage = async (api, stage, options = {}) => {
  if (typeof api?.route?.navigate !== "function") return errorResult("SESSION_SWITCH_UNAVAILABLE", "This OpenCode host cannot switch sessions from a TUI plugin");
  const existing = stage.selectedSession || selectStageSession(stage.sessions);
  if (existing) {
    const switched = navigateToSession(api, nativeSessionId(existing));
    if (switched.ok) {
      rememberRecentStage(api, options.workspace, stage.id);
      rememberRecentStage(api, options.workspace, options.currentStage);
    }
    return switched;
  }
  if (TERMINAL_STATUSES.has(stage.status)) return errorResult("INVALID_STATE", `Cannot create a session for a ${stage.status} stage`);
  if (stage.blocked) return errorResult("INVALID_STATE", `Complete dependencies ${stage.blockers.join(", ")} before starting this stage`, { blockers: stage.blockers });
  const started = await (options.start || startStageSession)(api, { workspace: options.workspace, stage: stage.id, title: stage.title });
  if (!started.ok) return started;
  if (!started.data.opened) {
    const switched = navigateToSession(api, started.data.opencode_session_id);
    if (!switched.ok) return switched;
  }
  rememberRecentStage(api, options.workspace, stage.id);
  rememberRecentStage(api, options.workspace, options.currentStage);
  return { ok: true, data: { ...started.data, created: true } };
};

export const createStageSwitcherFlow = (api, { read = readStageSwitcherSnapshot, start = startStageSession } = {}) => {
  const toast = (message, variant = "warning") => api?.ui?.toast?.({ message, variant });
  const select = async (stageId) => {
    let result;
    try { result = await read({ projectRoot: projectRoot(api), sessionId: currentSessionId(api) }); }
    catch (error) { result = errorResult(error.code || "STORAGE_ERROR", error.message || "Cannot read work-context storage"); }
    if (!result?.ok) {
      toast(`${result?.error?.code || "STORAGE_ERROR"}: ${result?.error?.message || "Cannot read work-context storage"}`, "error");
      return result;
    }
    const stage = result.data.stages.find((item) => item.id === stageId);
    if (!stage) {
      const missing = errorResult("NOT_FOUND", "The selected work-context stage no longer exists");
      toast(`${missing.error.code}: ${missing.error.message}`, "error");
      return missing;
    }
    const selected = {
      ...stage,
      attention: api.workContextAttention?.attentionForStage?.(result.data.workspace.id, stage.id),
      selectedSession: selectStageSession(stage.sessions, (id) => attentionForSession(api, id)),
    };
    const switched = await switchToStage(api, selected, { workspace: result.data.workspace.id, currentStage: result.data.currentStage, start });
    if (!switched.ok) toast(`${switched.error.code}: ${switched.error.message}`, "error");
    else toast(switched.data.created ? "Stage session created" : "Stage session opened", "success");
    return switched;
  };
  const open = async () => {
    let result;
    try { result = await read({ projectRoot: projectRoot(api), sessionId: currentSessionId(api) }); }
    catch (error) { result = errorResult(error.code || "STORAGE_ERROR", error.message || "Cannot read work-context storage"); }
    if (!result?.ok) { toast(`${result?.error?.code || "STORAGE_ERROR"}: ${result?.error?.message || "Cannot read work-context storage"}`, "error"); return result; }
    const { workspace, stages } = result.data;
    const sessionAttention = (id) => attentionForSession(api, id);
    const stageAttention = (id) => api.workContextAttention?.attentionForStage?.(workspace.id, id);
    const decorated = stages.map((stage) => ({ ...stage, attention: stageAttention(stage.id), selectedSession: selectStageSession(stage.sessions, sessionAttention) }));
    rememberRecentStage(api, workspace.id, result.data.currentStage);
    const recent = recentStageIds(api, workspace.id)
      .map((id) => decorated.find((stage) => stage.id === id))
      .filter((stage) => stage && !stage.current);
    const current = decorated.filter((stage) => stage.current);
    const needsAttention = decorated.filter((stage) => !stage.current && stage.attention);
    const ordinary = decorated.filter((stage) => !stage.current && !stage.attention);
    const optionFor = (stage, category) => {
      const available = (stage.sessions || []).filter((session) => nativeSessionId(session)).length;
      const state = stage.blocked ? `blocked by ${stage.blockers.join(", ")}` : stage.status;
      return {
        title: `${stage.current ? ">" : " "} ${attentionIndicatorText(stage.attention)} ${stage.id}. ${stage.title}`.replace(/  +/g, " "),
        description: `${stage.attention ? `needs attention: ${attentionReasonText(stage.attention.reason)} (${stage.attention.count}) · ` : ""}${state} · ${available ? `${available} session${available === 1 ? "" : "s"}` : TERMINAL_STATUSES.has(stage.status) || stage.blocked ? "no session available" : "new session"}`,
        category,
        disabled: (TERMINAL_STATUSES.has(stage.status) || stage.blocked) && !available,
        value: stage,
      };
    };
    api.ui.dialog.setSize?.("medium");
    api.ui.dialog.replace(() => api.ui.DialogSelect({
      title: `Switch stage · ${workspace.id}  ${workspace.title}`,
      placeholder: "Search stages",
      options: [
        ...current.map((stage) => optionFor(stage, "Current")),
        ...needsAttention.map((stage) => optionFor(stage, "Needs attention")),
        ...recent.filter((stage) => !stage.attention).map((stage) => optionFor(stage, "Recent")),
        ...ordinary.map((stage) => optionFor(stage, stage.status)),
      ],
      onSelect: (option) => void (async () => {
        await select(option.value.id);
      })(),
    }));
    return result;
  };
  return { open, select };
};

export const openStageSwitcher = (api, options = {}) => {
  if (typeof api?.ui?.DialogSelect !== "function" || typeof api?.ui?.dialog?.replace !== "function") return false;
  void createStageSwitcherFlow(api, options).open();
  return true;
};
