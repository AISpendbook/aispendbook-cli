# AI Spendbook savings skill

A Claude Code skill with working habits that cut the tokens a coding session sends and generates:
brief answers by default, no re-reading files already in context, targeted line ranges, summarised
tool output, subagents for broad searches, smaller models for mechanical subtasks, stable
instructions first so prompt caching applies, no regenerated code and no repeated plans.

The skill makes no claim about how much it saves. Measure that on your own logs with the
`aispendbook` CLI.

## Install

```sh
npx -y @aispendbook/cli skill install     # copies skill/ to ~/.claude/skills/aispendbook-savings
npx -y @aispendbook/cli skill uninstall   # removes it
```

The installer records the install time in `~/.aispendbook/savings.json` (local only), which
`aispendbook report --compare` uses as the split point. To install by hand instead, copy the
`skill/` folder to `~/.claude/skills/aispendbook-savings/`; then set the split yourself with
`aispendbook marker add skill` or `--split YYYY-MM-DD`.

## Files

- `skill/SKILL.md`: the instructions Claude Code loads.
- `skill/reference.md`: the reason for each rule, its sources with dates, and how to measure.

MIT licence.
