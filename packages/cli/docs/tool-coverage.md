# Tool coverage

Which AI coding tools `aispendbook` can count, where each one keeps its data on each OS, and why some
are not read. Researched 2026-12-05 against the tools' source code or documentation (cited per row)
and checked on a macOS machine where the tool was installed.

The rule: a tool is read from local files only if it records the real token counts the provider
returned, per request, with a model name. Tokens are never estimated from text. Tools that keep no
such counts are listed under every report as "installed, no token counts", with the official export
to import instead.

## Summary

| Tool | Status | Why |
| --- | --- | --- |
| Claude Code | Local logs | Per-message `usage` from the API, with model and request id. |
| OpenAI Codex CLI and IDE extension | Local logs | Per-response `token_usage_record` lines, or `token_count` events with the last request's usage. |
| Gemini CLI | Local logs | Per-message `tokens` from the API response. |
| opencode | Local logs | Per-step token counts in its SQLite database or JSON storage. |
| goose | Local logs | `usage_ledger` table: one row per provider call. |
| Cline 4.x (CLI and SDK sessions) | Local logs | Per-call `metrics` delta on each assistant message. |
| Cursor (and Grok Build in Cursor) | Import (Cursor usage CSV) | Local token fields are sparse and called unreliable by Cursor staff. |
| GitHub Copilot | Import (GitHub AI usage report CSV) | VS Code chat sessions keep token counts for some requests only. |
| Anthropic API | Import (Admin API usage report JSON) | Server-side counts for the whole organization. |
| OpenAI API | Import (`/v1/organization/usage/completions` JSON) | Server-side counts for the whole organization. |
| Windsurf / Devin Desktop | Not possible locally | No local token store found; the consumption API returns tokens only for dollar-billed Enterprise teams. |
| Kiro | Not possible | Local counts are its own tokenizer estimates with model "agent"; billing is in credits. |
| Antigravity | Not possible | Conversations are opaque binary (`.pb`, about 8 bits of entropy per byte). |
| Zed AI | Not possible | Keeps one cumulative total per thread and overwrites per-request usage. |
| Continue | Not possible | `tokens_generated` counts come from its own tokenizer, not the provider. |
| Roo Code | Not possible | No model per request; the meaning of `tokensIn` changed on 2025-10-31. |
| Cline 3.x (VS Code extension) | Not possible | No model per request; whether input includes cache depends on the provider. |

## Read from local logs

### Claude Code

- Where: `~/.claude/projects/**/*.jsonl` and `~/.config/claude/projects` on every OS (Windows:
  `%USERPROFILE%\.claude`). `CLAUDE_CONFIG_DIR` (comma-separated) replaces both.
- What: `assistant` lines with `message.usage` (`input_tokens` is uncached input,
  `cache_read_input_tokens`, `cache_creation_input_tokens` with the 5-minute and 1-hour split).
- Dedupe: once per message id and request id, keeping the line with the most output (a response is
  written once per content block and copied into subagent and resumed transcripts). `<synthetic>`
  messages are counted as skipped, not as requests.

### OpenAI Codex CLI and IDE extension

- Where: `$CODEX_HOME/sessions/**/rollout-*.jsonl` and `archived_sessions`, also `.jsonl.zst`
  (default `~/.codex`, Windows `%USERPROFILE%\.codex`). The IDE extension writes the same files.
- What: `token_usage_record` lines (one per response id) when a file has them, else `event_msg`
  `token_count` events whose cumulative total changed. `input_tokens` includes cached and cache-write
  tokens; they are separated before pricing.
- Compressed files need Node.js 22.15 or later (`zlib.zstdDecompressSync`); on older versions they
  are skipped and counted in the coverage summary.

### Gemini CLI

- Where: `~/.gemini/tmp/<project>/chats/` (or `$GEMINI_CLI_HOME/.gemini/tmp`).
- What: per-message `tokens` (`input` includes cached tokens; tool-use prompt tokens are added to
  input and thinking tokens to output).

### opencode

Source: github.com/anomalyco/opencode at tag v1.19.6 (commit 4ce9196f), read 2026-12-05.

- Where: `$XDG_DATA_HOME/opencode`, default `~/.local/share/opencode` on macOS, Linux and Windows
  (opencode uses XDG paths everywhere). Database `opencode.db` or `opencode-<channel>.db`, or
  `$OPENCODE_DB`. Older versions: JSON files in `storage/message/<session>/<message>.json` and
  `storage/part/<message>/<part>.json`.
- v1 schema (`message`, `part` tables): a message's `tokens` are overwritten on every step
  (`processor.ts`, `ctx.assistantMessage.tokens = usage.tokens`), so per-request counts come from the
  `step-finish` parts. A message without step parts counts once from its own tokens.
- v2 schema (`session_message`): one assistant row per step; compaction rows carry usage too.
- `input` is uncached, `output` excludes reasoning (added to output), cache read and write are separate.
- Dedupe: by part or message id across the database and JSON storage (the migration keeps ids).
- Needs `node:sqlite` (Node.js 22.13 or later) for the database; otherwise the summary says so.

### goose

Source: github.com/aaif-goose/goose (commit fa09753f), read 2026-12-05.

- Where: `~/.local/share/goose/sessions/sessions.db` on macOS and Linux,
  `%APPDATA%\Block\goose\data\sessions\sessions.db` on Windows, or `$GOOSE_PATH_ROOT/data/sessions`.
- What: `usage_ledger` rows (`input_tokens` includes cache, `cache_read_tokens`,
  `cache_write_tokens`, `output_tokens`, `model`, `created_timestamp` in seconds), joined to
  `sessions` for the working directory.
- Skipped: `cost_source = 'carried_forward'` rows (session totals from before the ledger existed,
  with no model) and rows with no model.

### Cline 4.x

Source: github.com/cline/cline (commit fa6a3452), read 2026-12-05.

- Where: `~/.cline/data/sessions/<id>/<id>.messages.json`, or `$CLINE_SESSION_DATA_DIR`,
  `$CLINE_DATA_DIR/sessions`, `$CLINE_DIR/data/sessions`.
- What: assistant messages with `modelInfo.id` and `metrics` (`inputTokens` includes cache,
  `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`), a per-call delta.
- Dedupe: session id and message id.

## Imported from official exports

`aispendbook import FILE` detects the format from the header or JSON shape, labels every record with
the export it came from, and stores it in `$AISPENDBOOK_HOME/imports/<tool>.json`. Importing the same
file again adds nothing.

| Export | Detected by | Notes |
| --- | --- | --- |
| Cursor usage CSV (cursor.com dashboard, Usage, Export) | Header columns `Date`, `Model`, `Input (w/ Cache Write)`, `Input (w/o Cache Write)`, `Cache Read`, `Output Tokens` | Header as parsed by CodeBurn `src/cursor-import.ts` (commit f83a540, 2026-12-04). The token columns are disjoint. |
| GitHub AI usage report CSV | Header columns `date`, `model`, `input`, `output`, `cache_read`, `cache_write` | docs.github.com/en/billing/reference/billing-reports, read 2026-12-05. Rows are daily sums, so they are priced without the long-context tier and say so. GitHub does not state whether `input` includes cache. |
| Anthropic Admin API usage report | JSON from `/v1/organizations/usage_report/messages` (results with `uncached_input_tokens`) | Shape from platform.claude.com, read 2026-12-05. Overlaps Claude Code logs if both are counted; the summary warns. |
| OpenAI organization usage | JSON results with `object: organization.usage.completions.result` | `input_tokens` includes `input_cached_tokens` and `input_cache_write_tokens`; `start_time` is Unix seconds. Overlaps Codex logs; the summary warns. |

The Anthropic and OpenAI console CSV downloads are not supported: their headers were not verified.

## Not possible (and what to use instead)

- **Cursor** (`~/Library/Application Support/Cursor`, `%APPDATA%\Cursor`, `~/.config/Cursor`):
  `state.vscdb` table `cursorDiskKV` has `bubbleId` rows with a `tokenCount` field. On the test
  machine 174 of 55,011 rows had a nonzero count, none after 2026-02, mostly without a model. Cursor
  staff called these fields unreliable on the Cursor forum on 2026-03-27. Use the usage CSV.
- **GitHub Copilot** (VS Code `workspaceStorage/*/chatSessions`): token counts exist for some
  requests only (none on cancelled and some agent-mode requests, as CodeBurn's reader documents); the
  14 session files on the test machine had none, only limits such as `maxInputTokens`. Use the GitHub AI usage report CSV. Copilot CLI
  (`~/.copilot/session-state`) was not present and its format is not verified.
- **Windsurf / Devin Desktop** (`~/.codeium/windsurf`): no local token store. The consumption API
  (docs.devin.ai, get-consumption) returns tokens only for dollar-billed Enterprise teams; credits
  otherwise.
- **Kiro** (`~/.kiro`, `~/Library/Application Support/Kiro`): a Continue fork. `tokens_generated`
  lines carry model "agent", no timestamp, and counts from its own tokenizer; `.kiro/sessions` holds
  usage percentages. Billing is in credits; the enterprise usage CSV (kiro.dev, updated 2026-11-16)
  has credits and messages, no tokens.
- **Antigravity** (`~/.gemini/antigravity`, `~/.gemini/antigravity-ide`): conversations are `.pb`
  files with about 8.0 bits of entropy per byte and no zlib header, so they cannot be read.
- **Zed** (`~/Library/Application Support/Zed/threads/threads.db`, `~/.local/share/zed/threads`):
  zstd JSON threads with `cumulative_token_usage` per thread and `request_token_usage` overwritten
  per turn, with one thread-level model. Per-request counts are not kept.
- **Continue** (`~/.continue/dev_data`, or `$CONTINUE_GLOBAL_DIR`): `tokens_generated` counts are
  computed by Continue's tokenizer, not returned by the provider.
- **Roo Code** (VS Code `globalStorage/rooveterinaryinc.roo-cline/tasks`): `api_req_started` has no
  model, and `tokensIn` was changed to include cache in commit 416fa572 (2025-10-31), so older and
  newer tasks mean different things.
- **Cline 3.x** (VS Code `globalStorage/saoudrizwan.claude-dev/tasks`): `api_req_started` has no
  model, and whether input includes cache depends on the provider.

For tools billed by subscription or credits, the provider's own dashboard is the source of what you
paid. `aispendbook` reports API-equivalent cost at list prices, which is not a bill.
