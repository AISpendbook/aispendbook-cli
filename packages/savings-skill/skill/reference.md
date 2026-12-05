# Why these rules, and how to check them

Each rule rests on how requests are billed, not on a promised saving. This skill makes no claim
about how much it saves you. Measure it on your own logs (below).

## How a coding session is billed

- Claude Code sends the full conversation with every request, and each tool call adds another
  request that carries the tool results. Source: "Why usage climbs in a long session",
  https://code.claude.com/docs/en/costs (read 2026-12-01).
- Output tokens are priced above input tokens: on the Anthropic price page, output is five times
  the input price for current Claude models. Thinking tokens are billed as output.
  Source: https://platform.claude.com/docs/en/about-claude/pricing (read 2026-11-08) and
  https://code.claude.com/docs/en/costs (read 2026-12-01).
- Prompt caching reuses only an identical prefix, built in the order tools, system, messages. A
  change at one level makes that level and everything after it uncached. The default cache lifetime
  is 5 minutes, refreshed on each use; a 1-hour lifetime is available. Caches are per model.
  Source: https://platform.claude.com/docs/en/build-with-claude/prompt-caching (read 2026-12-01).

## Rule by rule

| Rule | Mechanism |
| --- | --- |
| Brief answers, no repeated plan | Fewer output tokens, which are the higher-priced kind, and a shorter conversation for every later request to resend. |
| No re-reading files already in context | A second read adds the same tokens to the conversation again, and every later request resends them. |
| Targeted line ranges | Only the lines read enter the conversation. |
| Summarise long tool output | The summary is what later reasoning repeats, not the raw output. Claude Code's own guidance shows trimming test output with a hook. |
| Subagents for broad searches | "the verbose output stays in the subagent's context while only a summary returns to your main conversation" (Claude Code costs page). The subagent's own requests still count. |
| Smaller models for mechanical subtasks | The costs page suggests `model: haiku` for simple subagent tasks; smaller models have lower per-token prices. |
| Stable instructions first | Keeps the cached prefix identical, so it is read from cache instead of reprocessed. |
| No regenerated code | Unchanged code re-printed is output tokens with no new result. |

## Measure it on your own usage

```sh
npx -y @aispendbook/cli skill install      # copies this skill and records the install time
# ... work as usual for a few weeks ...
npx -y @aispendbook/cli report --compare   # sessions before and after the install
npx -y @aispendbook/cli cache-audit        # repeated prompt prefixes and cache reads
```

`report --compare` reads your local logs only. It shows, for each side, sessions, requests,
tokens, API-equivalent cost at dated list prices (with the price source and date), and cost per
session, per request and per 1,000 output tokens with the median and the 25th to 75th percentiles.
Below 20 sessions on either side (configurable with `--min-sessions`) it says "not enough data".
A difference is reported as an observed difference, never as a saving: the work in the two
periods is not the same, so read it next to the session length and request counts it prints.
