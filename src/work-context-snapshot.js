import { WorkContext } from "./core.js";
import { capabilityProfileMode, readCapabilityMappings, stageCapabilityProfiles } from "./capability-profiles.js";

const emptySnapshot = () => ({
  schema: 1,
  workspaces: [],
  currentWorkspace: null,
  currentStage: null,
  sessionDiagnostics: { schema: 1, status: "ok", findings: [] },
  generatedAt: new Date().toISOString(),
});

const errorResult = (error) => ({
  ok: false,
  error: {
    code: error?.code || "STORAGE_ERROR",
    message: error?.message || "Cannot read work-context storage",
    details: error?.details || {},
  },
  data: emptySnapshot(),
});

const sessionFor = (context, sessionId) => {
  if (!sessionId) return null;
  const conflict = context.diagnoseSessionAssociations(sessionId).data.findings[0];
  if (conflict) return context.sessionById(conflict.presumed_original_association.stage_session_id);
  return context.sessionAffinityByOpenCodeId(sessionId) || context.sessionById(sessionId);
};

const readWorkspace = (context, record, currentSession, capabilityMappings) => {
  const listed = context.listStages(record.workspace).data;
  const sessions = listed.sessions;
  const matchingSession = currentSession?.workspace === record.workspace
    ? currentSession
    : sessions.find((session) => session.session_id === currentSession?.session_id);
  const currentStage = matchingSession?.stage || null;
  const mode = record.mode || "standard";
  const commitMode = record.commit_mode || "manual";
  const candidateProjection = mode === "startup" ? context.candidates().activeProjection(record.workspace) : null;
  const coverageProjection = mode === "startup" ? context.candidates().committedCoverageProjection(record.workspace) : null;
  const deliveryProjection = context.deliveries().projection(record.workspace);
  const delivery = deliveryProjection.committed.count || deliveryProjection.environments.length || deliveryProjection.unavailable
    ? { committed: deliveryProjection.committed.count, plan_needed: deliveryProjection.plan_needed, environments: deliveryProjection.environments, ...(deliveryProjection.unavailable ? { unavailable: true } : {}) }
    : null;
  const visibleStages = listed.stages
    .filter((stage) => stage.status !== "archived")
    .sort((left, right) => Number(left.stage) - Number(right.stage));
  const visibleStageIds = new Set(visibleStages.map((stage) => stage.stage));
  return {
    id: record.workspace,
    title: record.title,
    status: record.status,
    mode,
    commit_mode: commitMode,
    ...(candidateProjection ? { candidates: candidateProjection.summary } : {}),
    ...(delivery ? { delivery } : {}),
    stages: visibleStages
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
        ...(stage.depends_on.length ? { dependency_context: context.handoffs().context(record.workspace, stage.stage, listed.stages) } : {}),
        current: stage.stage === currentStage,
      })),
    currentStage,
    sessions,
    activeSession: sessions.find((session) => session.state === "active") || null,
  };
};

/** Read all canonical metadata without initializing or projecting storage. */
export function readWorkContextSnapshot({ projectRoot, sessionId } = {}) {
  try {
    const context = WorkContext.openExisting(projectRoot, { sessionId, actor: "OpenCode TUI" });
    return context.storage.withReadScope(() => {
      const currentSession = sessionFor(context, sessionId);
      const sessionDiagnostics = context.diagnoseSessionAssociations(sessionId || null).data;
      const capabilityMappings = capabilityProfileMode(context.storage) === "advisory" ? readCapabilityMappings(context.storage) : null;
      const workspaces = context.listWorkspaces().data
        .sort((left, right) => left.workspace.localeCompare(right.workspace))
        .map((record) => readWorkspace(context, record, currentSession, capabilityMappings));
      const currentWorkspace = currentSession?.workspace
        && workspaces.some((workspace) => workspace.id === currentSession.workspace)
        ? currentSession.workspace
        : null;
      return {
        ok: true,
        data: {
          schema: 1,
          workspaces,
          currentWorkspace,
          currentStage: currentWorkspace
            ? workspaces.find((workspace) => workspace.id === currentWorkspace)?.currentStage || null
            : null,
          sessionDiagnostics,
          generatedAt: new Date().toISOString(),
        },
      };
    });
  } catch (error) {
    return errorResult(error);
  }
}
