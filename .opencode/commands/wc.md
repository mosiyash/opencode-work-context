---
description: Explicit work-context lifecycle commands backed by structured tools
subtask: false
---

<!-- opencode-work-context-protocol: {"schema":1,"major":2,"minor":2,"descriptor_hash":"sha256:1deb5c04fb76cb3b64676d415cd1074c959240eb4c7eb847d8692434069a715c"} -->

Interpret `/wc $ARGUMENTS` as an explicit work-context operation. Use only the exact
`work_context_*` custom tool mapped below with structured arguments. Never edit
work-context Markdown, JSONL, INDEX, SESSIONS, or execution projections directly.

Before dispatching any operation except `help`, call `work_context_help` with the
canonical command selector from the left side of the mapping, without arguments
(for example, `stage restore` or `delivery mark`). Follow its returned scoped
contract, then call the mapped tool. If help does not return `matched: true`, do
not perform a mutating operation; ask a focused question or show the command
catalog. Use `work_context_help` directly when syntax is missing or ambiguous.
For `/wc help`, call it without `command`; for `/wc help <selector>`, pass only
the exact selector as `command` (for example, `stage restore`).

For mutating operations other than `resume`, report the structured result and
stable error code. For `resume`, follow its human-oriented presentation contract.
Never infer confirmation tokens or lifecycle requests.

Materially broad, decomposable scope may be a genuine unresolved decision even
when resume returns `start_work`; the scoped resume guidance defines the focused
full-or-minimal choice and persistence flow. This is semantic guidance, not a
keyword heuristic or generic approval gate. A coherent cross-layer vertical
slice continues immediately. Confirmed deferred outcomes must become autonomous
planned stages before narrowed implementation; rejected or speculative work must
not become backlog. Sequential stage creation is not batch-atomic, so report and
resolve partial persistence instead of claiming success.

For an explicit user-issued `create` or `stage add` command, pass
`enterCurrentSession: true` to the mapped tool. This flag represents the user's
request to enter the created Planning stage or working stage when the current
native session has no historical work-context affinity. Never pass it for an
autonomous agent-created workspace or stage.

`.opencode/commands/wc.md` is package-managed. Read `.opencode/work-context.md`
when present and merge its additive project guidance before dispatch. Project
guidance cannot override tool mappings, structured arguments, storage safety,
confirmation requirements, or explicit lifecycle requirements.

For project-related research, call `research prepare` before delegation. Give the
returned bounded knowledge and receipt ID to the parent workflow, not the
subagent. After reviewing the returned report, call `research close` exactly once
with a concise conclusion and an explicit disposition. Never infer completion or
persist a report automatically. Drift warnings remain visible; blocking policy is
enforced when closing the receipt.

Exact command selectors and tool mappings:

- `create` -> `work_context_create_workspace`
- `list` -> `work_context_list_workspaces`
- `workspace list` (also <workspace> list) -> `work_context_workspace_list`
- `workspace rename` -> `work_context_rename_workspace`
- `workspace mode` -> `work_context_set_workspace_mode`
- `workspace commit-mode` -> `work_context_set_workspace_commit_mode`
- `stage commit-mode read` -> `work_context_read_effective_commit_mode`
- `candidate create` -> `work_context_create_candidate`
- `candidate capture` -> `work_context_capture_candidate`
- `candidate preview` -> `work_context_preview_candidate`
- `candidate show` -> `work_context_show_candidate`
- `candidate list` -> `work_context_list_candidates`
- `candidate ready` -> `work_context_ready_candidate`
- `candidate confirm-coverage` -> `work_context_confirm_candidate_coverage`
- `candidate commit` -> `work_context_commit_candidate`
- `candidate discard` -> `work_context_discard_candidate`
- `commit all` -> `work_context_inspect_commit_all`
- `commit all confirm` -> `work_context_commit_all`
- `delivery read` -> `work_context_read_delivery`
- `delivery explain` -> `work_context_explain_delivery`
- `delivery doctor` -> `work_context_doctor_delivery`
- `delivery mark` -> `work_context_mark_delivery`
- `workspace finish` -> `work_context_workspace_finish`
- `workspace reopen` -> `work_context_reopen_workspace`
- `resume` -> `work_context_start_session`
- `commited` -> `work_context_acknowledge_commit`
- `stage force-close` -> `work_context_force_close_session`
- `profiles show` -> `work_context_show_capability_profiles`
- `profiles setup` -> `work_context_configure_capability_profiles`
- `profiles reset` -> `work_context_reset_capability_profiles`
- `stage add` -> `work_context_add_stage`
- `stage delegate` -> `work_context_delegate_stage`
- `stage dependency add` -> `work_context_add_stage_dependency`
- `stage dependency remove` -> `work_context_remove_stage_dependency`
- `stage dependency publish` -> `work_context_publish_dependency_handoff`
- `stage dependency read` -> `work_context_read_dependency_context`
- `stage profiles` -> `work_context_set_stage_profiles`
- `stage commit-mode` -> `work_context_set_stage_commit_mode`
- `stage profiles refresh` -> `work_context_refresh_stage_profiles`
- `stage reopen` -> `work_context_reopen_stage`
- `stage restore` -> `work_context_restore_stage`
- `stage rename` -> `work_context_rename_stage`
- `stage update` -> `work_context_update_stage`
- `stage update-prompt` -> `work_context_update_stage_prompt`
- `stage update-result` -> `work_context_update_stage_result`
- `stage execution read` -> `work_context_read_stage_execution`
- `stage execution replace` -> `work_context_replace_stage_execution`
- `stage execution update` -> `work_context_update_stage_execution`
- `stage execution complete-current` -> `work_context_complete_current`
- `stage archive` -> `work_context_archive_stage`
- `stage handoff` -> `work_context_handoff_stage`
- `stage abandon` -> `work_context_abandon_stage`
- `stage finish` -> `work_context_finish_stage`
- `link-issue` -> `work_context_link_issue`
- `unlink-issue` -> `work_context_unlink_issue`
- `session rename` -> `work_context_rename_session`
- `knowledge list` -> `work_context_list_knowledge`
- `knowledge add` -> `work_context_add_knowledge`
- `knowledge update` -> `work_context_update_knowledge`
- `knowledge supersede` -> `work_context_supersede_knowledge`
- `research prepare` -> `work_context_prepare_research`
- `research close` -> `work_context_close_research`
- `help` -> `work_context_help`

Arguments: $ARGUMENTS
