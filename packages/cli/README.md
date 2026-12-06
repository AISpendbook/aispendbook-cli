# @aispendbook/cli

`aispendbook` reads the local logs of your AI coding tools and reports token usage and its
API-equivalent cost. It imports official usage exports for tools that keep no counts locally, says
under every report which tools it found and what it counted, compares your sessions before and after
a change (such as installing the AI Spendbook savings skill), audits prompt caching, syncs the counts
to your AI Spendbook workspace after you sign in, and runs as a local MCP server.

Node.js 18.3 or later. No runtime dependencies. opencode and goose databases need Node.js 22.13 or
later (`node:sqlite`); compressed Codex sessions need 22.15 or later.

```sh
npx -y @aispendbook/cli            # interactive view in a terminal
npx -y @aispendbook/cli report     # the plain table
npx -y @aispendbook/cli doctor     # only the coverage: which tools were found and what was counted
npx -y @aispendbook/cli login      # sign in, then: npx -y @aispendbook/cli sync
```

The command examples below say `aispendbook`. That command exists once you install it with
`npm install -g @aispendbook/cli`; without installing, type `npx -y @aispendbook/cli` in its place.
In the interactive view, press `l` to sign in and `s` to sync.

## What it reads

| Tool | Where | Notes |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/**/*.jsonl` and `~/.config/claude/projects` (or each directory in `CLAUDE_CONFIG_DIR`, comma-separated) | Claude Code writes a response once per content block and copies messages into subagent and resumed transcripts. Records are counted once per message id and request id. `<synthetic>` messages are skipped. |
| OpenAI Codex CLI | `~/.codex/sessions/**/rollout-*.jsonl` and `~/.codex/archived_sessions` (or `CODEX_HOME`) | Uses per-response `token_usage_record` lines when a file has them, otherwise `token_count` events, skipping a repeated cumulative total. Compressed `.jsonl.zst` archives need Node.js 22.15 or later; on older versions they are skipped and the report says how many. |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/` (or `GEMINI_CLI_HOME/.gemini/tmp`) | Reads the JSON Lines chat files and the older single-JSON chat files. `tokens.input` includes cached tokens; tool-use prompt tokens are added to input and thinking tokens to output. |
| opencode | `~/.local/share/opencode` (or `XDG_DATA_HOME/opencode`, `OPENCODE_DB`) on every OS | Per-step counts from `step-finish` parts (v1 database) or `session_message` rows (v2), and the older JSON storage, once per part or message id. |
| goose | `~/.local/share/goose/sessions/sessions.db`, Windows `%APPDATA%\Block\goose\data\sessions` (or `GOOSE_PATH_ROOT`) | One `usage_ledger` row per provider call. Pre-ledger session totals without a model are skipped. |
| Cline 4.x | `~/.cline/data/sessions/<id>/<id>.messages.json` (or `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR`) | Per-call `metrics` on assistant messages, with the model. |

Cursor, GitHub Copilot, Windsurf, Kiro, Antigravity, Zed, Continue, Roo Code and Cline 3.x keep no
reliable per-request token counts locally, so they are not read; tokens are never estimated. When
one is installed, the coverage summary lists it with how to get its numbers. The research, paths per
OS and sources are in [docs/tool-coverage.md](docs/tool-coverage.md).

Bad lines and unknown shapes are skipped and counted, never fatal. Log files are opened read-only and
only these fields are extracted: model, timestamps, token counts, session, message and response ids,
and the working directory (for the project name). Prompts, code, tool calls and responses are never
extracted, printed or uploaded.

The project is the last folder of the working directory. A worktree that a tool keeps inside the
project (`<project>/.claude/worktrees/<name>`) counts as that project.

## report

```sh
aispendbook report [--since 7d|YYYY-MM-DD] [--until YYYY-MM-DD] [--by day|project|model|tool]
                   [--source TOOL[,TOOL]] [--json]
```

Local only: `report` makes no network calls. `--since 7d` (the default) means today and the 6 days
before, in local time. `--until` names the last day included. `--source` may repeat or take a comma
list of `claude-code`, `codex`, `gemini`, `opencode`, `goose`, `cline`, `cursor`, `github-copilot`,
`anthropic-api` and `openai-api`. Columns: requests, uncached input, cache write, cache read, output
and total tokens, and cost. `--json` prints the same data with cost in integer USD micros, and a
`coverage` object.

## Coverage summary and doctor

```sh
aispendbook doctor [--since 30d] [--json]
```

Every `report` and `cache-audit` ends with a coverage summary, and `doctor` prints only that. Per
tool: found or not found, with the paths checked; files read, records counted, duplicates removed,
and synthetic or non-API entries skipped; models without a list price. Then the tools that are
installed but keep no token counts, each with how to get its numbers, and warnings when two sources
count the same usage (an Anthropic usage report next to Claude Code logs, or an OpenAI one next to
Codex).

## import

```sh
aispendbook import FILE [--json]
```

Adds an official usage export. The format is detected from the file: Cursor usage CSV, GitHub AI
usage report CSV, Anthropic Admin API usage report JSON, OpenAI organization completions usage JSON.
Records are labelled with the export they came from and stored in `imports/<tool>.json` in the state
directory; importing the same file again adds nothing. GitHub rows are daily sums and are priced
without the long-context tier, which the report notes.

## login, logout and whoami

```sh
aispendbook login [--api https://www.aispendbook.com]
aispendbook whoami [--json]
aispendbook logout
```

`login` opens your browser to sign in to AI Spendbook (OAuth 2.1 with PKCE; the authorization server
and resource come from the API's `/.well-known` metadata; the CLI registers itself as a client and
receives the code on `http://127.0.0.1:<random port>/callback`, as RFC 8252 describes). It asks for
`workspace.read` and `spend.write`. The tokens are kept in `auth.json` in the state directory with
file mode 0600 and refreshed when they expire. `whoami` shows the workspace, account and role.
`logout` revokes the sign-in and deletes the file. Adding usage needs the admin or owner role.

## sync

```sh
aispendbook login
aispendbook sync [--since 30d|YYYY-MM-DD] [--source ...] [--project-names hashed|plain] [--dry-run] [--json]
                 [--key afk_...] [--api URL]
```

Never anonymous: without a sign-in (or an ingestion key in `--key` or
`AISPENDBOOK_INGESTION_KEY`) nothing is sent. Uploads to `POST {api}/api/v1/ingest/batch` in batches
of up to 500 events, then sends the coverage list (tool, status, record count and last record time per
tool) to `POST {api}/api/v1/cli/coverage`, which the Usage page shows as which tools report and when
they last synced. The command prints exactly what was sent, per day, tool and model: requests, tokens
and the API-equivalent cost. These are estimates from local logs at list prices, not billed amounts. A 429 response is retried after its `Retry-After`; server errors are retried with
backoff, up to 5 times. The command prints how many events were written, how many were already there
and how many were rejected. `--dry-run` prints the same table and a sample of the events without
sending, and needs no sign-in.

Without `--since`, a sync starts one day before the last successful one (kept in
`~/.aispendbook/sync-state.json`, or `AISPENDBOOK_HOME`), and the first sync looks back 30 days.
Event ids are derived from each request's own id, so re-sending the same requests is deduplicated by
the server: the state file only saves work.

### What is uploaded

One event per model request, and nothing else:

```json
{
  "event_id": "cc_<40 hex: sha256 of tool and message id>",
  "occurred_at": "2026-11-20T12:00:00.000Z",
  "provider": "anthropic",
  "model": "claude-opus-5-5",
  "input_tokens": 10,
  "output_tokens": 20,
  "cache_read_tokens": 30,
  "cache_write_tokens": 40,
  "cache_write_1h_tokens": 15,
  "feature": "claude-code",
  "project_id": "p_<24 hex: sha256 of the project name>",
  "session_id": "s_<24 hex: sha256 of the session id>",
  "sdk": { "name": "aispendbook-cli", "version": "0.2.0" },
  "metadata": { "source": "aispendbook-cli", "basis": "local-log", "tool": "claude-code" }
}
```

`input_tokens` is uncached input. `cache_write_1h_tokens` is the part of `cache_write_tokens` written
with a 1-hour lifetime. `feature` and `metadata.tool` name the tool. `metadata.basis` is `local-log`,
or `import:<format>` for imported exports (`import:<format>:summed` for daily sums). Event ids start
with `cc_`, `cx_`, `gm_`, `oc_`, `gs_`, `cl_`, `cu_`, `gh_`, `an_` or `oa_`. Records are sent one per
request, not as daily totals, so a later sync of the same day adds only the new requests.

Not uploaded: prompts, responses, code, file paths, tool calls, the working directory, request ids
and readable message or session ids. Project names are hashed unless you pass
`--project-names plain`. The hash is a pseudonym, not encryption: anyone who guesses a project name
can compute its hash.

## report --compare

```sh
aispendbook report --compare                       # split at the savings skill install
aispendbook report --compare --marker v2-prompts   # or at a marker you set
aispendbook report --compare --split 2026-11-01 [--window 30]
aispendbook report --compare --before 2026-10-01..2026-10-31 --after 2026-11-01..2026-11-30
              [--min-sessions 20] [--source ...] [--json] [--sync [--key afk_...] [--api URL] [--label TEXT]]
```

Local only unless `--sync`. The split point is the skill install time recorded by `skill install`,
a marker, or `--split` (a day or an ISO time), with `--window` days on each side (default 30; the
after side ends now, or when the skill was uninstalled). `--before` and `--after` compare two date
ranges instead.

How it is measured:

- A session is one tool session id. It belongs to the period its first request falls in, and all
  of its requests count there. Requests without a session id count in the totals only.
- Per side: sessions, requests, uncached input, output, cache read and cache write tokens, and
  API-equivalent cost at the dated list prices in `prices.json` (each price page and the date it
  was read are printed).
- Cost per session, per request and per 1,000 output tokens, each with the median and the 25th to
  75th percentiles (linear interpolation), next to requests per session and minutes per session.
  Sessions with a model that has no list price are left out of the per-session cost figures.
- Below `--min-sessions` sessions on either side (default 20) the verdict is "not enough data" and
  no difference is shown.
- Otherwise the result is an **observed difference**, never a saving: the tasks in the two periods
  differ. Caveats say when median session length differs by more than 25%, when the after median
  lies inside the before period's 25th to 75th percentiles, and when list prices changed.

`--sync` sends the summary, numbers only (no projects, models, prompts or ids), to
`POST {api}/api/v1/savings-comparisons/ingest` with your sign-in or an ingestion key. It shows on the
Usage page.

## cache-audit

```sh
aispendbook cache-audit [--since 30d|YYYY-MM-DD] [--until YYYY-MM-DD] [--json]
```

Claude Code only, local only. Each transcript line is hashed (SHA-256) together with the hash of
the line before it, in memory, so a request's prefix hash names every message sent before it. For
each request, the nearest earlier request on the same chain sent a prompt that this request repeats
verbatim. Of those repeated tokens, the log shows how many were read from cache, billed at the full
input price or written to the cache again; they are split by the time since the earlier request
(within 5 minutes, within an hour, longer). Model changes and prompts under the model's minimum
cacheable length are not counted.

The estimated saving prices those tokens at the model's dated list prices as cache reads, less the
cache write premium once per token: within 5 minutes after a 5-minute write, within an hour after a
1-hour write (not when the earlier request already wrote a 1-hour cache). Longer gaps save nothing.
It assumes the system prompt and tools did not change between the two requests; the log does not
record them. Cache rules: https://platform.claude.com/docs/en/build-with-claude/prompt-caching (read
2026-12-01). Codex CLI and Gemini CLI are not audited.

## skill and marker

```sh
aispendbook skill install [--dir PATH]    # copies the savings skill to ~/.claude/skills/aispendbook-savings
aispendbook skill uninstall | status
aispendbook marker add NAME [--at YYYY-MM-DD|ISO time] | marker list | marker remove NAME
```

`skill install` records the first install time in `~/.aispendbook/savings.json` (or
`AISPENDBOOK_HOME`); a reinstall keeps it. `skill uninstall` removes only a folder named
`aispendbook-savings` and records the removal time. Markers are named points in time to compare
around, like git tags. Nothing is uploaded.

## mcp

```sh
claude mcp add aispendbook -- npx -y @aispendbook/cli mcp
```

Runs a local MCP server over stdio (newline-delimited JSON-RPC 2.0, protocol version 2025-11-25)
for Claude Code, Codex, Cursor and other MCP clients on this computer. Tools:

- `my_local_ai_usage` (read-only): arguments `since`, `until`, `by` and `source`, as for `report`.
  Returns a text summary with the coverage and the table as `structuredContent`.
- `sync_local_ai_usage`: arguments `since`, `source` and `dry_run`. Sends the counts to the signed-in
  workspace, as `sync` does, and returns what was sent. Needs `aispendbook login` first.

Nothing but protocol messages is written to stdout. Remote MCP connectors in Claude.ai or ChatGPT run
in the cloud and cannot read the logs on your computer; for those, run `aispendbook sync` and use the
AI Spendbook workspace connector, which reads what was synced.

## Interactive view

Run `aispendbook` with no arguments in a terminal for a full-screen view of the coverage, usage by
tool, model or day (keys `t`, `m`, `d`), sync status and sign-in state. `r` reloads, `s` shows what a
sync would send and asks before sending, `q` quits. Plain ANSI, no dependencies. When the output is
not a terminal, or with `--help`, it prints the help text as before.

## Price basis

Cost is an **API-equivalent estimate at public list prices**, not a bill. It answers "what would
these tokens cost on the pay-as-you-go API?". Subscriptions with a flat fee, such as Claude Pro or
Max or ChatGPT plans that include Codex, are not billed per token, so the number is not what you paid.

Prices ship with the package (`prices.json`, exported from the AI Spendbook pricing catalog with
`scripts/export_cli_prices.py`, each row citing its source page and observation date). They are in
integer micros per million tokens, used by effective date, with cache reads, 5-minute and 1-hour
cache writes and the long-context tier applied per request. A model without a list price is listed
as unpriced and left out of the cost, never guessed. Modes without their own list price (for
example a fast mode) are priced at the standard rate and counted in the report's note.

## Configuration

| Setting | Flag | Environment | Default |
| --- | --- | --- | --- |
| Ingestion key (instead of `login`) | `--key` | `AISPENDBOOK_INGESTION_KEY` | none |
| API base URL | `--api` | `AISPENDBOOK_API` | `https://www.aispendbook.com` |
| State directory (sign-in, sync state, imports, skill install time, markers) | | `AISPENDBOOK_HOME` | `~/.aispendbook` |
| Skills directory | `--dir` | | `~/.claude/skills` |
| Sessions per side for a comparison | `--min-sessions` | | 20 |
| Days on each side of a split | `--window` | | 30 |
| Claude Code config directories | | `CLAUDE_CONFIG_DIR` | `~/.claude`, `~/.config/claude` |
| Codex home | | `CODEX_HOME` | `~/.codex` |
| Gemini CLI home | | `GEMINI_CLI_HOME` | your home directory |
| opencode data | | `XDG_DATA_HOME`, `OPENCODE_DB` | `~/.local/share/opencode` |
| goose data | | `GOOSE_PATH_ROOT` | `~/.local/share/goose` (Windows `%APPDATA%\Block\goose\data`) |
| Cline sessions | | `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR` | `~/.cline/data/sessions` |

All defaults live in `src/config.ts`.

## Development

```sh
npm run build      # tsc to dist/, copies prices.json and ../savings-skill/skill
npm run typecheck
npm test           # vitest, against synthetic logs in test/fixtures
AISPENDBOOK_REAL_RECOUNT=1 npx vitest run test/recount.test.ts --disableConsoleIntercept
                   # read-only recount of this machine's Claude Code and Codex logs by a second,
                   # independent parser (test/recount.ts); prints totals only
# refresh prices (from services/api):
uv run python ../../scripts/export_cli_prices.py
```
