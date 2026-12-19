# Changelog

## 0.3.0

- `local sync` and the proxy's heartbeats carry a hashed machine id, so several machines on one
  deployment add up instead of overwriting each other. Each sample says how many of its requests came
  back without token counts (`requests_without_counts`, a streamed response without usage); its token
  counts are those of the other requests, so one such request no longer makes the whole minute unknown.
  Only a minute and class in which no request had counts sends `not_reported: ["input_tokens",
  "output_tokens"]` (unknown, not zero).
- `local sync` asks `whoami` for the workspace's backdating window and sends minutes up to that age;
  its summary says how many samples it sent and how many were written.
- `local report --slots N`: each hour (and each busiest hour) in `--json` carries `slots` and
  `minutes_at_slots`, the minutes with N requests in flight, for the web capacity calculator.
- `local forward --deployment ID`: each post names this machine by the id the proxy on it sends, so the
  workspace counts their shared requests once and keeps the engine's queue, KV cache and preemptions.
- `local proxy`: `other` is refused as a tenant tag (tenants beyond the per-sample limit fold into it).
- `local sync` sends `tenants` in every sample: per tenant tag in the minute and class, its requests,
  tokens and busy seconds (up to 20, the rest as `other`), so concurrent tenants on a shared pool keep
  their usage. `tenant` stays for a minute and class with exactly one.
- `local sync`: when the workspace refuses a batch as older than its backdating window, the sync resends
  the minutes it accepts and says what was left out, instead of stopping.
- `local proxy install-service --allow-lan` with `AISPENDBOOK_LAN_TOKEN` set saves that token where the
  service reads it, so clients using it are not refused.
- `whoami` shows an ingestion key's real scopes, the deployments or connections it is limited to, its
  expiry, and the workspace's backdating window.
- `local sync --to-file PATH`: writes the samples and heartbeats, with a SHA-256 digest, for an admin
  import on a site with no outbound connection (format `aispendbook.capacity.v1`, in the README).
- `local forward` sends only the metric families the server reads, with model paths in labels cut to
  file names; comment lines and other metrics stay on the machine.
- `local proxy`: tags come from `--class`, `--tenant` and `--priority` unless `--trust-tag-headers`;
  `--allow-lan` requires a LAN token on every request and checks `Host` against this machine's
  addresses and `--allow-host`; `install-service` and `uninstall-service` run it under launchd or
  systemd. The docs no longer call the proxy process fail-open.
- `local` (status): `mlx_lm.server` is recognised; only models the server says are loaded are shown as
  loaded; parallel slots are reported where the runtime serves them, and where they are set otherwise;
  macOS `sysctl iogpu.wired_limit_mb` is read and shown. The proxy records Ollama's prompt processing time.
- Keys and sign-in tokens go to the OS keychain (macOS `security`, Linux `secret-tool`), else a 0600
  file, and the CLI says which. `aispendbook key save|clear|status`. `--key` on the command line warns.
- `aispendbook rate-card push --gateway litellm|langfuse`: writes a rate card price to a gateway on your
  network, matching LiteLLM deployments by `model_info.id`; dry run first; gateway keys from the environment only.
- `aispendbook local` (and `local status`): finds Ollama, llama.cpp `llama-server`, vLLM, SGLang and
  LM Studio on 127.0.0.1 at their documented default ports (or `--url`) and shows the runtime, loaded
  models with their sizes, engine metrics where the server exposes them (`--interval` for the change
  per second) and the machine's RAM. Read-only.
- `aispendbook local proxy`: a pass-through proxy in front of Ollama or any OpenAI-compatible server.
  Streams unbuffered, listens on loopback only (`--allow-lan` with a LAN token, see above), refuses
  non-loopback `Host` headers, and records per minute busy time (at least one request in
  flight), requests, failures, tokens in and out, most requests at once and model load time, with
  class, tenant and priority tags from flags (or `X-Spendbook-*` headers with `--trust-tag-headers`;
  removed before forwarding).
  Prompts and responses are never stored or sent.
- `aispendbook local report`: per-hour or per-minute busy share, tokens, failures, concurrency,
  proxy uptime and the busiest hour, from local files only (`~/.aispendbook/local`, 0600, 30 days).
- `aispendbook local sync --deployment ID`: sends per-minute capacity samples and a heartbeat to
  `/api/v1/ingest/capacity` with the sign-in or an ingestion key; resends replace. `--dry-run` prints
  the exact JSON. `local proxy --sync-every 5m` sends while running.
- `aispendbook local check`: says whether a model server is open to your network or loopback only,
  and whether it answers without authentication. Exits 1 when one is open.
- `aispendbook local fields`: every field a sync can send. A test pins the list and proves no prompt or
  response text reaches a payload.
- `aispendbook local forward --engine vllm|sglang|llama_cpp --connection ID`: reads the engine's
  Prometheus `/metrics` on this machine every `--every` (default 60s) and posts the text unchanged to
  `POST /api/v1/ingest/push/{connection}` as `{"snapshots": [{"at", "text"}]}`, or `{"at", "up": false}`
  when a read fails. An ingestion key (best limited to the push scope and one connection) or an admin
  sign-in. Loopback URLs only
  unless `--allow-lan`; up to 30 snapshots per post; snapshots wait in memory and are retried with
  backoff on network errors, 429 and 5xx; a wrong key or connection stops it. `--dry-run` prints the
  exact body.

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
