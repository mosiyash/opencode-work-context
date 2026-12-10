import fs from "node:fs";
import { createToolDefinitions } from "../src/tool-definitions.js";
import { contextFor, runtimeSelfReport, titleFor } from "../src/opencode-adapter.js";
import { readTuiState } from "./tui-state.js";
import { appendDependencyNotices, appendIntegrationNotices, canAppendIntegrationNotices, consumeDependencyNotices, consumeIntegrationNotices } from "../src/integration-notices.js";
import { withLock } from "../src/storage.js";
import { warmToolWorkers } from "../src/tool-worker-execution.js";

const TITLE_REFRESH_TOOLS = new Set([
  "work_context_create_workspace",
  "work_context_start_session",
  "work_context_add_stage",
  "work_context_rename_stage",
  "work_context_archive_stage",
  "work_context_reopen_stage",
  "work_context_restore_stage",
  "work_context_link_issue",
  "work_context_unlink_issue",
  "work_context_close_session",
  "work_context_force_close_session",
  "work_context_handoff_stage",
  "work_context_abandon_stage",
  "work_context_finish_stage",
  "work_context_workspace_finish",
]);

export default async ({ client, directory, worktree }) => {
  const projectRoot = worktree === "/" ? directory : (worktree || directory);
  const toolWorkerLease = await warmToolWorkers({ directory, worktree });
  const titleRefresher = createSessionTitleRefresher(client, projectRoot, directory);
  return {
    tool: createToolDefinitions({ runtimeEvidence: runtimeSelfReport(projectRoot) }),
    dispose: async () => {
      titleRefresher.dispose();
      await toolWorkerLease.dispose();
    },
    "tool.execute.after": async ({ tool, sessionID }) => {
      if (!TITLE_REFRESH_TOOLS.has(tool) || !sessionID) return;
      titleRefresher.request(sessionID);
    },
    "experimental.chat.system.transform": async ({ sessionID, model }, output) => {
      try {
        if (!sessionID || !model || !output || !canAppendIntegrationNotices(output.system)) return;
        const projectRoot = worktree === "/" ? directory : (worktree || directory);
        const context = contextFor(projectRoot, sessionID);
        if (!fs.existsSync(context.storage.root)) return;
        const notices = withLock(context.storage.lockPath("write"), () => {
          const finding = context.diagnoseSessionAssociations(sessionID).data.findings[0];
          if (finding) return { integration: [], dependency: [], reminder: null };
          const session = context.sessionByOpenCodeId(sessionID);
          if (!session) return { integration: [], dependency: [], reminder: null };
          const coverage = context.candidates().committedCoverageProjection(session.workspace).by_stage[session.stage]?.items || [];
          const stages = context.listStages(session.workspace).data.stages;
          const stage = stages.find((item) => item.stage === session.stage);
          return {
            integration: consumeIntegrationNotices(projectRoot, sessionID, { personalRoot: context.storage.personalRoot, coverage }),
            dependency: consumeDependencyNotices(projectRoot, sessionID, { personalRoot: context.storage.personalRoot, records: context.handoffs().read(session.workspace).records, dependencies: stage?.depends_on || [], dependencyGenerations: Object.fromEntries((stage?.depends_on || []).map((dependency) => [dependency, stage.dependency_epochs?.[dependency]?.generation || 1])) }),
            reminder: context.mandatoryChecklistReminder(session.workspace, session.stage),
          };
        }, { owner: "work-context integration notice", session: sessionID });
        appendIntegrationNotices(output.system, notices.integration);
        appendDependencyNotices(output.system, notices.dependency);
        if (notices.reminder) output.system.push(notices.reminder);
      } catch {
        // Local notice delivery is best effort and must not interrupt a model request.
      }
    },
  };
};

function createSessionTitleRefresher(client, projectRoot, directory) {
  const refreshes = new Map();
  let disposed = false;
  const schedule = (sessionId, state) => {
    if (disposed || state.running || state.scheduled) return;
    state.scheduled = setImmediate(() => {
      state.scheduled = null;
      if (!disposed && refreshes.get(sessionId) === state) start(sessionId, state);
    });
  };
  const start = (sessionId, state) => {
    state.running = (async () => {
      while (!disposed && state.completed < state.requested) {
        const requested = state.requested;
        await updateSessionTitle(client, projectRoot, state.directory, sessionId, () => !disposed && refreshes.get(sessionId) === state);
        state.completed = requested;
      }
    })().catch(() => {
      // Session title refresh is best effort and must not delay tool completion.
    }).finally(() => {
      state.running = null;
      if (disposed || refreshes.get(sessionId) !== state) return;
      if (state.completed < state.requested) schedule(sessionId, state);
      else refreshes.delete(sessionId);
    });
  };
  return {
    request(sessionId, eventDirectory = directory) {
      if (disposed || !sessionId) return;
      const state = refreshes.get(sessionId) || { requested: 0, completed: 0, running: null, scheduled: null, directory: eventDirectory };
      state.requested += 1;
      state.directory = eventDirectory;
      refreshes.set(sessionId, state);
      schedule(sessionId, state);
    },
    dispose() {
      disposed = true;
      for (const state of refreshes.values()) {
        if (state.scheduled) clearImmediate(state.scheduled);
      }
      refreshes.clear();
    },
  };
}

async function updateSessionTitle(client, projectRoot, directory, sessionId, isActive = () => true) {
  try {
    if (!isActive()) return;
    const context = contextFor(projectRoot, sessionId);
    const affinity = context.sessionAffinityByOpenCodeId(sessionId);
    const session = affinity
      ? context.sessionByOpenCodeId(sessionId, affinity.workspace, affinity.stage) || affinity
      : context.sessionById(sessionId);
    if (!session) return;
    const title = titleFor(context, session.workspace, session.stage, sessionId, session, readTuiState(projectRoot).sidebar_dependencies === true);
    if (!title) return;
    const current = await client.session.get({ path: { id: sessionId }, query: { directory } });
    if (!isActive()) return;
    const currentSession = current.data ?? current;
    if (currentSession.title !== title) await client.session.update({ path: { id: sessionId }, query: { directory }, body: { title } });
  } catch {
    // Storage/API failures must not break tool execution or the server hook.
  }
}
