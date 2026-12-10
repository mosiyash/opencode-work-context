import { WorkContext } from "./core.js";
import { capabilityProfileMode, readCapabilityMappings, stageCapabilityProfiles } from "./capability-profiles.js";

const emptySnapshot = () => ({
  schema: 1,
  workspace: null,
  stages: [],
  currentStage: null,
  sessionDiagnostics: { schema: 1, status: "ok", findings: [] },
  generatedAt: new Date().toISOString(),
});

/**
 * Build the TUI read model from canonical metadata and the event stream.
 * openExisting is intentional: this boundary must never initialize storage.
 */
export function readStagesSnapshot({ projectRoot, sessionId }) {
  try {
    const context = WorkContext.openExisting(projectRoot, { sessionId, actor: "OpenCode TUI" });
    return context.storage.withReadScope(() => {
      const sessionDiagnostics = context.diagnoseSessionAssociations(sessionId || null).data;
      let session = sessionId ? context.sessionAffinityByOpenCodeId(sessionId) : null;
      if (!session && sessionId) {
        const conflict = sessionDiagnostics.findings[0];
        session = conflict
          ? context.sessionById(conflict.presumed_original_association.stage_session_id)
          : context.sessionById(sessionId);
      }
      if (!session) {
        const activeWorkspaces = context.listWorkspaces().data.filter((workspace) => workspace.status === "in_progress");
        if (activeWorkspaces.length === 1) {
          const workspaceStages = context.listStages(activeWorkspaces[0].workspace).data;
          session = workspaceStages.sessions.find((item) => item.state === "active") || null;
          if (!session) session = { workspace: activeWorkspaces[0].workspace, stage: null };
        }
      }
      if (!session) return { ok: true, data: { ...emptySnapshot(), sessionDiagnostics } };

      const workspace = context.storage.readWorkspace(session.workspace).data;
      const mode = workspace.mode || "standard";
      const commitMode = workspace.commit_mode || "manual";
      const candidateProjection = mode === "startup" ? context.candidates().activeProjection(session.workspace) : null;
      const coverageProjection = mode === "startup" ? context.candidates().committedCoverageProjection(session.workspace) : null;
      const deliveryProjection = context.deliveries().projection(session.workspace);
      const delivery = deliveryProjection.committed.count || deliveryProjection.environments.length || deliveryProjection.unavailable
        ? { committed: deliveryProjection.committed.count, plan_needed: deliveryProjection.plan_needed, environments: deliveryProjection.environments, ...(deliveryProjection.unavailable ? { unavailable: true } : {}) }
        : null;
      const allStages = context.listStages(session.workspace).data.stages;
      const visibleStages = allStages
        .filter((stage) => stage.status !== "archived")
        .sort((left, right) => Number(left.stage) - Number(right.stage));
      const visibleStageIds = new Set(visibleStages.map((stage) => stage.stage));
      const capabilityMappings = capabilityProfileMode(context.storage) === "advisory" ? readCapabilityMappings(context.storage) : null;
      const stages = visibleStages
        .map((stage) => ({
          id: stage.stage,
          title: stage.title,
          status: stage.status,
          description: stage.description,
          depends_on: stage.depends_on.filter((dependency) => visibleStageIds.has(dependency)),
           tracker_links: stage.tracker_links || [],
           ...(stage.commit_mode ? { commit_mode: stage.commit_mode } : {}),
          ...stageCapabilityProfiles(context.storage, stage, capabilityMappings),
          ...(candidateProjection?.by_stage[stage.stage] ? { candidates: candidateProjection.by_stage[stage.stage] } : {}),
           ...(coverageProjection?.by_stage[stage.stage] ? { committed_coverage: coverageProjection.by_stage[stage.stage] } : {}),
           ...(stage.depends_on.length ? { dependency_context: context.handoffs().context(session.workspace, stage.stage, allStages) } : {}),
           current: stage.stage === session.stage,
        }));
      const currentStage = stages.some((stage) => stage.current) ? session.stage : null;
      if (currentStage) {
        const execution = context.readStageExecution(session.workspace, currentStage).data;
        if (execution.revision > 0) Object.assign(stages.find((stage) => stage.id === currentStage), { execution });
      }

      return {
        ok: true,
        data: {
          schema: 1,
          workspace: { id: workspace.workspace, title: workspace.title, status: workspace.status, mode, commit_mode: commitMode, ...(candidateProjection ? { candidates: candidateProjection.summary } : {}), ...(delivery ? { delivery } : {}) },
          stages,
          currentStage,
          sessionDiagnostics,
          generatedAt: new Date().toISOString(),
        },
      };
    });
  } catch (error) {
    if (error.code === "NOT_FOUND") return { ok: true, data: emptySnapshot() };
    return {
      ok: false,
      error: { code: error.code || "STORAGE_ERROR", message: error.message, details: error.details || {} },
      data: emptySnapshot(),
    };
  }
}
