import { reduceSessions } from "./sessions.js";
import { ERROR_CODES } from "./errors.js";

export const SESSION_ASSOCIATION_SPLIT_BRAIN = ERROR_CODES.SESSION_ASSOCIATION_SPLIT_BRAIN;

const association = (session) => ({
  workspace: session.workspace,
  stage: session.stage,
  stage_session_id: session.session_id,
  started_at: session.started_at,
});

export function diagnoseSessionAssociations(events, opencodeSessionId = null) {
  const groups = new Map();
  for (const session of reduceSessions(events)) {
    if (session.state !== "active" || !session.opencode_session_id) continue;
    if (opencodeSessionId && session.opencode_session_id !== opencodeSessionId) continue;
    const grouped = groups.get(session.opencode_session_id) || [];
    grouped.push(session);
    groups.set(session.opencode_session_id, grouped);
  }

  const findings = [...groups.entries()]
    .filter(([, sessions]) => sessions.length > 1)
    .map(([nativeSessionId, sessions]) => ({
      code: SESSION_ASSOCIATION_SPLIT_BRAIN,
      severity: "error",
      message: "One OpenCode session is associated with multiple active work-context stage sessions.",
      opencode_session_id: nativeSessionId,
      presumed_original_association: association(sessions[0]),
      conflicting_associations: sessions.slice(1).map(association),
      recovery: {
        status: "manual_recovery_required",
        steps: [
          "Treat the earliest active association as the presumed original until the session history is reviewed.",
          "Explicitly hand off or close only the incorrect later association.",
          "Do not force-close the presumed original association merely because a later association exists.",
          "Open a separate OpenCode session before resuming another stage.",
        ],
      },
    }));

  return { schema: 1, status: findings.length ? "conflict" : "ok", findings };
}
