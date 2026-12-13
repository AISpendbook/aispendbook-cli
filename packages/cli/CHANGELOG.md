# Changelog

## 0.2.4

- Pricing: GPT-6.3 Astra (`gpt-6.3-astra`) is priced at OpenAI's list rates, the same as GPT-6.2 Astra. Before, its usage showed as unpriced.

## 0.2.3

- Pricing: a context-window marker on the model id (Claude Code's `claude-opus-5-5[1m]`) is ignored when matching the price sheet. Before, such ids matched the older `claude-opus-5` and were priced at its rates.
- Pricing: an unknown minor version followed by a marker or other non-letter (for example `claude-opus-5-9[1m]`) is left unpriced instead of falling back to an older model.

## 0.2.2

- `sync` shows its progress in a terminal: reading the logs, then batches sent with a percent and
  about how many records, on one line that is cleared before the summary. The interactive view
  shows the same line.

## 0.2.1

- Hints name a command you can type: started with `npx`, they say `npx -y @aispendbook/cli login`
  (and so on) instead of `aispendbook login`, which is not installed in that case. `--help` says how.
- Interactive view: press `l` to sign in from inside it (browser sign-in), then `s` to sync.
- Interactive view: "Reading local logs..." shows once while loading.

## 0.2.0

- New local readers, each only where the tool records real per-request token counts: opencode
  (SQLite v1 and v2, and JSON storage), goose (`usage_ledger`) and Cline 4.x sessions. opencode and
  goose need Node.js 22.13 or later for `node:sqlite`.
- `aispendbook import FILE`: Cursor usage CSV, GitHub AI usage report CSV, Anthropic Admin API usage
  report JSON and OpenAI organization completions usage JSON, detected from the file and labelled
  with their source. Re-importing adds nothing.
- Coverage summary under every `report` and `cache-audit`, and in `--json`: per tool, found or not
  found with the paths checked, files read, records counted, duplicates removed, synthetic or non-API
  entries skipped, and unpriced models; installed tools that keep no token counts (Cursor, GitHub
  Copilot, Windsurf, Kiro, Antigravity, Zed, Continue, Roo Code, Cline 3.x) with how to get their
  numbers. `aispendbook doctor` prints only the coverage.
- `aispendbook login`, `logout` and `whoami`: browser sign-in with OAuth 2.1 and PKCE on a
  127.0.0.1 loopback redirect, scopes `workspace.read spend.write`, tokens in `auth.json` (mode 0600).
- `aispendbook sync` uses the sign-in (an ingestion key still works with `--key`), never sends
  anonymously, prints exactly what was sent per day, tool and model, labels values as estimates
  from local logs, and sends the coverage list so the Usage page shows which tools report and when
  they last synced. Every event carries `metadata.tool` and `metadata.basis`.
- MCP: new `sync_local_ai_usage` tool; the usage summary includes the coverage.
- `aispendbook` with no arguments in a terminal opens an interactive view (plain ANSI). Without a
  terminal it prints the help as before.
- Claude Code `<synthetic>` entries are counted in the coverage as skipped.
- Tests: an independent second parser (`test/recount.ts`) must match the Claude Code and Codex
  readers exactly, on fixtures and, with `AISPENDBOOK_REAL_RECOUNT=1`, on the machine's own logs.
- Research and sources per tool and OS: `docs/tool-coverage.md`.

## 0.1.0

- First release: `report`, `sync` with an ingestion key, `report --compare`, `cache-audit`,
  `skill`, `marker` and a local MCP server for Claude Code, Codex CLI and Gemini CLI logs.
