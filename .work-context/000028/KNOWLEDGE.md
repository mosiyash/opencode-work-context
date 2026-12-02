# Durable Knowledge

## KC-0001: Checklist item details use a versioned structured record

- Kind: fact
- Status: active
- Created: 2026-11-30T15:56:36.884Z
- Updated: 2026-11-30T16:12:11.154Z
- Sources: ["src/stage-execution.js","src/core.js","src/tool-definitions.js","plugin/stages-tui.js","docs/adr/0007-stage-execution-ledger.md","test/stage-execution.test.js","test/stages-tui.test.js"]

Stage execution items now use compact `text` labels with optional self-contained `details` guidance. Schema 1 string arrays and schema 2 `{ id, text }` records remain readable; schema 3 permits `{ id, text, details? }` under exact-key validation. Compatibility string updates preserve details on retained items, structured edits can set `details` or clear it with `null`, and Current details are explicit in resume context and in a read-only TUI detail view without expanding sidebar or queued labels.

## KC-0002: Checklist item details released in 0.13.0

- Kind: fact
- Status: active
- Created: 2026-11-30T17:24:14.201Z
- Updated: 2026-11-30T17:24:14.201Z
- Sources: ["package.json",".github/workflows/release.yml","https://github.com/mosiyash/opencode-work-context/actions/runs/46462792190","https://www.npmjs.com/package/opencode-work-context/v/0.13.0"]

The checklist item details contract was released as opencode-work-context 0.13.0 through the supported GitHub Actions npm Trusted Publishing workflow. Tag v0.13.0 and package.json resolve to commit 2789a1636f151899d00bbfc7b753935dddb1ea58, and npm latest was verified as 0.13.0.

## KC-0003: Checklist commit mode is persistent agent policy

- Kind: decision
- Status: active
- Created: 2026-11-30T17:35:24.800Z
- Updated: 2026-11-30T17:35:24.800Z
- Sources: ["src/core.js","src/storage.js","src/tool-definitions.js","src/stages-snapshot.js","src/stages-renderer.js","plugin/stages-tui.js","commands/wc.md","docs/adr/0011-configurable-checklist-commit-mode.md","test/core.test.js","test/stages-tui.test.js"]

Checklist commit behavior supports `manual` (legacy and global default) and `per_item`, with a workspace setting and optional stage override. The effective mode and source are exposed on resume and in read-only snapshots. `per_item` is persistent agent authorization, not a Git side effect of `complete_current`: immediately before publication the agent re-reads the canonical effective mode, defines an explicit Current-item patch boundary, runs relevant verification, and creates a direct commit when safe. In startup mode only a ready exact candidate explicitly related to the current stage may substitute when direct publication is unsafe but the patch remains separable; true conflicts, failed verification, and incoherent boundaries remain blockers. The TUI shows `commits: <mode>` beside workflow mode, renders Attention on the next line, and shows stage policy only for explicit overrides.

## KC-0004: Checklist commit mode released in 0.14.0

- Kind: fact
- Status: active
- Created: 2026-11-30T17:44:25.568Z
- Updated: 2026-11-30T17:44:25.568Z
- Sources: ["package.json",".github/workflows/release.yml","https://github.com/mosiyash/opencode-work-context/actions/runs/46476232862","https://www.npmjs.com/package/opencode-work-context/v/0.14.0"]

The configurable checklist commit-mode contract was released as opencode-work-context 0.14.0 through the supported GitHub Actions npm Trusted Publishing workflow. Tag v0.14.0 contains release commit a74347d0f596eba7df54b1bb33b312b9b7e59c77. Workflow run 46476232862 completed successfully, and the npm registry was verified with version 0.14.0 carrying the latest dist-tag.

## KC-0005: OpenCode session association invariant released in 0.14.1

- Kind: fact
- Status: active
- Created: 2026-12-01T04:23:26.604Z
- Updated: 2026-12-01T04:23:26.604Z
- Sources: ["src/core.js","src/session-diagnostics.js","src/tool-definitions.js","test/core.test.js","test/integration/plugins.test.js","test/stages-tui.test.js","https://github.com/mosiyash/opencode-work-context/actions/runs/46575030133","https://www.npmjs.com/package/opencode-work-context/v/0.14.1"]

opencode-work-context 0.14.1 prevents an already-associated native OpenCode session from starting a different stage, returns CURRENT_OPENCODE_SESSION_ALREADY_ASSOCIATED atomically, diagnoses legacy duplicate active associations as SESSION_ASSOCIATION_SPLIT_BRAIN, and requires fully explicit identifiers for recovery mutations. Release tag v0.14.1 and main resolve to e8d86ab47a53ea80e1a1f4406938258215c75a87; GitHub Actions Trusted Publishing run 46575030133 succeeded, and npm latest was verified as 0.14.1.
