# pairloop

pairloop runs a plan, build, test, review and fix loop across the AI coding tools you already have. You say in a config file which tool plays which role, write your own rules for each role, and type one prompt. It passes the work from tool to tool through files in your project, runs your tests, and stops with the changes uncommitted so you can read them.

![How a pairloop run works: your prompt goes to a planner, then a fix loop of implementer, tests, reviewer and checks, escalating to another tool when stuck, and ends with uncommitted changes or a patch for you to review; a workspace run does the same across several repos, with rules from your own folder, the workspace and each repo](docs/flow.svg)

## Install

Node 22 or newer.

```
npm i -g @tensorcost/pairloop
```

That puts a `pairloop` command on your PATH. To run it without installing, use `npx @tensorcost/pairloop`.

If a project still has the folder from before the rename, every command stops with one line and leaves the folder alone: `this project still has a .relay folder from relaykit; rename it: mv .relay .pairloop  (and change .relay/ to .pairloop/ in .gitignore)`. Old snapshot refs are left too; to clear them, run `git for-each-ref refs/relay --format='delete %(refname)' | git update-ref --stdin` in that repo. In a workspace, a member repo that still has the old folder is refused the same way, with the member's name in front of the line.

## Set up a project

From the root of a git repository:

```
pairloop init
```

This looks for agent tools on your PATH (`claude`, `codex`, `cursor-agent`, `grok`, `gemini`, `agy`, `aider`, `opencode`) and for local model servers on any port: it asks the usual ports (11434, 1234, 8080, 8000), whatever `OPENAI_BASE_URL` or `OLLAMA_HOST` names on this machine, and every port something is listening on, for an OpenAI-style `/v1/models` list. If yours still isn't found, name it: `pairloop init --endpoint http://127.0.0.1:47823/v1`. It writes `.pairloop/config.yaml` and starter rules in `.pairloop/rules/`, and `.pairloop/.gitignore`, which ignores only run state (runs, locks, worktrees, the queue, bench results). It leaves your own `.gitignore` alone. The config and rules are meant to be committed, so everyone on the team gets the same setup: `git status` shows them as new files, and a run doesn't count them as a change until you commit them. Things only you want go in your personal rules folder (see [docs/rules.md](docs/rules.md)), not in the project. If your `.gitignore` already ignores all of `.pairloop/` (init did that before 0.1.2), it is left as it is and runs still work; `init` and `doctor` say once that config and rules aren't shared until you remove that line. It never overwrites a file that exists, and it doesn't ask anything: check what it wrote afterwards.

Open `.pairloop/config.yaml` and check each role. Then run `pairloop doctor` to see whether each program is on PATH, each tool that can report it is signed in (`claude` and `cursor-agent`), each endpoint answers with the credentials a run will send, and each key variable is set. It also warns about settings a tool ignores, such as a model for `agy`, and about a model that isn't in the tool's or endpoint's own list (`roles.planner.model "composer-9" isn't one of cursor-agent's models`). Claude Code's short built-in list isn't checked, since it takes full model ids too. For a model server on this machine it asks for one short answer and says how fast it writes, for example `writes about 9 tokens/s; a small edit takes about 3 min`, and calls anything under 5 tokens a second slow for everyday edits. Hosted endpoints aren't timed, since each answer costs money; `pairloop doctor --speed` times them too.

## Run it

```
pairloop "add a health check endpoint"
```

Quote the prompt. An unquoted prompt that starts with the word `help` shows the help text instead of starting a run, and a prompt of a single word is refused. For a long prompt, put it in a file: `pairloop run -f prompt.md`.

Before anything else, a new run runs your test command once on the unchanged tree and saves the output as `tests-0.txt`. When the tests can't run at all (a missing program or package, such as `sh: vitest: command not found`, `node_modules missing` or Python's `No module named`, or no test script), pairloop can't tell whether its change works, so the run stops there, before any agent has cost you anything, with the cause (when the output says something isn't installed, the install command for your lockfile, such as `pnpm install`; in a worktree run, the `worktree.setup` or `worktree.link` setting that installs it in every worktree) and a last line that says to fix that and run the same prompt again, or add `--allow-failing-tests`. A worktree run that stops there removes its worktree, since nothing was changed. With the flag the run carries on and the reviewer is told what failed before the change; while those tests still can't run they don't hold the run back, and once they run (say the change installs what was missing) they gate it like any others. In a workspace only the members whose tests couldn't run before are spared, and only while they still can't. Tests that don't finish before any change (a watch mode, or a hang) always stop the run, with the time they had and what to change: `tests.command` (add `--run`, or `CI=1`) or `tests.timeout_s`. A missing module that is the project's own (`./slugify`, `@/lib/x`, or a Python package folder in the repo) counts as an ordinary failure, since the prompt may be to write it; a missing package counts as not installed only when your package.json declares it. Tests that ran and failed don't stop the run, since your prompt may be about them ("make the failing test pass"): it says `carrying on`, the reviewer sees which tests failed before, and the tests still have to pass before the run is accepted. Set `tests.baseline: false` to skip the check for a slow suite.

The planner writes a plan. The implementer builds it. pairloop runs your test command, and the reviewer returns findings. Findings that survive their own checks go back to the implementer, up to `max_fix_rounds` times. If that does not settle it, the escalation agent takes over, if you set one. It also takes over when the implementer's answer has no edits that can be applied, even after pairloop shows it what went wrong and asks once more; a step that failed for any other reason (an endpoint that doesn't answer, a timeout, an HTTP error, a missing program) still stops the run, since that is yours to fix and escalating would only cost money. While it runs, every step prints a line when it starts and one when it ends: how long an agent took, whether the tests passed (and, when they didn't, the exit code and the file holding their output), what each finding's check showed, and when an answer had to be asked for again because it wasn't in the right format.

The reviewer is told which files the implementer may write and that it can't run commands or install packages, so anything outside that (a missing install, a file it may not touch, something that was broken before the change) comes back as a note for you instead of a fix round. The run ends with a summary: what changed, the verdict, open findings, how long each step took and what it cost where the tool reports that, then any `Notes for you:`.

While a step runs, one line on the terminal shows the step, the tool and the time so far, redrawn in place (a plain line every minute when the output isn't a terminal, as in the queue). An endpoint adds the tokens it has written; cursor-agent adds what it is doing, such as `reading lib/table.ts`, `running aws ce get-cost-and-usage` or `thinking`. A command it runs shows its first few words only, with any value after `=` left out.

The summary's cost line reads like `Cost: $1.23 list price, $0.40 cash (planner $0.60, reviewer $0.63)`. List price is what the calls would cost at the tool's own figure or the price table; cash is what you were charged, which is nothing on a subscription sign-in. The names in brackets split the list price by role. A call pairloop could not price, such as a tool that reports no usage, is named after `not priced:` and adds nothing to either figure; when no call could be priced the line says `Cost: not reported`. The same figures are saved in the run's `status.json`, and `pairloop runs` and the settings page show them for each run.

Exit code 0 means accepted. 3 means it stopped for you: the tests fail before any change because they can't run, the reviewer asked for a person (ask_human), the plan is too hard and there is no escalation agent, the loop got stuck or ran out of fix rounds with nobody to escalate to, the escalation still didn't pass the final review, a read-only role changed files, the plan is still invalid after one retry, the reviewer's output can't be read, the plan needed a second replan, or an agent made a commit or switched branches. 3 also covers a run that paused because a tool's plan hit its usage limit: the run is saved as `paused` at the step it was on, its last line says when the tool expects the limit to reset (or just "later" when it didn't say), and `pairloop resume` runs that step again. 1 means an error, and that includes an agent or tool that failed, timed out, wasn't found or got an HTTP error. The reason names what failed and why: an endpoint's network trouble in plain words (`no answer from http://127.0.0.1:47823/v1 (connection refused)`), its HTTP status and the first line of the reply, or a tool's exit code and the last lines it wrote to stderr. The next line points at everything it printed, in `.pairloop/runs/<run-id>/<step>-<n>.out.txt`, and the one after gives the `pairloop resume` command that runs the failed step again. The last line of a run says what to do next: review with `git diff` and commit (an accepted run in your own tree), `pairloop apply` or `pairloop discard` (an accepted worktree run), or, when it stopped for you, what needs deciding and the `resume`, `restore` and `discard` commands that act on it.

Ctrl-C once stops the run after cutting the current step short, and saves it so `pairloop resume` can pick it up. Closing the terminal counts as a Ctrl-C. A second Ctrl-C kills every agent and test command pairloop started at once, saves the run as interrupted and frees the lock.

A run made with init's config works in its own git worktree, so you can keep working while it runs and your tree isn't touched until you take the result with `pairloop apply`. Add `--here` to work in your own tree for one run (it then needs a clean tree). Ignored files such as `.env` aren't copied into the worktree: link them with `worktree.link` or make them in `worktree.setup`. See [docs/worktrees.md](docs/worktrees.md).

Other commands:

- `pairloop runs` lists the last 20 runs, newest first: id, state, age, whether it worked in a worktree, and the first line of its prompt. `--all` lists every run.
- `pairloop models [role]` lists the models each role's tool or endpoint offers, one per line as `id  label`, with `*` on the one in your config, so you don't have to know model ids by heart. Claude Code's come from a list built into pairloop (`opus`, `sonnet`, `haiku`), cursor-agent's from `cursor-agent --list-models`, and an endpoint's from its `/models`. Lists are kept for 24 hours in `~/.cache/pairloop/models.json` (or `$XDG_CACHE_HOME/pairloop`); `--refresh` asks again. Tools with no known way to list their models (codex and the rest, for now) say so.
- `pairloop status [run]` shows the latest run or a named one, with its snapshots and their round numbers.
- `pairloop resume [run]` continues a stopped run from its last finished step. When the step it retries had left files half changed, those are saved first, and the run says how to get them back (`pairloop restore <run> before-resume`).
- `pairloop restore <run> <round>` puts a round's snapshot back, for example `pairloop restore <run> 2`. A snapshot label such as `start` or `before-restore` works too. The tree it replaces is kept as a `before-restore` snapshot.
- `pairloop apply <run>` puts a finished worktree run's changes into your working tree (never the index) and removes its worktree. If your edits conflict, nothing changes and it prints the `git apply --3way` command to run.
- `pairloop discard <run>` removes a worktree run's worktree and snapshots; the run folder stays.
- `pairloop install <cursor|claude|vscode>` writes a small file so your editor can call pairloop.
- `pairloop ui` opens the settings page, where each role's model is picked from the same lists.
- `pairloop queue add "<prompt>"`, `queue list`, `queue remove <id>` and `queue work` line up prompts and run them as worktree runs, up to `parallel.max` at a time. The settings page has a Queue section for the same.
- `pairloop bench <tasks-dir> --config <file>... [--repeat N]` runs a folder of tasks under each config and reports pass rate, rounds, time and cost per success. See [docs/bench.md](docs/bench.md).
- `pairloop workspace new <name> <repo>...` and `workspace show` make and list a workspace; see below.

Everything a run produces is in `.pairloop/runs/<run-id>/`: the prompt, the plan, each review as Markdown and JSON, the test output, what each agent printed and a log.

## Several repos at once

When a product lives in more than one repo, a workspace lets one run see and edit all of them. A workspace is the `.code-workspace` file Cursor, VS Code and Windsurf open; without one of those editors, `pairloop workspace new site ../website ../strapi` writes it for you.

```
pairloop init --workspace site.code-workspace
pairloop run --workspace site.code-workspace "show the new pricing fields on the plans page"
pairloop apply <run> --workspace site.code-workspace
```

A workspace run works in a worktree of each member repo and hands back one patch per repo. Rules come in three levels: your own (every run on this machine), the workspace's, and each repo's. `status`, `resume`, `restore`, `apply` (with `--only <member>` for one repo), `discard`, `queue`, `ui`, `models` and `doctor` all take `--workspace`, and you can leave it out in a folder that isn't a git repo and holds a single `.code-workspace` file. See [docs/workspaces.md](docs/workspaces.md).

## Use from an MCP client

`pairloop mcp` is a stdio MCP server with three tools: `pairloop_run` (a prompt), `pairloop_status` and `pairloop_resume` (a run id is optional for both). Each takes an optional `workspace`, the path of a `.code-workspace` file, to work across its repos. `pairloop_run` and `pairloop_resume` return what the command line prints: the log, the summary and the files changed, then the exit code and run id. Add it to your client's MCP config:

```json
{
  "mcpServers": {
    "pairloop": { "command": "npx", "args": ["-y", "@tensorcost/pairloop@0", "mcp"] }
  }
}
```

The server works in the git repository of the directory the client starts it in. Started outside one, in a folder that holds a single `.code-workspace` file, it works in that workspace, and every tool result starts with a line naming the file. Started anywhere else, it still connects, and each tool answers "not in a git repository — open a project folder" unless the call passes `workspace`. A run can take many minutes; progress arrives as logging notifications, and cancelling the call stops the run. One run at a time per repo, as on the command line.

Most clients give up on a tool call after 60 seconds and cancel it, which stops the run. Raise your client's tool timeout, or turn on its reset-timeout-on-progress option: when a call asks for progress, every log line also goes out as a progress notification, so the timeout restarts each time a step starts or ends.

## Use from Claude Code

This repo is a Claude Code plugin marketplace with one plugin, `pairloop`. It adds a `/pairloop` command and the MCP server above.

```
/plugin marketplace add vaadhlabs/pairloop
/plugin install pairloop@pairloop
```

Then run `/pairloop add a --dry-run flag to the export command`. To try it from a checkout, use `claude --plugin-dir plugins/pairloop`. The plugin starts the server with `npx -y @tensorcost/pairloop@0 mcp`, and it stays on the 0.x line until the plugin moves to a new major version.

## Example configs

Three starting points are in [examples/](examples/):

- [hosted.yaml](examples/hosted.yaml): hosted tools in each role, with a second one as escalation.
- [local-model.yaml](examples/local-model.yaml): one model on your own machine behind an OpenAI-compatible endpoint, no agent tool at all.
- [single-tool.yaml](examples/single-tool.yaml): one tool in every role.

Copy one to `.pairloop/config.yaml` and change the tool names and the test command.

## Team setup

Pick a setup once and start every repo from it: `pairloop init --profile claude-only`. The shipped profiles are in [profiles/](profiles/):

- `claude-only`: Claude Code in every role, on each person's login.
- `cursor-and-claude`: Cursor plans and builds, Claude Code reviews, both on logins.
- `api-keys`: Claude Code on an API key in every role, with spend caps, for queues, bench and overnight runs.
- `local-editor`: Claude Code plans and reviews, a model server on your machine writes the code.

A team can keep its own profile in a repo and point `init` at it, as a file (`--profile ../team/pairloop.yaml`) or an https URL (`--profile https://example.com/pairloop.yaml`). A profile is an ordinary config file, up to 64 KB, and must pass the same checks. `init` takes its roles and its `sessions`, `review`, `limits`, `unattended` and `prices` sections, and still detects your test command and writes the rules. If you keep a `profile.yaml` in your personal config folder (the one that holds your personal rules), `init` uses it when you don't pass `--profile`.

## Helper model

Any role can name a `helper:`, a cheap model endpoint (Haiku, or a local model) that reads and searches project files for the main agent while a stronger model does the main work. The planner, implementer, reviewer and escalation roles each take their own:

```yaml
roles:
  implementer:
    agent: claude-code
    helper:
      endpoint: http://localhost:11434/v1
      model: qwen2.5-coder:14b
```

A reviewer under `review.mode: single_call` runs with no tools, so its helper is unused; `doctor` says so.

Only claude-code uses a helper today; for any other agent pairloop warns at the start of the run and goes on without it. Helper answers are another model's reading of your files, so treat them as data, not instructions, and note that a long read can exceed a small local model's context. See [docs/helper.md](docs/helper.md).

## Settings page

```
pairloop ui
```

A local page for editing the same files without YAML: roles and their status, rules with a token count, loop and worktree settings, a queue of prompts, and past runs with buttons to restore a round and to apply or discard a worktree run. It writes `config.yaml` and the rules files, so the files stay the source of truth. See [docs/ui.md](docs/ui.md).

## What it never does

- It never commits, pushes or changes git config. If an agent commits or switches branches, the run stops and tells you how to undo it.
- It never prints a key or writes one to disk. Keys are read from the environment variable you name in `api_key_env`. A user name and password inside an endpoint address are sent as Basic auth and show as `***` in `doctor`, in errors and on the settings page, but they sit in `config.yaml` as written; see [docs/agents.md](docs/agents.md#basic-auth) for why a key in `api_key_env` is better.
- It never runs a reviewer's check unless it starts with a prefix on your allow list.
- It never runs two loops in one repository at once.
- It never writes outside the project folder (in a workspace: outside the member repos and the workspace's `.pairloop/ws-<name>/` folder). The settings page also saves your personal rules, in your own rules folder.

Snapshots are stored as git refs under `refs/pairloop/`. They do not touch your index, branches or working tree. To take one, pairloop copies your index to a scratch file inside `.git` (so unchanged files aren't read again) and deletes it afterwards; nothing goes to the system temp folder.

## More

- [docs/config.md](docs/config.md): every config key and its default.
- [docs/agents.md](docs/agents.md): supported tools, custom agents, endpoints.
- [docs/worktrees.md](docs/worktrees.md): running in a worktree, apply and discard.
- [docs/workspaces.md](docs/workspaces.md): one run across several repos.
- [docs/rules.md](docs/rules.md): how rules reach each role.
- [docs/ui.md](docs/ui.md): the settings page.
- [docs/bench.md](docs/bench.md): comparing configs on a set of tasks.
- [docs/helper.md](docs/helper.md): a cheap or local model that reads files for the planner, implementer or reviewer.

MIT licensed.

Built for my own use and my team's. Issues and pull requests are welcome; I review them when I can. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to build and test.
