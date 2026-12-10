# Architecture Decisions

This directory records the package and OpenCode integration decisions.

- [ADR-0002: Read-only stages panel](0002-read-only-stages-tui-panel.md)
- [ADR-0003: Fast read-only Work Context TUI modal](0003-fast-read-only-work-context-tui-modal.md)
- [ADR-0004: Stage session switcher](0004-stage-session-switcher.md)
- [ADR-0005: Background attention notifications](0005-background-attention-notifications.md)
- [ADR-0006: Startup commit candidate workflow](0006-startup-commit-candidate-workflow.md)
- [ADR-0007: Stage-local execution ledger](0007-stage-execution-ledger.md)
- [ADR-0008: Workspace delivery context](0008-workspace-delivery-context.md)
- [ADR-0009: Vendor-neutral capability profiles](0009-vendor-neutral-capability-profiles.md)
- [ADR-0010: Repository-local commit-all integration](0010-repository-local-commit-all.md)
- [ADR-0011: Configurable checklist commit mode](0011-configurable-checklist-commit-mode.md)
- [ADR-0012: Confirmed integration candidate coverage](0012-confirmed-integration-candidate-coverage.md)
- [ADR-0013: Dependency delegation and structured handoffs](0013-dependency-delegation-and-structured-handoffs.md)
- [ADR-0014: Parent-owned research knowledge lifecycle](0014-parent-owned-research-knowledge-lifecycle.md)
- [ADR-0015: Durable per-item completion commits](0015-durable-per-item-completion-commits.md)
- [ADR-0016: Non-blocking tool execution boundary](0016-non-blocking-tool-execution.md)

The filesystem core and storage implementation remain the package source of
truth. Server and TUI integrations import package exports, and projects do not
copy `src/` or `tools/`. Generated Markdown, JSONL, `INDEX.md`, and
`SESSIONS.md` files are projections and must not be edited manually.
