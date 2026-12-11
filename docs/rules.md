# Rules

Rules are plain Markdown files in `.pairloop/rules/`. They are meant to be committed with the project, so the whole team's runs follow the same rules: edit them and commit them like any other file. Rules that are only yours (how you like things explained, your own habits) go in your personal rules folder instead, described below, which applies to every project and is never committed.

| File | Goes to |
|---|---|
| `shared.md` | Every role. |
| `planner.md` | The planner only. |
| `implementer.md` | The implementer only. |
| `reviewer.md` | The reviewer only. |
| `escalation.md` | The escalation agent only. |

A role gets `shared.md` first, then its own file. A missing file is skipped.

## Three levels

The same two kinds of file can live in three places. A role gets them in this order:

1. Personal: `~/.config/pairloop/rules/` (`$XDG_CONFIG_HOME/pairloop/rules/` if set; `%APPDATA%\pairloop\rules\` on Windows). Applies to every run on this machine.
2. Workspace: the workspace's `.pairloop/ws-<name>/rules/`. Applies to every run in that workspace.
3. Repo: each repo's own `.pairloop/rules/`.

When only one level has text, the agent gets it as is. When more than one does, each is under a heading (`## Your rules`, `## Workspace rules`, `## Rules for <repo>`) so the agent can tell them apart. An empty or missing personal folder changes nothing for a single-repo run. `pairloop workspace show` prints where each level comes from.

## How they are delivered

A tool with a system-prompt option gets the rules there (`claude-code` does). For every other tool, pairloop writes a copy of the prompt with the rules on top, next to the original in the run folder, and hands the tool that copy. Your own agent can ask for a rules file with `{system_file}`.

## Budget

Rules cost tokens on every step. `rules.max_tokens` (default 1500) is a warning line, not a limit: when all the levels together are bigger, pairloop warns (and names the largest level when more than one has text) and still runs. Tokens are estimated as characters divided by four.

## Starter text

`pairloop init` writes these. It never overwrites a file that exists.

- Shared: write and explain plainly, say what you have not seen, never commit or push.
- Planner: think like an architect, name trade-offs, plan small steps that can each be undone, make every acceptance check a command.
- Implementer: code like a senior engineer, change only what the plan or finding asks, write or update tests for behaviour you change, and run them when you can.
- Reviewer: review like a product manager and a tester, judge what a user would hit, verify each finding by reading the code and the test output, and give every must-fix a check that fails today.
- Escalation: finish the task, starting from the findings; read them first and work out why the last fix failed, then work like the implementer.

The settings page has a "Reset to starter" button for each file.

## Personal folder details

Set `PAIRLOOP_CONFIG_DIR` (an absolute path) to put the pairloop config folder somewhere else; the personal rules are then `<that folder>/rules/`. It wins over `XDG_CONFIG_HOME` and `%APPDATA%`. A relative `XDG_CONFIG_HOME` is ignored. Files in the personal and workspace folders may be symlinks (a workspace's only to somewhere inside its own `.pairloop/ws-<name>/`, and a repo's in a workspace run only to somewhere inside that repo); one over 256 KB, a folder named like a rule file, or a file that can't be read is skipped with a warning line instead of stopping the run. When your personal rules are used, a run starts with `using your rules from <folder>`, and `pairloop doctor` says `rules: personal rules from <folder>`.
