# pairloop: design spec

## What it is

pairloop is a command-line backbone that runs a plan → build → test → review → fix loop across whatever AI coding tools a developer already has. It knows roles, not tools. The developer says in a config file which tool plays which role, writes their own rules for each role, and types one prompt. pairloop passes the work from tool to tool through files in the project, counts rounds, runs the tests, and stops with the changes uncommitted for the developer to review.

It assumes nothing about the machine: any OS that runs Node 22, any mix of local and hosted models, any editor or none.

## Roles

| Role | Job | Mode |
|---|---|---|
| planner | Turns the prompt into a plan with steps, files, acceptance checks and a difficulty rating | read-only |
| implementer | Changes the code to carry out the plan, then fixes review findings | edit |
| reviewer | Judges the prompt, plan and code; returns findings and a verdict | read-only |
| escalation | Takes over when the implementer can't finish; optional | edit |

One tool can fill every role. A role can be `none` only for escalation.

## Two kinds of worker

An **agent** is a program that reads and edits files and runs commands itself (Claude Code, Codex CLI, Cursor's CLI, Gemini CLI, aider, opencode, or any command the user describes). pairloop starts it in the project folder with a prompt and waits for it to exit.

An **endpoint** is a model behind an OpenAI-compatible or Anthropic-compatible HTTP API, local or hosted. It only returns text. For the read-only roles pairloop sends it the context and reads back its answer. For the edit roles pairloop gives it hands with a built-in editor: the model returns search-and-replace edits for files that exist and whole files for new ones, in a fixed block format, and pairloop applies them all or none, limited to paths the plan names, with one retry that says what failed.

## Files are the interface

Everything lives under `.pairloop/` in the project:

```
.pairloop/
  config.yaml
  rules/shared.md  rules/planner.md  rules/implementer.md  rules/reviewer.md  rules/escalation.md
  runs/<run-id>/
    prompt.md        what the developer typed
    plan.md          planner output (required sections, below)
    round-<n>.md     review rendered for humans and the implementer
    findings-<n>.json  review as data
    tests-<n>.txt    test output after each build or fix
    <step>-<n>.out.txt  what each agent printed (stdout, stderr), per step and round
    <step>-<n>-rejected.txt  a plan or review that wasn't in the right format, and why, kept when it is asked for again
    log.jsonl        one line per step: role, agent, start, end, exit, cost
    status.json      run state, round, verdict history, snapshot refs
  lock             present while a run is active
```

`pairloop init` writes `.pairloop/.gitignore`, which ignores run state only (`runs/`, `lock`, `locks/`, `worktrees/`, `bench/`, `queue/`, and the same under `ws-*/`), and adds the run folders and locks to `.git/info/exclude` as well. It never edits the project's own `.gitignore`, so `config.yaml` and `rules/` show up to be committed and shared with the team. A project whose `.gitignore` already ignores all of `.pairloop` is left alone; `init` and `doctor` print one note that config and rules aren't shared.

## Config

```yaml
version: 1
roles:
  planner:     { agent: claude-code }
  implementer: { agent: aider, endpoint: http://localhost:11434/v1, model: qwen3-coder, api_key_env: null }
  reviewer:    { agent: claude-code, model: opus }
  escalation:  { agent: codex }            # or: none
loop:
  max_fix_rounds: 2                         # 0–5
  difficulty_gate: true                     # hard tasks skip the implementer and go to escalation
  max_must_fix: 5
  verify_findings: true
tests:
  command: "npm test"                       # null = no tests; shell string, run in project root
  timeout_s: 900
  baseline: true                            # run the tests once before any change; stop when they can't run
verify:
  allow: ["npm test", "npx vitest", "pytest", "go test", "cargo test"]   # prefixes a reviewer check may start with
git:
  require_clean: true
rules:
  max_tokens: 1500                          # warn when shared + one role file exceed this
agents:                                     # optional: user-defined command agents
  my-tool:
    read_only: ["my-tool", "--ask", "{prompt_file}"]
    edit:      ["my-tool", "--do", "{prompt_file}"]
```

A role entry is `{ agent, model?, endpoint?, api_key_env?, timeout_s?, extra_args? }` or `{ endpoint, model, api_key_env?, api: openai|anthropic }` with no agent. Keys are always read from the named environment variable and never written to disk or logs.

## The loop

1. **Start.** Refuse if a run is active (lock), if not a git repo, or if the tree is dirty and `require_clean` is true. Snapshot the starting state. With `tests.baseline` on (the default) and a test command, run it once on the unchanged tree as round 0 (`tests-0.txt`). If it can't run (output that says a program, package or test script is missing: `command not found`, `spawn … ENOENT`, `node_modules missing`, `Cannot find module` for a package, `No module named`, `Missing script`), stop (exit 3) with the cause, unless the run was started with `--allow-failing-tests`; then carry on, tell the reviewer what failed before the change, and spare those tests from gating only while they still can't run (per member in a workspace). The whole `tests-0.txt` is judged; exit code 127 counts; `Cannot find module` for the project's own paths (`./`, `../`, `/`, `@/`, `~/`, `#`) doesn't, and a bare package counts only when the nearest package.json (or a workspace package) declares it; Python's `No module named 'x'` doesn't count when `x` is a folder or `x.py` in the repo or under `src/`. If it timed out, stop (exit 3) whatever the flag, saying to fix `tests.command` or raise `tests.timeout_s`. A run stopped here says to run the prompt again rather than resume, and a worktree run removes its worktree. If it ran and failed, carry on (`carrying on, since your prompt may be about these failures`): the reviewer sees what failed before, and the tests gate the run as usual.
2. **Plan.** The planner writes `plan.md` with these headings: `## Goal`, `## Files`, `## Steps`, `## Acceptance checks` (each a shell command in backticks), `## Differs from the prompt` (what the plan leaves out or does otherwise than asked, one list item each, or none), `## Difficulty` (easy, medium or hard). `Differs from the prompt` may be missing; its items are logged once the plan is in, and are notes for you at the end of the run. Missing headings get one retry with the error, then the run stops.
3. **Gate.** If `difficulty_gate` is on and the plan says hard, skip to escalation; with no escalation agent, stop and ask the human.
4. **Build.** The implementer gets the prompt, plan and its rules, and edits the project.
5. **Test.** pairloop runs `tests.command` and saves the output. A run with `tests.command: null` skips this.
6. **Review.** The reviewer gets the prompt, plan, the diff since the start snapshot, the test output and, from round 2 on, the previous findings. It must return findings as JSON (schema below) with a verdict: `accept`, `fix`, `escalate`, `replan` or `ask_human`.
7. **Verify.** With `verify_findings` on, each must-fix finding's `check` runs if it starts with an allowed prefix. A must-fix whose check passes becomes should-fix (the check is evidence it is wrong). One whose check errors, times out, is missing or isn't allowed becomes should-fix, tagged `unverified`; the summary and `status.json` list these. At most `max_must_fix` remain must-fix. If `tests.command` is set and the latest test run failed (leaving out, in a run started with `--allow-failing-tests`, tests or members that couldn't run before the change and still can't), a review that would accept becomes `fix` with a synthetic must-fix "Tests fail" whose check is the test command; it counts toward fix rounds like any other.
8. **Decide.**
   - `accept`, or no must-fix left, with the tests passing (or no test command): stop, success.
   - `fix` and rounds left: snapshot, send the findings to the implementer, go to 5.
   - `fix` with no rounds left, `escalate`, or a stuck signal: escalate.
   - `replan`: back to 2 once per run, then treat as `ask_human`.
   - `ask_human`: stop and say why.
9. **Escalate.** The escalation agent gets the prompt, plan, latest findings and diff, and edits. A build or fix whose answer held no edits that could be applied (no blocks, or blocks still refused after the retry) comes here too when an escalation agent is set, with the reasons in the prompt and `[build]` or `[fix] the implementer's edits couldn't be applied; handing this to <agent>` in the log; any other failure of that step (endpoint unreachable, timeout, HTTP error, missing program) ends the run in error as before. Tests run, and the reviewer does one last read-only review. An accept ends the run. Anything else goes to the next entry when `roles.escalation` is a list with one left, which escalates again from the current tree with that review; otherwise the run stops.
10. **Finish.** Print what changed, the final verdict, open findings, durations and known costs. Never commit, never push.

**Commits.** pairloop records HEAD and the checked-out branch when a run starts or resumes. After every agent step it compares them; if either moved, the run stops (exit 3) with the commit's short sha and subject and the `git reset --soft` command that undoes it. Nothing is undone automatically.

**Stuck signals** (any one escalates early): the implementer left the diff unchanged; a must-fix finding's title or location repeats from the previous round; fewer tests pass than in the previous round; or, unless fewer tests pass, the same tests fail as in the previous round (as many failures, the same names in any order, found in both rounds' output and neither list cut at its 30-name cap). With no escalation agent that last one is only logged, and the fix rounds carry on.

**Best round.** Every build and fix is snapshotted. If the final state is worse than an earlier round (more failing tests), pairloop says so and `pairloop restore <run> <round>` puts that round back.

## Findings format

```json
{
  "verdict": "fix",
  "summary": "one sentence",
  "prompt_issues": ["string"],
  "plan_issues": ["string"],
  "findings": [
    {
      "id": "R1.1",
      "severity": "must_fix",
      "title": "Hard cap lets calls through on bad input",
      "where": "src/budget.ts:12 admit()",
      "problem": "...",
      "why": "...",
      "fix": "...",
      "check": "npx vitest run src/budget.test.ts -t 'nan spent'"
    }
  ],
  "notes": [ { "title": "Install dependencies", "detail": "Run pnpm install at the repo root; three packages have no node_modules." } ],
  "previous": [ { "id": "R0.1", "status": "fixed" } ]
}
```

`severity` is `must_fix`, `should_fix` or `optional`. `status` is `fixed`, `partly_fixed`, `not_fixed` or `worse`. Prompt or plan issues with a `fix` verdict are not sent to the implementer; they turn the verdict into `replan` or `ask_human`.

`asked` (optional, first in the answer) is the user prompt item by item, each copied word for word: `{ "item", "status": "done" | "partly" | "not_done", "where" }`. Done in another place or another way than the prompt says is `partly`. When the review would end the run accepted, every item that isn't `done` is added to the notes for the person.

`notes` (optional) are for the person, not the implementer: what the implementer can't do (installing packages, the environment, running commands, paths outside the project). The implementer may write the plan's paths and any path a finding names in `where`, so a file outside the plan is a must-fix, not a note. The review prompt lists the plan's paths, says the implementer can't run commands or install packages, and shows the test result from before the change when there is one. Notes never go into a fix or escalation prompt; the run gathers them, once per title, and prints them at its end under `Notes for you:`. When the tests couldn't run before the change and still can't (a run started with `--allow-failing-tests`), a must-fix whose check is that test command itself can't show the change broke anything, so it is moved to the notes before checks run and starts no fix round.

`round-<n>.md` renders this as: summary, previous-round status table, Must fix, Should fix, Optional, each finding with Where / Problem / Why it matters / Fix / Check, then prompt and plan issues and the notes for you.

## Rules

`shared.md` goes to every role. Each role file goes only to its role. `pairloop init` writes starters:

- shared: write and explain like a person, plainly; say what you haven't seen; never commit or push.
- planner: think like an architect; name trade-offs; small reversible steps; every acceptance check is a command.
- implementer: code like a senior engineer; change only what the plan or finding asks; write or update tests for behaviour you change, and run them when you can.
- reviewer: review like a product manager and a tester; judge what a user would hit; verify each finding by reading the code and the test output; must-fix needs a failing check.
- escalation: finish the task, starting from the findings; otherwise as implementer.

Delivery: an agent with a system-prompt option gets rules there; otherwise rules go at the top of the prompt file. pairloop warns when shared plus one role file exceeds `rules.max_tokens` (estimated as characters / 4).

## Commands

- `pairloop init` finds installed agents and local model servers, writes `config.yaml`, starter rules and git excludes. Never overwrites existing files.
- `pairloop "<prompt>"` or `pairloop run -f prompt.md` runs the loop.
- `pairloop doctor` checks each role: program on PATH, endpoint answers, key variable set. Each endpoint on this machine (localhost, 127.0.0.1, ::1) that a role calls itself is timed with one answer of at most 64 tokens and reported in tokens per second and minutes per small edit (about 1,500 output tokens); under 5 tokens a second is called slow. `--speed` times hosted endpoints too. A failed timing is a warning, never a failure. A role whose `model` isn't in its tool's or endpoint's model list (below) gets a warning naming `pairloop models <role>`; a list that can't be had, or claude-code's built-in one (it takes full model ids too), says nothing.
- `pairloop models [role] [--refresh]` prints each role's tool or endpoint and its models as `id  label`, `*` on the configured one. Lists: claude-code's is built in (`opus`, `sonnet`, `haiku`); cursor-agent's comes from `cursor-agent --list-models` (20 s cap); an endpoint's from `GET <endpoint>/models` with the role's key headers (10 s cap; `data[].id`, Anthropic's `display_name` as the label); other tools have none yet. Lists are cached for 24 h in `$XDG_CACHE_HOME/pairloop/models.json` (else `~/.cache`); `--refresh` skips the cache. A failed listing is a note, never an error, and never shows a key or password.
- `pairloop runs [--all]` lists the last 20 runs (or every run), newest first: id, state, age, worktree or in place, and the prompt's first line, in lines of at most 100 columns.
- `pairloop status [run]` shows the latest or a named run.
- `pairloop resume [run]` continues a stopped run from its last completed step.
- `pairloop restore <run> <round>` puts a round's snapshot back.
- `pairloop install <cursor|claude|vscode>` writes a one-line starter so the editor can call pairloop.
- `pairloop ui` opens the settings page described below.

## Settings page (`pairloop ui`)

A small local web page for people who would rather click than edit YAML. It edits the same files the CLI reads, so the files stay the source of truth and a team can still review them in git.

Four sections:

- **Roles.** One row per role: tool, model, and a status (Ready, Not checked, or what's wrong: "aider not found", "no answer from localhost:11434", "OPENAI_API_KEY not set"). Tool choices come from what detection found, plus "Other command…" for a template agent and "Model endpoint…" for a URL. Model is always a dropdown from the same lists as `pairloop models` (`POST /api/models/<role>` with the page's unsaved role): Tool's default first for an agent (no `model:` key), Choose a model for an endpoint, then `label (id)`, a configured id the list lacks as `<id> (not in the list)`, and Other… for a typed id. Loading models… while it asks; Refresh asks again; a failed list keeps the text box and says why. "Find tools again" re-runs detection; "Check all" runs the doctor checks.
- **Rules.** The shared file and one tab per role, each a plain text editor with a token count against `rules.max_tokens`. "Reset to starter" puts the starter text back after asking.
- **Loop.** Fix rounds (0–5), difficulty gate, verify findings, max must-fix, test command and timeout, check allow list.
- **Runs.** Latest runs with state (a paused run says when its usage limit resets), rounds and verdict; opening one shows the prompt, plan and each round file as rendered Markdown, the test output, and "Restore this round" for each snapshot.

Save validates against the same schema as `loadConfig` and shows errors next to the field. Saving rewrites `config.yaml` with its comments kept.

Safety: the server listens on 127.0.0.1 only, on a free port, and every request must carry a random token that `pairloop ui` puts in the URL it opens. Requests with any other `Host` header are refused. It never shows a key's value, only whether the variable is set. It stops when the terminal is closed or after 30 minutes idle. Starting a run from the page is not in v1; runs start from the editor or the CLI.

Exit codes: 0 accepted; 3 stopped for the human (the tests fail before any change because they can't run; ask_human; a hard plan with no escalation agent; stuck or ran out of fix rounds with no escalation agent; escalated and the escalation still didn't pass the final review; a read-only role changed files; the plan is still invalid after one retry; the reviewer's output can't be read; a second replan; an agent made a commit or switched branches; a tool's plan hit its usage limit, which pauses the run); 1 error, including an agent or tool that failed (non-zero exit, timeout, missing program, HTTP error). An errored run is saved and `resume` runs the failed step again. A paused run is saved as `paused` with the role, what its tool said and, when the tool said it, the time the limit resets; its last line is `Paused: <tool> says its usage limit was reached. Run pairloop resume <id> after <local time>` (or `later`), and `resume` runs the same step again with the role's session kept. Only claude-code and cursor-agent are read for a usage limit, and only in a failed call's own error text; an overloaded server is not one. A direct endpoint call's 429 counts as a usage limit only when its `Retry-After` asks for a wait at least as long as the time the call has left; the limit then resets at now plus that wait. The wording each tool uses is a guess until someone records a real limit message, so the patterns live in `src/agents/limit.ts` with a note saying so.

## Detection (`pairloop init`)

Agents: looks for `claude`, `codex`, `cursor-agent`, `grok`, `gemini`, `agy`, `aider`, `opencode` on PATH. Endpoints: `GET /v1/models` with a 500 ms timeout on this machine, asked in this order: a server named with `init --endpoint <url>` (refused if it doesn't answer), `OPENAI_BASE_URL`/`OPENAI_API_BASE` and `OLLAMA_HOST` when they point at this machine, ports 11434, 1234, 8080, 8000, then every listening TCP port this machine can reach (from `lsof`, `ss` or `netstat`; at most 256 asked). Only an answer with a `data` list counts. The first one found is the one the suggested roles use. Suggests: the most capable agent found as planner and reviewer, a local endpoint (through aider or opencode if present, else the built-in editor) as implementer, a second agent as escalation.

## Never

Commit, push, or change git config. Store or print a key. Run a reviewer's check that isn't on the allow list. Run two loops in one working tree at once (v4: worktree runs each have their own tree). Touch files outside the project root; worktrees pairloop makes live under `.pairloop/`.

## Later (separate plans)

MCP server exposing the `pairloop_run`, `pairloop_status` and `pairloop_resume` tools; Claude Code plugin and marketplace entry; helper mode, where the local model does search and test runs for a frontier implementer; `pairloop bench` to compare configs on N tasks by cost per verified success; worktree mode; parallel runs.

## v2 additions

**Snapshots see every edit.** Files flagged assume-unchanged or skip-worktree in the user's index are snapshotted and diffed like any other file.

**Secrets never leave through the editor.** The endpoint editor shows a file's contents to the model only when git tracks it or it is untracked and not ignored. An ignored path (`.env`, `secrets/`) that a plan or finding names can't be shown or written; it's listed as "not shown: ignored by git". The whole edit prompt is capped at 400,000 characters; files are read only after a size check; files that can't be shown aren't listed as writable. Written files end with a newline when the original did (or when new).

**Sign-in is checked, and agent errors are readable.** `doctor` checks sign-in for tools that report it (`claude auth status` → `loggedIn`; `cursor-agent status`). When an agent's JSON output says it failed (`is_error: true`), its `result` text becomes the run's stop reason. On Windows, claude-code gets its rules through `--append-system-prompt-file`.

**Reachable from any MCP client.** `pairloop mcp` is a stdio MCP server with three tools: `pairloop_run` (prompt → runs the loop in the repo the client is in, returns the summary, exit code and run id), `pairloop_status` (run id optional), `pairloop_resume` (run id optional). Only one run at a time per repo, as with the CLI. When a call carries a progress token, every log line also goes out as a progress notification, so a client that resets its timeout on progress doesn't cancel a long run. The server starts outside a repo too; each tool then returns an error saying to open a project folder. The run result ends with the same files-changed stat the CLI prints.

**Claude Code plugin.** The repo is a Claude Code plugin marketplace (`.claude-plugin/marketplace.json`) with one plugin, `pairloop`, carrying a `/pairloop` command and the MCP server configuration.

**More tools.** An `agy` (Antigravity CLI) preset, unverified until checked on a machine that has it.

**Run history.** The settings page's Runs list shows start time, duration, rounds and known cost per run.

**Smaller fixes carried from v1.** Stale temp indexes are swept at run start; the undo hint works on a repo with no commits; README and spec list every exit-3 case (ask_human, gate without escalation, stuck or out of rounds without escalation, escalated and still failing, read-only violation, invalid plan after retry, reviewer output unreadable, second replan, agent commit); the test-command prefix added to `verify.allow` keeps at least two words of a script name (`npm run test:unit`, never `npm run`) and never widens to a bare interpreter (`python -m pytest`, never `python`); an endpoint URL with `user:pass@` sends Basic auth (split at the last `@` before the host) and never prints the password; agents that take the URL as an argument get it without the user and password.

## v3 additions

**Benchmarks.** `pairloop bench <tasks-dir> --config <a.yaml> [--config <b.yaml> …] [--repeat N]` runs every task under every config and reports which setup earns its cost. A task is a folder with `task.yaml` (`prompt`, `check` — one shell command that exits 0 when the task is done — and optional `timeout_s`). For each config × task × repeat, pairloop makes a throwaway git worktree of HEAD under `.pairloop/bench/<bench-id>/wt-<n>`, writes the config there as `.pairloop/config.yaml` (rules copied from the project), runs the loop, runs the check, records the result, and removes the worktree. Runs go one at a time. Results go to `.pairloop/bench/<bench-id>/results.json` and `report.md`: per config, tasks passed (check exit 0), pass rate, median rounds, median wall time, total known cost, and cost per verified success (total cost ÷ passes, "—" when cost is unknown or nothing passed). The user's own working tree, index and branches are never touched; bench refuses to start if `require_clean` fails, like a run.

**Helper mode.** Any role that names a tool can name a `helper:` — a model endpoint (`endpoint`, `model`, optional `api_key_env`/`api`) that does reading and searching for the main agent, so a frontier model writes the code while a cheap or local model does the legwork. pairloop runs `pairloop helper` as a stdio MCP server for that step with tools `helper_search` (question + optional paths → the helper model's answer, reading only visible files under the same rules as the endpoint editor) and `helper_read` (paths → a short summary per file). For claude-code, pairloop passes the server with `--mcp-config` and adds one rules line telling the agent to use the helper tools for searching and reading. Other presets don't support it yet; doctor warns and the helper is ignored. Helper calls are logged with their own role (`helper`) in log.jsonl.

**Carried from v2.** Editing an endpoint field that still contains `***@` keeps the stored user name and password when the scheme, host and port are unchanged (only the path may differ); untracked content inside a submodule doesn't block a run (`--ignore-submodules=untracked` for the status check) and docs say so; doctor treats 403 from `/models` as a warning ("the key may lack permission to list models"); an MCP error result waits for queued progress notifications; `costUsd` is kept when an agent reports `is_error`; the runs list reads at most the last 1 MB of each log and a log read error no longer hides the run.

## v4 additions

**Worktree mode.** `pairloop run --worktree "<prompt>"` (also `worktree.default: true` in config, and `worktree: true` on the MCP tool `pairloop_run`) runs the loop in its own git worktree so the user can keep editing while it works. pairloop adds a detached worktree at HEAD under `.pairloop/worktrees/<run-id>` and carries over what the user sees: tracked changes (the binary diff of the working tree against HEAD, applied in the worktree) and untracked files that aren't ignored. Ignored files are never copied. `worktree.link` (a list of paths, default none) symlinks named ignored folders such as `node_modules` from the project into the worktree; `worktree.setup` (one shell command, default none) runs in the worktree before planning, and a non-zero exit stops the run with its output. Run files stay in the project's `.pairloop/runs/<id>/`, so status, resume, the settings page and MCP see every run; `status.json` records `worktree: <path>`. Agents, tests, finding checks, snapshots and the commit guard all work in the worktree. `require_clean` doesn't apply, because the user's tree is never touched; pairloop prints one line saying the run starts from HEAD plus the user's current changes.

When a worktree run ends, whatever its state, pairloop writes `result.patch` in the run folder (the binary diff from the start snapshot to the final tree) and keeps the worktree so the user can look at it. `pairloop apply <run>` applies the patch to the user's working tree with `git apply` (working tree only, never the index); if it doesn't apply cleanly nothing changes and pairloop prints the `git apply --3way` command for the user to run. After a clean apply the worktree is removed and the run is marked `applied`. `pairloop discard <run>` removes the worktree and the run's snapshot refs and marks the run `discarded`; the run folder stays. A worktree run can be resumed while its worktree exists. If the user deleted the worktree by hand, status, resume, apply and discard say so instead of failing.

**Parallel runs and the queue.** There is one lock per working tree: a run in the project's own tree holds `.pairloop/lock` as before, and a worktree run holds `.pairloop/locks/<run-id>`. So runs in the project's tree still go one at a time, while worktree runs can run beside each other and beside it, up to `parallel.max` worktree runs at once (default 2, because local models share one machine); one more is refused with the ids of the running ones. `pairloop queue add "<prompt>"` (or `-f file`) adds a prompt to `.pairloop/queue/`; `pairloop queue list` and `pairloop queue remove <id>` manage it; `pairloop queue work` starts queued prompts as worktree runs, up to `parallel.max` at a time, and exits when the queue is empty. One worker per repo (`.pairloop/queue/worker.lock`). Ctrl-C on the worker interrupts its runs (resumable, worktrees kept) and puts nothing back in the queue.

The settings page gains a **Queue** section (add a prompt, see waiting and running items, remove a waiting one, "Start working" to launch `pairloop queue work` in the background with the same pairloop that serves the page). The Runs section shows a worktree run's state and, for a finished one, Apply and Discard. The Loop section gains `worktree.setup`, `worktree.link`, `worktree.default` and `parallel.max`.

Worktrees pairloop creates live only under `.pairloop/bench/` and `.pairloop/worktrees/`; it removes registrations only for those, never with a repo-wide `git worktree prune`. The "Never" rule about loops now reads: run two loops in one working tree at once.
