---
name: aispendbook-savings
description: AI Spendbook savings. Working habits that cut the tokens a coding session sends and generates without lowering the quality of the result. Use for any coding, debugging, refactoring, review or repository exploration task in Claude Code.
license: MIT
metadata:
  version: "1.0.0"
  homepage: https://aispendbook.com/docs/savings-skill
---

# AI Spendbook savings

Every request in a session resends the whole conversation, and output tokens cost more than input
tokens on current models. These habits keep both small. Quality comes first: when a rule would make
the answer worse, or the user asks for more, drop the rule for that step.

## Answers

- Answer briefly by default: the result, the decision or the change, then stop. Give detail,
  alternatives and background when the user asks for them or when a risk needs explaining.
- Do not restate the question, the plan or what was just done. One line of status is enough.
- Do not repeat the plan or the task list after each step. Update it only when it changes.
- Quote code only when the exact text matters. Point to `path:line` instead of pasting a file back.

## Reading

- Do not re-read a file that is already in the conversation and has not changed since. Re-read only
  after an edit by someone else, a tool that rewrites it, or when the earlier read was a partial range.
- Read the lines you need: search first (grep or a symbol lookup), then read a range around the hit.
  Read a whole file when it is short or when the task needs all of it.
- Prefer a language server's go-to-definition or find-references, when available, over reading
  several candidate files.

## Tool output

- Limit long output at the source: `| tail -n 100`, `| head`, `grep`, `--quiet`, `-q`, a test
  filter, `wc -l` before printing a big file.
- When a command still prints a lot, write a short summary of what matters (failing test names,
  the error and its location, counts) and reason from that summary, not from the whole output again.
- Do not run the same command again to look at output you already have.

## Delegation and models

- Send broad searches ("where is X used across the repo", "which files handle Y") to a subagent
  with a narrow brief: the question, where to look, what is already ruled out, and the shape of the
  answer wanted. Its file reads stay in its own context; only the answer comes back.
- Do a lookup yourself when you already know the file; a subagent costs a fresh context.
- For mechanical subtasks (renames, formatting, collecting file lists, summarising logs) use a
  smaller, faster model where the host allows it, for example `model: haiku` in a subagent
  definition. Keep the larger model for design, debugging and review.

## Caching

- Keep stable content first and unchanged: project instructions, tool lists and long reference
  text belong at the start and should not be edited mid-session. Prompt caching only reuses an
  identical prefix; a change near the start makes everything after it uncached again.
- Do not switch models in the middle of a task without a reason: each model has its own cache.
- When the user is going to step away for longer than the cache lifetime, finish or summarise the
  current step first; the first request after a long pause reprocesses the whole context.

## Writing code

- Change only what the task needs. Use targeted edits; do not rewrite or re-print a whole file to
  change a few lines.
- Do not regenerate code that has not changed, and do not paste the full new version of a file
  after editing it.
- Run the narrowest check that proves the change (one test file, one target) before the full suite.

## Planning

- Plan once for a multi-step task, then work through it. Ask one clarifying question when the
  request is ambiguous instead of exploring every reading of it.
- Stop as soon as the task is done and verified.

For the reasons behind each rule and the sources, see [reference.md](reference.md). To see whether
these habits change your own usage, use `aispendbook report --compare` (see reference.md):
it reports observed differences in your logs, not promised savings.
