import fs from "node:fs";
import { createToolDefinitions } from "../src/tool-definitions.js";
import { contextFor, runtimeSelfReport, titleFor } from "../src/opencode-adapter.js";
import { readTuiState } from "./tui-state.js";
import { appendDependencyNotices, appendIntegrationNotices, canAppendIntegrationNotices, consumeDependencyNotices, consumeIntegrationNotices } from "../src/integration-notices.js";
import { withLock } from "../src/storage.js";
import { disposeToolWorkers } from "../src/tool-worker-execution.js";

export default async ({ client, directory, worktree }) => {
  const projectRoot = worktree === "/" ? directory : (worktree || directory);
  return {
    tool: createToolDefinitions({ runtimeEvidence: runtimeSelfReport(projectRoot) }),
    dispose: () => disposeToolWorkers({ directory, worktree }),
    "tool.execute.after": async ({ tool, sessionID }) => {
      if (!tool?.startsWith("work_context_") || tool === "work_context_doctor_delivery" || !sessionID) return;
      await updateSessionTitle(client, worktree || directory, directory, sessionID);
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
    event: async ({ event }) => {
      if (event.type !== "session.updated") return;
      const info = event.properties?.info;
      const sessionId = info?.id || event.properties?.sessionID;
      const eventDirectory = info?.directory || directory;
      try {
        await updateSessionTitle(client, worktree || eventDirectory, eventDirectory, sessionId);
      } catch {
        // A malformed or unavailable work-context must not break the server hook.
      }
    },
  };
};

async function updateSessionTitle(client, projectRoot, directory, sessionId) {
  try {
    const context = contextFor(projectRoot, sessionId);
    const affinity = context.sessionAffinityByOpenCodeId(sessionId);
    const session = affinity
      ? context.sessionByOpenCodeId(sessionId, affinity.workspace, affinity.stage) || affinity
      : context.sessionById(sessionId);
    if (!session) return;
    const title = titleFor(context, session.workspace, session.stage, sessionId, session, readTuiState(projectRoot).sidebar_dependencies === true);
    if (!title) return;
    const current = await client.session.get({ path: { id: sessionId }, query: { directory } });
    const currentSession = current.data ?? current;
    if (currentSession.title !== title) await client.session.update({ path: { id: sessionId }, query: { directory }, body: { title } });
  } catch {
    // Storage/API failures must not break tool execution or the server hook.
  }
}
