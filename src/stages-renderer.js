const statusMarker = (status) => ({
  planned: "[ ]",
  in_progress: "[•]",
  completed: "[✓]",
  cancelled: "[!]",
  archived: "[-]",
}[status] || "[?]");

const compareStageIds = (left, right) => Number(left.id) - Number(right.id);
const candidateSummary = (stage) => {
  const projection = stage.candidates;
  if (!projection || !(projection.draft || projection.ready)) return null;
  if (projection.draft + projection.ready > 1) return `Pending: ${projection.draft} draft · ${projection.ready} ready`;
  const [candidate] = projection.items;
  const others = candidate.related_stages.filter((related) => related !== stage.id);
  return `Pending: ${candidate.status} · ${candidate.strategy}${others.length ? ` · also ${others.join(", ")}` : ""}`;
};
const deliverySummary = (delivery) => {
  if (!delivery) return null;
  if (delivery.unavailable) return "Delivery ! unavailable";
  if (delivery.plan_needed) return `Delivery ${delivery.committed} commits · ! plan`;
  if (delivery.environments.length === 1) {
    const [environment] = delivery.environments;
    return `Delivery ${environment.environment} · ${environment.pending} tracked pending`;
  }
  const pending = delivery.environments.reduce((total, environment) => total + environment.pending, 0);
  return `Delivery ${delivery.environments.length} environments · ${pending} tracked pending`;
};
const workspaceCandidateSummary = (candidates) => {
  if (!candidates || !(candidates.pending || candidates.ready)) return null;
  const states = [
    candidates.pending ? `…${candidates.pending}` : null,
    candidates.ready ? `✓${candidates.ready}` : null,
  ].filter(Boolean);
  return `Candidates ${states.join(" ")}`;
};
const commitModeLabel = (mode) => (mode || "manual").replace("_", "-");
export const workspaceStatusLines = (workspace, attention = "") => [
  `${workspace.mode || "standard"} · commits: ${commitModeLabel(workspace.commit_mode)}`,
  attention ? `Attention ${attention}` : null,
  workspaceCandidateSummary(workspace.candidates),
  deliverySummary(workspace.delivery),
].filter(Boolean);
const capitalize = (value) => value ? `${value[0].toUpperCase()}${value.slice(1)}` : value;
export const formatStageIds = (ids = []) => {
  const ranges = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    ranges.push(run.length >= 3 ? `${run[0]}—${run.at(-1)}` : run.join(", "));
    run = [];
  };
  for (const id of ids) {
    const previous = run.at(-1);
    if (previous && Number(id) !== Number(previous) + 1) flush();
    run.push(id);
  }
  flush();
  return ranges.join(", ");
};
  const profileSummary = (stage) => {
  return stage.execution_profile && stage.execution_depth
    ? [capitalize(stage.execution_profile), capitalize(stage.execution_depth), stage.recommended_model && capitalize(stage.recommended_model)].filter(Boolean).join(" · ")
    : null;
};

/**
 * Render normalized stages as a dependency-to-dependent forest. A stage may
 * appear more than once when multiple dependency paths reach the same join.
 */
export function renderDependencyTree(stages, { compact = false, maxTitleLength } = {}) {
  const sortedStages = [...stages].sort(compareStageIds);
  const byId = new Map(sortedStages.map((stage) => [stage.id, stage]));
  const dependents = new Map(sortedStages.map((stage) => [stage.id, []]));

  for (const stage of sortedStages) {
    for (const dependency of stage.depends_on || []) {
      dependents.get(dependency)?.push(stage);
    }
  }
  for (const children of dependents.values()) children.sort(compareStageIds);

  const roots = sortedStages.filter((stage) => !(stage.depends_on || []).some((dependency) => byId.has(dependency)));
  const lines = [];
  const branchCharacters = compact
    ? { tee: "+- ", last: "\\- ", vertical: "|  ", space: "   " }
    : { tee: "├─ ", last: "└─ ", vertical: "│  ", space: "   " };
  const stageTitle = (title) => maxTitleLength && title.length > maxTitleLength
    ? `${title.slice(0, Math.max(1, maxTitleLength - 3))}...`
    : title;
  const render = (stage, prefix, branch, ancestors) => {
    const cycle = ancestors.has(stage.id);
    lines.push(`${prefix}${branch}${statusMarker(stage.status)} ${stage.id}. ${stageTitle(stage.title)}${cycle ? " [cycle]" : ""}`);
    if (cycle) return;

    const children = dependents.get(stage.id) || [];
    const nextAncestors = new Set(ancestors).add(stage.id);
    children.forEach((child, index) => {
      const last = index === children.length - 1;
      render(child, `${prefix}${branch ? (branch === branchCharacters.last ? branchCharacters.space : branchCharacters.vertical) : ""}`, last ? branchCharacters.last : branchCharacters.tee, nextAncestors);
    });
  };

  for (const root of roots.length ? roots : sortedStages.slice(0, 1)) render(root, "", "", new Set());
  return lines.join("\n");
}

export function renderStagesPanel(result) {
  if (!result?.ok) return `work-context stages\n! unavailable: ${result?.error?.code || "STORAGE_ERROR"}`;
  const snapshot = result.data;
  if (!snapshot.workspace) return `work-context stages\n(no workspace for this session)${result.stale ? `\n! stale: ${result.error?.code || "STORAGE_ERROR"}` : ""}`;

  const lines = [
    snapshot.workspace.title,
    ...workspaceStatusLines(snapshot.workspace),
  ];
  lines.push("", `Stages · ${snapshot.workspace.status}`);
  for (const stage of snapshot.stages) {
    const pending = candidateSummary(stage);
    const profiles = profileSummary(stage);
    lines.push(`${statusMarker(stage.status)} ${stage.id}. ${stage.title}${profiles ? `\n${profiles}` : ""}${stage.commit_mode ? `\nCommits: ${commitModeLabel(stage.commit_mode)} (override)` : ""}${stage.depends_on?.length ? `\nDeps: ${formatStageIds(stage.depends_on)}` : ""}${pending ? `\n${pending}` : ""}`);
  }
  if (result.stale) lines.push(`! stale: ${result.error?.code || "STORAGE_ERROR"}`);
  return lines.join("\n");
}
