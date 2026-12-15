# Config

The file is `.pairloop/config.yaml`. Commit it with the project so your team gets the same setup; `init` writes `.pairloop/.gitignore` so only run state stays out of git. Only `version` and the first three roles are required. A key you leave out takes the default below. An unknown agent name or an out-of-range value is an error, and the message names the key. An unknown key, such as a misspelling, is ignored; `pairloop run` and `pairloop doctor` print a warning that names it.

```yaml
version: 1
roles:
  planner: { agent: claude-code }
  implementer: { agent: aider, endpoint: "http://localhost:11434/v1", model: qwen3-coder }
  reviewer: { agent: claude-code, model: opus }
  escalation: none
loop:
  max_fix_rounds: 2
tests:
  command: "npm test"
```

## Team setup

`pairloop init --profile <name-or-url>` starts a repo from a shared setup instead of what init finds on your machine. The value is a shipped profile (`claude-only`, `cursor-and-claude`, `api-keys`, `local-editor`; the files are in `profiles/`), a path to a file, or an https URL (plain http is refused). A profile is a config file with `version` and the roles. A URL is fetched in at most 10 seconds and 64 KB, and pairloop follows at most three redirects itself, refusing any that leads to an address that isn't https. A profile that isn't a valid config is refused with the first problem named. None of the shipped profiles turns on `sessions: chain` or `review.mode: single_call`.

`init` writes `.pairloop/config.yaml` with the profile's `roles` and any `sessions`, `review`, `limits`, `unattended` and `prices` sections, and `# from profile <source>` as its first line. Only the keys the config knows are copied, so a stray key in a profile (a key pasted under a role, say) never lands in your committed config. For a URL the source line holds only its address and path, never a query, user name, password or fragment, so a token in a private link stays out of git; a file is named as you gave it, with your home folder as `~`. The test command, `verify.allow`, worktree settings, rules and `.pairloop/.gitignore` are still detected and written as without a profile, and an existing config is never overwritten. A team keeps its profile in a repo or on an https URL and tells everyone to run `init` with it.

With no `--profile`, `init` uses `profile.yaml` in your personal config folder when there is one and says `using your profile from <path>`. That folder is where personal rules are: `~/.config/pairloop/`, `$XDG_CONFIG_HOME/pairloop/`, `%APPDATA%\pairloop\`, or the folder `PAIRLOOP_CONFIG_DIR` names.

## version

Always `1`.

## roles

Four entries: `planner`, `implementer`, `reviewer` and `escalation`. `escalation` can be `none`, which is also the default, one role, or a list of up to four roles (see [escalation list](#escalation-list)). The other three are required.

A role is either a tool or an endpoint.

| Key | Default | Meaning |
|---|---|---|
| `agent` | none | A preset name (see [agents.md](agents.md)) or a name from `agents:`. |
| `endpoint` | none | Base URL of an OpenAI-compatible or Anthropic-compatible API. pairloop asks for a streamed answer and reads it as it comes; a server that answers with plain JSON works too. The role's `timeout_s` is the only time limit, however long the model takes to start answering. |
| `model` | none | Model id. Required when `endpoint` is set without `agent`; left out for an agent, the tool uses its own default. `pairloop models <role>` lists the ids the tool or endpoint offers, and `doctor` warns about one that isn't in that list. |
| `api_key_env` | none | Name of the environment variable that holds the key. `null` means no key. The key itself is never in the file. |
| `auth` | `login` | `login` or `api_key`. Says how the tool is paid for. `login` is a subscription sign-in, so its calls count as list price but no cash. `api_key` is billed to a key, so its calls count as cash; it needs `api_key_env`, and pairloop hands the key to the tool through the tool's own variable (`ANTHROPIC_API_KEY` for claude-code, `CURSOR_API_KEY` for cursor-agent), never on the command line. It works with claude-code, cursor-agent and endpoints only. Any other tool would still run on its own sign-in, so the config is refused with `auth api_key works with claude-code, cursor-agent and endpoints`. A claude-code role on `api_key` also runs with `--bare`: your plugins, hooks, MCP servers and memory aren't loaded, and `--add-dir` points claude at the folder it runs in so the repo's own CLAUDE.md is still read. A run stops before any agent starts when the variable is empty. `doctor` says how each role is paid, and warns when a `login` claude-code role would use `ANTHROPIC_API_KEY` from your environment instead. Endpoint roles always count as cash. |
| `api` | `openai` | `openai` or `anthropic`. Only used when there is no `agent`. |
| `timeout_s` | 1800 | Seconds before the step is stopped. |
| `extra_args` | none | Extra arguments added to the end of the tool's command line. |
| `helper` | none | Any role that names a tool: a model endpoint (`endpoint`, `model`, optional `api`, `api_key_env`) that reads files for the agent. See [helper.md](helper.md). |
| `session` | none | `fresh` or `chain`. Replaces the top-level `sessions` for this role. Not allowed as `chain` on `escalation`. See [sessions](#sessions). |

A role needs `agent`, or `endpoint` and `model`. Among the presets only `aider` accepts an `endpoint` next to its `agent`; a custom agent can use `{endpoint}`. The planner and reviewer must use something that can run read-only; see [agents.md](agents.md).

### Escalation list

`escalation` can be a list of one to four roles, tried in order. A common ladder puts a stronger editor first and an agentic tool second:

```yaml
roles:
  escalation:
    - { agent: aider, endpoint: "https://api.example.com/v1", model: big-coder, auth: api_key, api_key_env: CODER_KEY }
    - { agent: claude-code, model: opus }
```

The run escalates to the first entry as it would to a single escalation agent. When that entry's final review accepts, the run ends accepted. When it doesn't, the next entry carries on from the tree the last one left, with that final review's findings, and the log says `[escalate] trying the next escalation agent: claude-code`. Each entry runs at most once per run.

An entry whose agent fails also hands over to the next entry: a timeout, an HTTP error, or an endpoint answer with no edits that could be applied. The log says `[escalate] <agent> failed: <why>; trying the next escalation agent: <next>`. Whatever the failed entry left in the tree is kept as a snapshot (`escalate-failed`, or `escalate-2-failed` and so on, which `pairloop restore` brings back) and set aside, so the next entry starts from the tree the failed one was given, with the same review. The next entry's prompt names the agent that failed and why. Some failures still stop the run on that entry. A usage limit pauses it, a spend cap stops it, an interrupt ends it, and an agent that commits or switches branches stops it for you. An unset key variable or a program that isn't installed ends it in error, since that is a setup mistake to fix rather than a reason to try another agent.

Only the first entry is told when the implementer's edits couldn't be applied. A later entry is told which escalation agent tried before it. After the last entry the run stops for you with `escalated 2 times, and the last final review still says fix: <summary>`, and the summary names the round each entry left (`escalate`, `escalate-2`, and so on) so `pairloop restore` can bring back the one you like best. `status.json` keeps the entry the run is on as `escalation_index`, counted from 0, so `pairloop resume` carries on with that entry rather than the first.

Every entry gets the same checks as a single escalation agent: it can't use `session: chain`, `auth: api_key` needs its variable set before the run starts, spend caps are checked before its call, its calls are logged with their cost, and the queue and bench warn about an entry that runs on a login. `pairloop doctor` checks every entry and names them `escalation[1]`, `escalation[2]` and so on. A list of one entry behaves exactly like a single role. The settings page shows a list without editing it and saves it back as it is.

## loop

| Key | Default | Meaning |
|---|---|---|
| `max_fix_rounds` | 2 | Fix rounds after the first build, 0 to 5. |
| `difficulty_gate` | true | A plan rated hard skips the implementer and goes to escalation. With no escalation agent, the run stops and asks you. |
| `max_must_fix` | 5 | At most this many findings stay must-fix. Once that many are kept, the remaining must-fix findings are lowered to should-fix with the note "over the must-fix cap", and their checks don't run. |
| `stuck_on_same_failures` | true | A fix round whose tests fail the same way as the round before goes to escalation early, when an escalation agent is set. `false` keeps the run on its fix rounds and only logs it, as with `escalation: none`. |
| `verify_findings` | true | Run each must-fix finding's check. A finding whose check passes on the current code is lowered to should-fix, since the check shows it is wrong. One whose check errors, times out, is missing or is not allowed is lowered to should-fix and tagged unverified; the run can still be accepted, and the summary and `status.json` list the findings that could not be verified. |

A fix round whose tests fail the same way as the round before (as many failures, and the same test names) is stuck, so the run goes to escalation early. With `escalation: none`, or with `stuck_on_same_failures: false`, the log says `[test] the same tests failed again: <names>` and the fix rounds carry on.

## tests

| Key | Default | Meaning |
|---|---|---|
| `command` | `null` | A shell string, run in the project root after each build and fix. `null` skips testing. `pairloop init` fills it in when it recognises the project (npm's placeholder test script doesn't count). While this command fails, a run is never accepted: a review that would accept becomes a fix round with a must-fix finding "Tests fail" whose check is this command. |
| `timeout_s` | 900 | Seconds before the test command is stopped. |
| `baseline` | true | Before its first step, a new run runs the tests once on the unchanged tree (in the worktree, after `worktree.setup`, for a worktree run) and saves the output as `tests-0.txt`. If they can't run (a missing program, package or test script), the run stops with exit 3 before any agent works, unless it was started with `--allow-failing-tests`: then it carries on, the reviewer sees what failed before the change, and those tests don't hold the run back while they still can't run (in a workspace, per member); once they run, they gate it as usual. Tests that don't finish within `timeout_s` always stop the run there. A worktree run stopped by this check removes its worktree. Tests that ran and failed carry on without the flag, since the prompt may be about them; the reviewer sees them and they still have to pass before the run is accepted. `false` skips the check, for a slow suite. A run resumed after that stop checks again; a run from before 0.1.2 never does. |

pairloop reads pass and fail counts from the summary that jest, vitest, pytest, `go test`, `cargo test`, `node --test`, `bun test` and mocha print. It uses them to name the best round and to notice when a fix made fewer tests pass.

If you keep worktree runs, make sure this command doesn't also collect the tests in `.pairloop/worktrees/`; vitest does by default. See [worktrees.md](worktrees.md#your-test-runner-and-kept-worktrees) for the one-line exclude.

## worktree

| Key | Default | Meaning |
|---|---|---|
| `default` | false | Run every `pairloop run` in its own git worktree under `.pairloop/worktrees/<run-id>`, as if `--worktree` were given; `--here` runs in place for one run. `init` writes `true` into a new config. |
| `setup` | `null` | One shell command, run in the new worktree before planning (install dependencies, build). A non-zero exit, or running longer than `tests.timeout_s`, stops the run with the last lines of the command's output. It inherits your environment, like `tests.command`. Don't reinstall into a linked folder from here. |
| `link` | `[]` | Paths of ignored folders, such as `node_modules`, to symlink from your project into the worktree. A path must be relative, inside the project and not tracked by git; a path under `.pairloop` or `.git`, or one that doesn't exist or isn't ignored, is refused or skipped with a note. A linked folder is your project's own folder, not a copy: agents and `setup` can write to it, parallel runs share it, and removing the worktree only removes the link. `init` lists the ignored `node_modules` it finds at the top and in parts of the project that install their own (`components/a/node_modules`). A run with no `setup` names the nested ones that aren't linked. |

The worktree starts from HEAD plus your current changes: tracked files are copied as they are on disk (edits staged or not; deleted files are deleted), along with untracked files that aren't ignored. Ignored files are never copied.

## Workspace config

A workspace run (`init --workspace`, then `run --workspace <file>`) reads `.pairloop/ws-<stem>/config.yaml` in the workspace's folder instead of a repo's `.pairloop/config.yaml`. Roles, `loop`, `verify`, `parallel` and the `worktree` defaults come from that file. Two keys are only read there, and are ignored in a single-repo run:

| Key | Default | Meaning |
|---|---|---|
| `tests.members.<name>` | `{}` | The test command for one member, replacing whatever that repo says. `null` turns that member's tests off. |
| `worktree.members.<name>` | `{}` | `link` and `setup` for one member, with the same rules as `worktree.link` and `worktree.setup`. A member that leaves one out gets the workspace-level value. |

A member with no entry under `tests.members` uses the `tests.command` in its own `.pairloop/config.yaml`. If it has none, or that file is missing or invalid, the member is skipped for tests and the run says so (a config that is a link pointing outside the repo, over 256 KB or unreadable counts as missing; the note names the file and the kind of failure, never its text); a broken member config never stops the workspace. A name under `members` that isn't a member of the workspace is an error that names it.

```yaml
# .pairloop/ws-site/config.yaml, next to site.code-workspace
version: 1
roles:
  planner: { agent: claude-code }
  implementer: { agent: claude-code }
  reviewer: { agent: claude-code }
tests:
  members:
    website: npx vitest run --maxWorkers=2
    strapi: null            # strapi's own tests.command, if any, is not used
worktree:
  link: [node_modules]      # for every member that doesn't set its own
  members:
    strapi:
      link: [node_modules, .cache]
      setup: npm ci
```

## parallel

| Key | Default | Meaning |
|---|---|---|
| `max` | 2 | How many worktree runs may be active at once, 1 to 8. One more is refused with the ids of the running ones. A run in your own working tree still goes one at a time. |

## Spend caps

```yaml
limits:
  run_usd: 5
  day_usd: 20
```

| Key | Default | Meaning |
|---|---|---|
| `run_usd` | none | The most one run may spend in cash. |
| `day_usd` | none | The most all runs started from this project (or this workspace) may spend in one local day. The total is kept in `.pairloop/spend/<date>.json`, and runs take turns writing it, so a queue running several runs at once adds up correctly. Bench runs work in throwaway trees but count against the project's ledger, so one bench can't spend past the day cap either. |

Both caps count cash, not list price. A call on an API key or an endpoint is cash; a call on a tool's sign-in is listed at its price but costs no cash, so it never counts toward a cap.

Before every call to the planner, implementer, reviewer or escalation agent, pairloop adds up what is spent and stops the run if a cap has no room left. The run ends as stopped with a line like `spend cap reached: $1.20 of the $1.00 run cap; raise limits.run_usd to continue`. `pairloop resume` checks again and refuses with the same line until you raise the cap or, for the day cap, the day turns over. A new run is refused at once when today's spend has already reached the day cap, before its worktree, setup or baseline tests cost anything. The queue worker checks too: at the day cap it starts nothing more, prints `queue: stopped: today's spend cap is reached ($50.10 of the $50.00 day cap); raise limits.day_usd or run the queue tomorrow`, and leaves every waiting prompt in the queue.

A cap can't stop a call that has already started. Claude Code on an API key is told what is left (`--max-budget-usd`) and stops itself near there. It checks after each turn, so a turn already started can go over, by as much as the whole first turn of a call. When claude stops a call this way the run stops at the cap with the same line, and what the call cost still counts. An endpoint call is refused up front when its worst case, the prompt at the model's input price plus a full answer (16,000 tokens) at its output price, is more than what is left; that line then adds `and the next call could cost up to $0.16`. The worst case leaves out the files an edit-mode endpoint adds to its prompt, so it is a lower bound there, and a model with no known price is never refused this way. Every other tool can't be capped mid-call, so one call can go over the cap, and the stop comes before the next call. Runs going at the same time each check before their own call, so with `parallel.max` runs going, up to that many calls can start before any of them is counted. Helper-model calls are counted after they happen, so the check before the next agent call sees them.

A call that can't be priced counts nothing toward a cap. That happens to a cursor-agent role on a key with no `model:` or a model the price table lacks (cursor reports tokens but no cost), to an endpoint whose model has no price, and to a claude call cut off before it printed its cost. With a cap set, `doctor` names each cash role whose model has no price, and a run says it once per role at the first such call: `implementer (my-model) can't be priced, so its calls don't count toward limits; add it under prices:`.

## unattended

| Key | Default | Meaning |
|---|---|---|
| `require_api_key` | `false` | The queue worker and `bench` start runs nobody is watching. By default they print one line for each role that runs on a tool's sign-in (`roles.planner uses your claude-code login; unattended runs should use an API key (auth: api_key)`), because a login has a seat's limits and can expire mid-run. With `true` they refuse to start while any such role exists. Roles with an endpoint never count. |

## verify

| Key | Default | Meaning |
|---|---|---|
| `allow` | `npm test`, `npx vitest`, `pytest`, `go test`, `cargo test` | A reviewer's check runs only if it starts with one of these prefixes. `pairloop init` adds the leading words of the test command it found when they are missing. |

This list, `tests.command` and `worktree.setup` are the only things pairloop runs through a shell.

## git

| Key | Default | Meaning |
|---|---|---|
| `require_clean` | true | Refuse to start when the working tree has uncommitted changes, including modified or committed-over tracked files inside a submodule and edits to files flagged assume-unchanged or skip-worktree. Files under `.pairloop/` do not count, committed or not, and neither does untracked content inside a submodule (pairloop checks with `--ignore-submodules=untracked`). Nor does a `.gitignore` line ignoring all of `.pairloop` (what `init` added before 0.1.2): a `.gitignore` whose only change adds lines that ignore `.pairloop` (`.pairloop`, `.pairloop/`, `/.pairloop`, `/.pairloop/`, and blank lines), or a new one that holds only those, is clean. The refusal names the changed files. |

## rules

| Key | Default | Meaning |
|---|---|---|
| `max_tokens` | 1500 | Warn when the shared rules plus one role's rules exceed this. Tokens are estimated as characters divided by four. |

## sessions

`fresh` (the default) or `chain`. With `fresh`, every call to a tool starts a new conversation, as it always has. With `chain`, the planner, the implementer and the reviewer each keep one conversation for the whole run: the implementer's fix continues the conversation its build started, and the reviewer's second round continues its first. A tool that already has the plan and its earlier reads in that conversation may need fewer tokens on later calls. It stays off by default until `pairloop bench` shows that it pays.

A role's own `session` setting replaces this one for that role, so `sessions: chain` with `reviewer: { agent: claude-code, session: fresh }` chains the planner and implementer only.

Only the `claude-code` and `cursor-agent` presets can chain. An endpoint, an agent of your own under `agents:` and every other preset start a new conversation on every call, with or without this setting, and `pairloop doctor` names each such role when chaining is asked for. claude keeps its conversations per folder, so a chained run always calls it in the same folder.

The run's `status.json` keeps each chaining role's conversation under `sessions`, so `pairloop resume` carries on with the same ones. Whenever pairloop changes files behind a role's back, the implementer's and the reviewer's conversations are dropped and their next calls start new ones: when a replan puts the starting tree back, when `resume` puts back the files of a step that was cut short, and when you run `pairloop restore` on the run. The planner keeps its conversation across a replan. If a claude conversation to continue is gone (deleted, or made on another machine), the call runs once in a new one and the run log says so. pairloop can't tell when a cursor-agent chat is gone: cursor-agent resumes an id it doesn't know as a new, empty chat without any error, so that call carries on with no history and, if it was sent the short prompt below, without the plan for that one call.

The escalation agent always starts a new conversation.

A call that continues its conversation is sent only what it hasn't seen. The implementer's fix leaves out the prompt and the plan and keeps the findings. The reviewer's later rounds get the diff since the tree it last reviewed, this round's test result and its previous findings; the full diff since the start is saved in the run folder as `review-diff-<round>.diff`, and the prompt names that file for the reviewer to read if it needs it. If the conversation turns out to be gone, the call has run in a new one with only that short prompt, so pairloop runs it once more there with the full prompt and the run log says so.

## review

| Key | Default | Meaning |
|---|---|---|
| `mode` | agent | `agent`: the reviewer reads files itself with its read-only tools, as before. `single_call`: the reviewer runs with every tool turned off and judges from the prompt, which saves the calls it would spend opening files. If the diff isn't enough, it may answer once per round with `{ "need_files": ["path", ...] }` instead of a verdict. pairloop reads those files under the same rules as the endpoint editor (tracked, or untracked and not ignored; never `.pairloop/`, never outside the repo or workspace member), adds a `## Files you asked for` section with each file shown and a `Not shown:` list that names every refused path and why, and asks again. A second `need_files` answer counts as a wrong format, like any other. The extra call is logged and priced like any other call. It only works with `claude-code` as the reviewer, the one preset that can turn tools off; for any other reviewer `pairloop doctor` says the mode behaves as `agent`. A plan with `difficulty: hard` always reviews in `agent` mode. |
| `fresh_final` | false | When a review that carried earlier history (a reviewer that continued its conversation, or one started from the planner's) would accept the change, a reviewer in a new conversation reviews it once more with the full prompt before the run accepts it. "Would accept" is judged after the findings' checks have run and the tests have had their say, as for any review: a must-fix whose check passes doesn't count, and an accept that failing tests overrule isn't reviewed again. The fresh verdict is the one acted on, after the same checks: its findings are saved as `findings-<round>-final.json` and take the round's place in `findings-<round>.json`, and the review it overruled is kept as `findings-<round>-chained.json`. The run log says `fresh final review`. A reviewer that chains carries on in the fresh review's conversation in later rounds. |
| `from_planner` | false | The first review of each plan starts from a copy of the planner's conversation, so the reviewer begins with what the planner read. It needs `claude-code` as both the planner and the reviewer (only claude can copy a conversation) and a planner that keeps its conversation (`sessions: chain`, or `session: chain` on the planner). Otherwise it is ignored, and `pairloop doctor` says why. A reviewer that chains carries on in that copy in later rounds. If the planner's conversation is gone, the review runs in a new one with the full prompt, the run log says so, and the planner's next call starts a new conversation too. |

`mode` is `agent` and the other two are off by default. With those defaults and `sessions: fresh`, the same steps run with the same flags as before. The prompts changed in two ways: the parts that stay the same from call to call come first, so a provider's prompt cache can reuse them, and the test result names the failing tests.

## Costs and prices

`auth` on a role says whether its calls cost cash (see [roles](#roles)). To turn tokens into dollars pairloop uses a price table that ships with it, dated 2026-12-12, and prices are list prices in US dollars per million tokens. A model on a local endpoint costs 0, unless you name it under `prices:` below: a model you name there is priced even on a local endpoint, for a local proxy in front of a paid API. A tool or model with no price, and no cost reported by the tool, shows as unpriced rather than free.

`prices:` adds or replaces a price by model id. Ids are matched in lower case, first the whole id, then the part after the last `/` (so `z-ai/GLM-5.3` finds `glm-5.3`). A cache rate you leave out is the `input` rate.

```yaml
prices:
  my-model:
    input: 3
    cache_write: 3.75
    cache_read: 0.30
    output: 15
```

## agents

Your own command agents. Each has a name, a `read_only` command and an `edit` command. See [agents.md](agents.md) for the placeholders.

```yaml
agents:
  my-tool:
    read_only: ["my-tool", "--ask", "{prompt_file}"]
    edit: ["my-tool", "--do", "{prompt_file}"]
```

A name here wins over a preset with the same name.
