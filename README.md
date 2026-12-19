# aispendbook CLI and savings skill

Free tools for developers who use AI coding assistants:

- **`aispendbook`** (`packages/cli`): reads the local logs of Claude Code, OpenAI Codex CLI and
  Gemini CLI and reports tokens and API-equivalent cost; compares your sessions before and after a
  change; audits prompt caching; and runs as a local MCP server. `aispendbook local` reads model servers
  on your own machine (Ollama, llama.cpp, vLLM, SGLang, LM Studio, MLX): busy time, tokens, concurrency
  and uptime per minute, with no prompts or responses read or sent.
- **AI Spendbook savings skill** (`packages/savings-skill`): a Claude Code skill with working habits
  that cut the tokens a session sends and generates without lowering the quality of the result.

Both are MIT licensed. Node.js 18.3 or later to run the CLI; it has no runtime dependencies.

## Install

```sh
npx -y @aispendbook/cli report                 # tokens and API-equivalent cost, last 7 days
npx -y @aispendbook/cli skill install          # install the savings skill for Claude Code
npx -y @aispendbook/cli report --compare       # later: before and after the install
npx -y @aispendbook/cli cache-audit            # repeated prompt prefixes and cache reads
npx -y @aispendbook/cli local                  # model servers on this machine and what they serve
npx -y @aispendbook/cli local report           # busy share, tokens and the busiest hour, no account needed
```

`aispendbook local` is documented in [packages/cli/README.md](packages/cli/README.md), including the
exact fields `local sync` sends (`local fields`) and `--dry-run`.

`skill install` copies `packages/savings-skill/skill` to `~/.claude/skills/aispendbook-savings/`
and records the install time in `~/.aispendbook/savings.json`. `skill uninstall` removes it. To
install by hand, copy that folder there yourself and set the split with
`aispendbook marker add skill`.

From source:

```sh
cd packages/cli
npm install --legacy-peer-deps
npm test
npm run build
node dist/bin.js report
```

## Privacy

- `report`, `report --compare`, `cache-audit`, `skill` and `marker` run locally and make no network
  calls. Log files are opened read-only.
- From the logs only the model, timestamps, token counts, session, message and response ids and the
  working directory (for a project name) are read into memory. `cache-audit` also hashes message
  content in memory (SHA-256) to tell which requests repeat an earlier prompt; neither content nor
  hashes are stored, printed or sent.
- Nothing is uploaded unless you run `sync` or `report --compare --sync` with an ingestion key.
  `sync` sends one event per request with counts, the model, a timestamp and hashed project and
  session ids. `--compare --sync` sends the comparison summary: counts, costs, dates, the verdict
  and the price sources. Neither sends prompts, code, responses, file paths or readable ids.
- The skill installer writes only to the skills folder and to `~/.aispendbook/savings.json`.

## How the measurement works

Costs are **API-equivalent estimates** at public list prices (`packages/cli/src/prices.json`, each
row with its source page and the date it was read), not a bill: flat-fee plans such as Claude Max
are not billed per token. Models without a list price are reported as unpriced, never guessed.

`report --compare` splits sessions at the skill install time, a marker or a date (or compares two
date ranges). A session belongs to the period of its first request. Each side shows sessions,
requests, input, output, cache read and cache write tokens, cost, and cost per session, per
request and per 1,000 output tokens, with the median and the 25th to 75th percentiles, next to
requests and minutes per session. Below a minimum number of sessions on either side (20 by
default, `--min-sessions`) it says "not enough data" and shows no difference. Above it, the result
is an observed difference with caveats, never a saving: the work in two periods is not the same.

`cache-audit` follows each Claude Code request back through the transcript to the nearest earlier
request whose whole prompt it repeats. It counts how many repeated tokens were read from cache,
billed at the full input price or written to the cache again, by the time since that request. The
estimated saving prices those tokens as cache reads at dated list prices, less the cache write
premium, and is labelled as an estimate. It assumes the system prompt and tools were unchanged
between the two requests, which the log does not record.

Details: [packages/cli/README.md](packages/cli/README.md). The skill's rules, their mechanisms and
sources: [packages/savings-skill/skill/reference.md](packages/savings-skill/skill/reference.md).

## Licence

MIT. See [LICENSE](LICENSE).
