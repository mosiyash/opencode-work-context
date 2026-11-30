# Durable Knowledge

## KC-0001: Checklist item details use a versioned structured record

- Kind: fact
- Status: active
- Created: 2026-11-30T15:56:36.884Z
- Updated: 2026-11-30T16:12:11.154Z
- Sources: ["src/stage-execution.js","src/core.js","src/tool-definitions.js","plugin/stages-tui.js","docs/adr/0007-stage-execution-ledger.md","test/stage-execution.test.js","test/stages-tui.test.js"]

Stage execution items now use compact `text` labels with optional self-contained `details` guidance. Schema 1 string arrays and schema 2 `{ id, text }` records remain readable; schema 3 permits `{ id, text, details? }` under exact-key validation. Compatibility string updates preserve details on retained items, structured edits can set `details` or clear it with `null`, and Current details are explicit in resume context and in a read-only TUI detail view without expanding sidebar or queued labels.
