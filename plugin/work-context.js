import fs from "node:fs";
import { createToolDefinitions } from "../src/tool-definitions.js";
import { contextFor, runtimeSelfReport, titleFor } from "../src/opencode-adapter.js";
import { readTuiState } from "./tui-state.js";
import { appendIntegrationNotices, canAppendIntegrationNotices, consumeIntegrationNotices } from "../src/integration-notices.js";
import { withLock } from "../src/storage.js";

export default async ({ client, directory, worktree }) => ({
  tool: createToolDefinitions({ runtimeEvidence: runtimeSelfReport(worktree === "/" ? directory : (worktree || directory)) }),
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
        if (finding) return [];
        const session = context.sessionByOpenCodeId(sessionID);
        if (!session) return [];
        const coverage = context.candidates().committedCoverageProjection(session.workspace).by_stage[session.stage]?.items || [];
        return consumeIntegrationNotices(projectRoot, sessionID, { personalRoot: context.storage.personalRoot, coverage });
      }, { owner: "work-context integration notice", session: sessionID });
      appendIntegrationNotices(output.system, notices);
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
});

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
