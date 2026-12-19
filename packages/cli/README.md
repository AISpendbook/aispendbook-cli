# @aispendbook/cli

`aispendbook` reads the local logs of your AI coding tools and reports token usage and its
API-equivalent cost. It imports official usage exports for tools that keep no counts locally, says
under every report which tools it found and what it counted, compares your sessions before and after
a change (such as installing the AI Spendbook savings skill), audits prompt caching, syncs the counts
to your AI Spendbook workspace after you sign in, and runs as a local MCP server. For models you run
yourself (Ollama, llama.cpp, vLLM, SGLang, LM Studio), `aispendbook local` shows what runs, measures
how busy the machine is and what it served, and syncs per-minute counts to a workspace deployment.

Node.js 18.3 or later. No runtime dependencies. opencode and goose databases need Node.js 22.13 or
later (`node:sqlite`); compressed Codex sessions need 22.15 or later.

```sh
npx -y @aispendbook/cli            # interactive view in a terminal
npx -y @aispendbook/cli report     # the plain table
npx -y @aispendbook/cli doctor     # only the coverage: which tools were found and what was counted
npx -y @aispendbook/cli login      # sign in, then: npx -y @aispendbook/cli sync
npx -y @aispendbook/cli local      # local model servers on this machine (Ollama, llama.cpp, vLLM, ...)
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
`workspace.read` and `spend.write`. The tokens are kept in the OS keychain where there is one (the
macOS login keychain through `security`, or `secret-tool` on Linux when it is installed), else in
`auth.json` in the state directory with file mode 0600, and `login` says which. A token file from an
older version moves into the keychain on first use. Tokens are refreshed when they expire. `whoami`
shows the workspace, account and role, the credential's real scopes, and for an ingestion key the
deployments or connections it is limited to and its expiry, plus how many days back the workspace
accepts a capacity sample. `logout` revokes the sign-in and removes the tokens. Adding
usage needs the admin or owner role.

## key

```sh
aispendbook key save < key.txt      # or: AISPENDBOOK_INGESTION_KEY=afk_... aispendbook key save
aispendbook key status
aispendbook key clear
```

Saves an ingestion key in the OS keychain (else a 0600 file in the state directory, and it says so).
The keychain keeps it encrypted at rest; a program running as you can still read it (on macOS,
`security find-generic-password -w` asks no question for an item this CLI created), as it could read
the 0600 file.
The key is read from stdin or `AISPENDBOOK_INGESTION_KEY`, never from the command line. `sync`,
`local sync`, `local proxy --sync-every` and `local forward` use it when no `--key` or
`AISPENDBOOK_INGESTION_KEY` is given. `--key afk_...` still works everywhere but prints a warning:
it shows in `ps` and in your shell history.

For a machine that only measures a local model server, make **one key per machine** in Settings, API
keys, with access "Capacity agent" for that machine's deployment: it can only send capacity samples and
heartbeats for that deployment, never spend, and can have an expiry date. A forwarder gets a
"Forwarder" key for its one connection (the `push` scope). A leaked key then writes nothing else.

On macOS the secret is given to `security -i` on stdin, as hex (`add-generic-password -U -X`), so it is
never on a command line; on Linux `secret-tool store` reads it from stdin.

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

## Local and self-hosted models

`aispendbook local` measures the model servers on your own machine: Ollama, llama.cpp
`llama-server`, MLX `mlx_lm.server`, vLLM, SGLang and (best effort) LM Studio. Everything is measured
on the machine and stays there unless you sync it. No account is needed to measure or report.

```sh
aispendbook local                       # what runs here: runtime, loaded models, parallel slots, RAM, engine metrics
aispendbook local proxy                 # measure Ollama: point your app at http://127.0.0.1:11435
aispendbook local report                # busy share, tokens, failures and the busiest hour, last 24 hours
aispendbook local check                 # is a model server open to your network?
aispendbook local sync --deployment ID --dry-run   # the exact JSON a sync would send
aispendbook local sync --deployment ID --to-file capacity.json   # no outbound connection: write a file
aispendbook local forward --engine vllm --connection ID     # send vLLM's metrics to its connection
aispendbook local proxy install-service --deployment ID --sync-every 5m   # run the proxy under launchd/systemd
```

### local (status)

Looks on 127.0.0.1 at each project's documented default port, and at every `--url`:

| Runtime | Port probed | What is read |
| --- | --- | --- |
| Ollama | 11434 | `/api/version`, `/api/ps` (loaded models, size, size on GPU, unload time), `/api/tags` (local models, parameter size, quantization). Ollama has no metrics endpoint; token counts come from the proxy. |
| llama.cpp `llama-server` | 9931 (its `--port` default) and 8080 (the port its Docker examples set) | `/metrics` when started with `--metrics` (`llamacpp:` prompt and generated tokens and seconds, requests processing and deferred), `/v1/models` (model size), `/props` (parallel slots). |
| MLX `mlx_lm.server` | 8080 (its default) | `/v1/models`, which lists every locally available model (not only the loaded one), so no model is shown as loaded. Recognised by that list's shape (`object` "model", `created`, no `owned_by`) and labelled "not confirmed". |
| vLLM | 8000 | `/metrics` (`vllm:` requests running and waiting, KV cache usage, prompt and generated tokens), `/v1/models`. |
| SGLang | 30000 | `/metrics` when started with `--enable-metrics` (`sglang:` running and queued requests, token usage, tokens), `/v1/models`. |
| LM Studio | 1234 (the port its API examples use) | `/v1/models` and `/api/v0/models` (loaded or not). Model sizes are not exposed. |

Ports no project documents are not guessed: pass `--url http://127.0.0.1:PORT`. A server that answers
none of the endpoints above is named after the runtime whose default port it uses, and the output says
so; on 8080, which two runtimes use, it names both. A model is shown as loaded only when the server
says so (Ollama `/api/ps`, LM Studio's state, the one model llama-server, vLLM and SGLang serve).

Parallel slots are read where the runtime serves them (llama-server `/props` `total_slots`). Ollama
(`OLLAMA_NUM_PARALLEL`; unset, MLX on Metal picks from memory and other backends use 1, per
https://docs.ollama.com/faq), vLLM (`--max-num-seqs`), SGLang (`--max-running-requests`), LM Studio and
`mlx_lm.server` do not report it over HTTP, and the output says so and where it is set. Enter it on the
deployment: the planner uses it to tell a full machine from a busy one.

Engine counters are totals since the server started; `--interval 30` reads them twice, 30 seconds
apart, and shows what was served per second (a measurement of the load, not of what the machine can
serve). Total RAM is read from the operating system. On a Mac, `sysctl -n iogpu.wired_limit_mb` is
read (no root needed, read only; 0 means not set, so macOS uses its own default) and shown; the CLI
never changes it. Only GET requests are sent, to this machine only.

### local proxy

```sh
aispendbook local proxy --target http://127.0.0.1:11434 --listen 127.0.0.1:11435 \
  [--class internal] [--tenant team-a] [--priority 1] [--trust-tag-headers] [--deployment ID] [--sync-every 5m]
  [--allow-lan [--allow-host NAME ...]]
aispendbook local proxy install-service [the same flags]
aispendbook local proxy uninstall-service
```

A pass-through proxy in front of Ollama or any OpenAI-compatible server. Point your app at the
`--listen` address instead of the server.

- **Pass-through.** Requests and responses pass unchanged, streamed chunk by chunk (server-sent
  events and newline-delimited JSON are forwarded as they arrive, never buffered).
- **What it records**, per UTC minute: busy time (wall time with at least one request in flight, so
  parallel requests are not double-counted), requests, failures (no response, cut off, or HTTP 5xx),
  client errors (4xx), tokens in, cached and out as the server reported them, the most requests in
  flight at once, model load time (Ollama `load_duration`, the cost of cold starts), time to the first
  byte of streamed responses, Ollama's time per output token and its prompt processing time
  (`prompt_eval_duration`). Token counts come from Ollama's `prompt_eval_count`,
  `prompt_eval_cached_count` and `eval_count`, and from OpenAI-compatible `usage` objects. Streamed
  OpenAI-compatible requests only carry usage when the client sets `stream_options: {"include_usage": true}`;
  without it the request is counted with "no token counts", and a synced minute says how many of its
  requests had none (`requests_without_counts`); its token counts are those of the other requests, so
  one such request among twenty leaves 95% of the minute counted. Only a minute and class in which no
  request had counts says `"not_reported": ["input_tokens", "output_tokens"]`, so the workspace reads
  its tokens as unknown, never as zero. An hour or day is unknown for demand only when less than 90% of
  its traffic reported tokens (a workspace setting); above that, the workspace scales its tokens up by
  the share that reported and labels them modelled.
- **Tags.** `--class`, `--tenant` and `--priority` apply to every request on the proxy's port, so a
  client cannot claim another team's tenant: for chargeback per team, run one proxy port per team.
  `--trust-tag-headers` reads the `X-Spendbook-Class`, `X-Spendbook-Tenant` and `X-Spendbook-Priority`
  headers per request instead (use it only behind a gateway you trust: any client can set a header).
  Every `X-Spendbook-*` header is removed before the request is forwarded, trusted or not. The class
  name `unclassed` is refused: the server uses it for untagged traffic.
- **Never stored or sent:** prompt and response text. The proxy reads only numbers out of JSON,
  newline-delimited JSON and event-stream responses with a status below 400, in memory, after each
  chunk has been forwarded; other responses pass through unread. A model name is kept only if it looks
  like one (letters, digits and `. : / @ + - _`), and a model given as a file path is cut to its file
  name. A count no response could carry is treated as unknown.
- **Loopback only.** It listens on 127.0.0.1 and refuses a request whose `Host` is not a loopback
  name, so a web page cannot reach your model through it (DNS rebinding).
- **On the LAN.** Another listen address needs `--allow-lan`, and then every request must carry the
  proxy's LAN token: `Proxy-Authorization: Bearer <token>`, or `Authorization: Bearer <token>` when the
  server needs no key of its own (that header is then removed before forwarding). It is compared in
  constant time; a request without it gets 401. The token comes from `AISPENDBOOK_LAN_TOKEN`, or the OS
  keychain, or is generated (24 random bytes), saved there and printed once. `--lan-token` works but
  warns (it shows in `ps`). The `Host` header must name loopback, one of this machine's IPv4 addresses,
  the listen address, or a name given with `--allow-host` (a Tailscale or `.local` name); anything else
  gets 403.
- **Metering never breaks a response.** A parsing or recording error never touches a response. If the
  server is down, the client gets a 502 with a JSON error and the proxy keeps serving. **The proxy itself
  is not fail-open:** if its process stops, clients get "connection refused" until it is back. Run it as
  a service (below) and give your client the server itself as a fallback, for example with LiteLLM's
  ordered fallbacks (https://docs.litellm.ai/docs/proxy/reliability):

  ```yaml
  model_list:
    - model_name: local-gemma
      litellm_params: {model: openai/gemma3:12b, api_base: "http://127.0.0.1:11435/v1"}   # measured
    - model_name: local-gemma-direct
      litellm_params: {model: openai/gemma3:12b, api_base: "http://127.0.0.1:11434/v1"}   # the server
  router_settings:
    fallbacks: [{"local-gemma": ["local-gemma-direct"]}]
  ```

  Requests that fall back are served but not measured.
- **As a service.** `local proxy install-service [flags]` writes a launchd agent
  (`~/Library/LaunchAgents/com.aispendbook.local-proxy.plist`, `RunAtLoad` and `KeepAlive`, loaded with
  `launchctl bootstrap gui/<uid>`) on macOS, or a systemd user unit
  (`~/.config/systemd/user/aispendbook-local-proxy.service`, `Restart=always`, enabled with
  `systemctl --user enable --now`) on Linux, running `local proxy` with the same flags at login and
  restarting it when it stops. A user unit stops at logout unless lingering is on
  (`loginctl enable-linger`). No secret is written into the service file: `--key` and `--lan-token` are
  refused, `--sync-every` needs a key saved with `aispendbook key save` (or a sign-in), and with
  `--allow-lan` the install keeps the LAN token in the keychain and prints it once.
  `local proxy uninstall-service` stops and removes it. The log goes to `~/.aispendbook/local/proxy.log`.
- **Uptime.** Every 30 seconds the proxy writes a heartbeat with whether the server answered a
  read-only check (`/api/ps` for Ollama, else `/v1/models`) and which models were loaded. Minutes
  without a heartbeat are minutes the proxy was not running; the report treats them as unknown.

Measurements are kept in `~/.aispendbook/local/` (`minutes.jsonl`, `heartbeats.jsonl`, and
`install-id`, a random id the machine id is derived from), in a directory readable by you only with
files written 0600, for 30 days. With two proxies in front of the same server, each measures its own
traffic; their busy time is added and capped at 60 seconds a minute.

### local report

```sh
aispendbook local report [--since 24h|7d|2026-12-01] [--by hour|minute] [--target URL] [--slots N] [--json]
```

Per server: how long the proxy ran, whether the server answered, requests, failures, tokens in and
out, busy time and busy share (of the minutes the proxy was running), most requests at once, model
load time, prompt processing time and its tokens per second (Ollama), the busiest hour, a table per hour or minute, and a breakdown by class and tenant, where
each one's busy seconds are its share of the machine's busy time (each busy second is split among the
requests in flight), so they add up to the total. It is what was served, not what the machine can
serve. Reads local files only.

`--slots N` is the runtime's parallel slots (`OLLAMA_NUM_PARALLEL`, llama-server `--parallel`). With it,
every period in `--json`, including each entry of `busiest_hours`, carries `slots` (N) and
`minutes_at_slots`: the period's minutes in which the most requests in flight through the proxy reached
N. Without it both are `null`. The web capacity calculator reads them: an hour is full only when the
slots were reached in a sustained share of its minutes, never in one instant.

### local sync

```sh
aispendbook local sync --deployment ID [--target URL] [--since 24h] [--dry-run] [--api URL] [--to-file PATH]
```

Sends per-minute capacity samples to `POST {api}/api/v1/ingest/capacity` (`{"samples": [...]}`, at
most 2,000 per request) and the last heartbeat to `POST {api}/api/v1/ingest/capacity/heartbeat`, for
the deployment whose id you copy from the Infrastructure page. It uses a saved key (`aispendbook key
save`), `AISPENDBOOK_INGESTION_KEY`, `--key`, or the browser sign-in; nothing is sent anonymously.

Every sample and heartbeat carries `machine`: `m_` and the first 24 hex characters of SHA-256 of a
random install id (kept in `~/.aispendbook/local/install-id`) and the deployment id. It is stable for
this install and deployment, differs per deployment, and names no host, user or address. The server
keeps one sample per deployment, minute, class and machine, so the machines of one deployment add up
(busy share is their mean, concurrency their sum) instead of overwriting each other, and a resend
replaces, so syncing again never counts twice; each sync starts 10 minutes before the last minute it
sent. A proxy and an engine forwarder on the same machine see the same requests: run `local forward`
with the same `--deployment` and it names this machine by the same id, so in minutes the proxy measured
the workspace leaves out the engine's token counts, busy time and concurrency (the plan says how many
machine-minutes) and keeps its queue, KV cache use, preemptions and time per output token. Engines on
other machines always count; a forwarder that names no machine is left out of any minute the proxy
measured. A machine that stops sending while the deployment's other machines go on counts as down
(and as a degraded incident) from its last sample until the latest data less 15 minutes, for at most 24
hours (workspace settings). An id with fewer than 5 minutes of samples is not counted as a machine, and
an id that stops when another starts within 15 minutes is a reinstall, not a dead machine.

The server accepts samples and heartbeats dated at most 3 days back by default
(`capacity_backdate_days`, a workspace setting that `whoami` shows), so a leaked key cannot rewrite
weeks of measured uptime: sync at least that often, or use `--to-file`. Sync asks `whoami` for the
workspace's window and sends minutes up to that age (3 days when it does not say). When the workspace
refuses a batch as too old, the sync resends only the minutes from the oldest one it accepts plus 10
minutes for the clock, says what was left out, and reports how many samples it sent and how many were
written. Minutes the proxy ran with no requests are sent as
idle minutes, so an idle machine is told apart from a silent one. The minute in progress waits for
the next sync. `--dry-run` prints the exact JSON and sends nothing. `local proxy --sync-every 5m
--deployment ID` sends while the proxy runs.

`aispendbook local fields` lists every field a sync can send, with what it means; that list is the
contract, and a test sends a request with distinctive prompt and response text through the proxy and
checks that none of it appears in the payload and that the payload has exactly those fields. Sample
fields: `deployment_id`, `minute`, `source`, `state`, `busy_seconds`, `requests`, `failed_requests`,
`input_tokens`, `output_tokens`, `cached_input_tokens`, `max_concurrency`, `queue_depth_max`,
`kv_cache_usage_max`, `ttft_p50_ms`, `ttft_p90_ms`, `tpot_p90_ms`, `model_load_seconds`, `model`,
`service_class`, `tenant`, `priority`, `not_reported`, `machine`, `tenants`, `requests_without_counts`.
Heartbeat fields:
`deployment_id`, `at`, `agent_version`, `runtime`, `models_loaded`, `machine`. `tenants` lists, per
tenant tag seen in the minute and class (the tag values only, never request content), `tenant`,
`service_class`, `requests`, `input_tokens`, `output_tokens` and `busy_seconds`, largest first, up to
20 entries; the rest are added into one entry named `other` (so `other` is refused as a tenant tag),
and untagged requests are not listed. The workspace refuses a sample whose tenants add up to more
requests or tokens than the sample.
`tenant` is still set when the minute and class had exactly one. With several priorities or models in
one minute and class, the sample carries none of them.

#### --to-file: no outbound connection

`aispendbook local sync --deployment ID --to-file PATH` writes what a sync would send to a new file
(mode 0600; an existing file is never overwritten) and sends nothing; no key or sign-in is needed.
Carry the file to a connected machine and an admin imports it in the workspace, which checks the
digest and accepts samples back to the retention (35 days), not only the 3-day agent window. The next
export starts where the last one ended (with the same 10-minute overlap, which the import replaces).
`--dry-run` prints the digest without writing. The file is one JSON object, exactly:

```json
{
  "format": "aispendbook.capacity.v1",
  "created_at": "2026-12-18T14:05:00Z",
  "deployment_id": "ID",
  "samples": [ { "deployment_id": "ID", "minute": "2026-12-18T14:04:00Z", "...": "every sample field above" } ],
  "heartbeats": [ { "deployment_id": "ID", "at": "2026-12-18T14:04:31Z", "agent_version": "0.3.0",
                    "runtime": "ollama", "models_loaded": ["gemma3:12b"], "machine": "m_..." } ],
  "sha256": "<64 lowercase hex characters>"
}
```

- `format` is always `aispendbook.capacity.v1`; `created_at` is ISO 8601 UTC, seconds, `Z`.
- `samples` are `CapacitySampleInput` objects, the same fields and values as the wire format above.
- `heartbeats` are `HeartbeatInput` objects: the last local heartbeat of each minute in the window, so
  the import can rebuild which minutes the proxy was alive.
- `sha256` is the lowercase hex SHA-256 of the UTF-8 canonical JSON of the object without the `sha256`
  field. Canonical: keys sorted at every level, separators `,` and `:` with no spaces, non-ASCII
  characters as they are (not `\u` escaped). In Python:
  `hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()`.
  A test recomputes it both in JavaScript and with Python's `json.dumps`.

### local check

```sh
aispendbook local check [--url URL ...] [--json]
```

For each model server port (the documented defaults, or `--url`), connects to 127.0.0.1 and then to
each non-internal IPv4 address of this machine, from that address. A server bound to 127.0.0.1 says
"loopback only"; one that accepts the second connection says "open to your network", and, after one
read-only GET, whether it answers without authentication. Ollama listens on 127.0.0.1 by default and
is exposed when `OLLAMA_HOST` is set to `0.0.0.0`. A firewall may still block other devices; this
check cannot see it. Exits 1 when a server is open to the network. IPv6 is not checked.

### local forward

```sh
aispendbook local forward --engine vllm|sglang|llama_cpp --connection ID [--url http://127.0.0.1:PORT/metrics]
                          [--deployment ID] [--every 60s] [--dry-run] [--api URL] [--allow-lan]
```

Sends a GPU inference engine's own Prometheus metrics to the workspace, without exposing the engine.
First create the deployment on the Infrastructure page, then add a vLLM, SGLang or llama.cpp metrics
connection for it with delivery set to push; `--connection` is that connection's id.

Every `--every` (default 60s, from 10s to 120s) the forwarder reads `/metrics` on this machine (GET
only), keeps only what the server reads (below), and posts it with the time it was read to
`POST {api}/api/v1/ingest/push/{connection}`:

```json
{"snapshots": [{"at": "2026-12-18T12:00:00.000Z", "text": "vllm:prompt_tokens_total{engine=\"0\",model_name=\"qwen3-8b\"} 1234.0\n..."}]}
```

A read that fails (no answer, or an HTTP error) is sent as `{"at": "...", "up": false}`, so the server
counts that minute as down. A gap with no posts (the forwarder stopped) is no data, not downtime. The server turns each pair of snapshots into a minute sample (tokens,
requests, latency percentiles, running and waiting requests, KV cache use, and busy time where the
engine reports it), so snapshots must be at most 150 seconds apart; that is why `--every` stops at 120s.

- **Credential:** an ingestion key with the `push` scope (best: a "Forwarder" key for this one
  connection, saved with `aispendbook key save`), `AISPENDBOOK_INGESTION_KEY`, or your sign-in as a
  workspace admin. Nothing is sent anonymously.
- **Replicas:** one forwarder and one connection per engine replica. Each connection's samples carry
  its id as the machine, so the replicas of one deployment add up.
- **With the proxy on the same machine:** pass the proxy's deployment as `--deployment` (or
  `AISPENDBOOK_DEPLOYMENT`). Each post then adds `"machine"`: this machine's hashed id for that
  deployment, the id the proxy here sends. The workspace counts their shared requests once (the
  proxy's) and keeps the engine's queue, KV cache use and preemptions, which the proxy cannot see.
- **Where it reads:** `--url` defaults to the engine's default port on 127.0.0.1 (vLLM 8000, SGLang
  30000, llama-server 9931) with path `/metrics`. A URL that is not loopback is refused unless you pass
  `--allow-lan`, which prints a warning. Turn metrics on first where they are off: SGLang
  `--enable-metrics`, llama-server `--metrics`. vLLM serves them by default.
- **Checks before sending:** the first read must answer with the engine's metrics (`vllm:`, `sglang:` or
  `llamacpp:` names); a 404 or another engine's metrics stops the command with the reason.
- **Batching and retries:** at most 30 snapshots and 4 MiB per post. Network errors, timeouts, 429 and
  5xx are retried with backoff; snapshots wait in memory (up to 64 MiB, oldest dropped first) until the
  API answers. The server skips a snapshot it already has, so a resend never counts twice. A batch the
  server refuses (422) is dropped with a message; a wrong key, connection or plan (401, 402, 403, 404,
  409) stops the forwarder with exit code 1. A filtered text over 2,000,000 bytes is not sent.
- **What is sent, exactly:** only the sample lines of the metric families in
  `src/local/engine-metrics.ts` (`ENGINE_METRIC_FAMILIES`, one list that a server test checks against
  the metrics the workspace reads), with their labels, and the read times. Comment lines and every other
  family (LoRA adapter info, cache configuration, process and runtime metrics) stay on the machine. A
  label value that looks like a file path is cut to its file name (vLLM names the model after its
  `--model` path when `--served-model-name` is not set:
  https://docs.vllm.ai/en/latest/cli/serve.html); the workspace applies the same rule. Families sent:
  - vLLM: `vllm:prompt_tokens_total`, `prompt_tokens_cached_total`, `prefix_cache_hits_total`,
    `gpu_prefix_cache_hits_total`, `generation_tokens_total`, `request_success_total`,
    `num_preemptions_total`, `num_requests_running`, `num_requests_waiting`, `kv_cache_usage_perc`,
    `gpu_cache_usage_perc`, and the histograms `time_to_first_token_seconds`,
    `request_time_per_output_token_seconds`, `inter_token_latency_seconds`, `time_per_output_token_seconds`.
  - SGLang: `sglang:prompt_tokens_total`, `cached_tokens_total`, `generation_tokens_total`,
    `num_requests_total`, `num_retracted_requests_total`, `scheduler_idle_seconds_total`,
    `forward_execution_seconds_total`, `num_running_reqs`, `num_queue_reqs`, `token_usage`, and the
    histograms `time_to_first_token_seconds`, `request_time_per_output_token_seconds`,
    `inter_token_latency_seconds`.
  - llama.cpp: `llamacpp:prompt_tokens_total`, `prompt_tokens_cached_total`, `tokens_predicted_total`,
    `prompt_seconds_total`, `tokens_predicted_seconds_total`, `n_decode_total`, `requests_processing`,
    `requests_deferred`, `kv_cache_usage_ratio`, `n_busy_slots_per_decode`.
- `--dry-run` reads once, prints the exact request and sends nothing (no key needed). Stop with Ctrl-C.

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
| Ingestion key (instead of `login`) | `--key` (warns), or `aispendbook key save` | `AISPENDBOOK_INGESTION_KEY` | none |
| LAN token for `local proxy --allow-lan` | `--lan-token` (warns) | `AISPENDBOOK_LAN_TOKEN` | generated, kept in the keychain |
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
| Deployment for `local proxy` and `local sync` | `--deployment` | `AISPENDBOOK_DEPLOYMENT` | none |
| Engine metrics connection for `local forward` | `--connection` | `AISPENDBOOK_CONNECTION` | none |
| How often `local forward` reads `/metrics` | `--every` | | 60s |
| Model server behind the proxy | `--target` | | `http://127.0.0.1:11434` |
| Proxy listen address | `--listen` | | `127.0.0.1:11435` |
| Proxy tags from request headers | `--trust-tag-headers` | | off |
| Extra Host names accepted with `--allow-lan` | `--allow-host` | | none |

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
