# Bench

`pairloop bench` runs a set of small tasks under each config you give it and tells you which setup earns its cost.

```
pairloop bench examples/bench --config cheap.yaml --config strong.yaml --repeat 3
```

## What it does

For every task, config and repeat, pairloop makes a throwaway git worktree of the last commit under `.pairloop/bench/<bench-id>/wt-<n>`, writes the config there as `.pairloop/config.yaml` (your rules are copied in), runs the loop on the task's prompt, runs the task's check, records the result and removes the worktree. Runs go one at a time, and the repository lock is held for the whole bench, so a run or another bench can't start meanwhile.

Bench tests the last commit unless a task names its own `base` (see below). Uncommitted changes are not included, and pairloop says so before it starts. If a config has `git.require_clean` on (the default) and your tree has uncommitted changes, bench refuses, as a run does. Your working tree, index and branches are never touched, and `.pairloop/bench/` is added to `.git/info/exclude` so its output stays out of `git status`.

The worktree is checked out from HEAD only. Anything git ignores or doesn't track is not in it: `.env` files, `node_modules`, `.venv`, build output, generated files. A task's `check`, and the project's `tests.command` in each config, must install or build whatever they need first, or every run fails the same way under every config and the report blames the configs. For a Node project:

```yaml
check: npm ci && npm run build && npm test
```

The same goes for a Python project (`python -m venv .venv && .venv/bin/pip install -e . && .venv/bin/pytest`). If `tests.command` also needs the setup, put it there too, since the loop runs it before your check does. Anything slow and shared is worth caching outside the repository, because each run starts from a bare checkout.

A config is named after its file without the extension (`cheap.yaml` is `cheap`). Two configs with the same name are refused.

## Solo baseline

`--solo <file>` adds an arm that skips the loop. It takes the config's implementer, loads the same rules and applies the same role timeout and model as a build, and runs it once on the task prompt. There is no planner, no reviewer, no tests and no fix rounds, so the arm shows what one agent does alone. Its check runs afterwards like any other, and its cost counts from the one implementer step.

```
pairloop bench examples/bench --config team.yaml --solo team.yaml
```

A solo arm is named `solo-` plus the file's name without the extension, so the line above reports `team` and `solo-team` side by side. Give it the same file as a loop arm to compare a loop against its own implementer. A solo arm may not share a name with a `--config` arm, and a bench with only `--solo` arms is allowed. Solo runs have zero rounds in the report.

## Task folders

The tasks folder holds one subfolder per task. A subfolder needs a `task.yaml`; folders without one are skipped.

```yaml
prompt: |
  Create sum.js that exports a function sum(numbers) returning the total of an array.
check: node -e "const s=require('./sum.js');process.exit(s([1,2,3])===6?0:1)"
timeout_s: 300
```

- `prompt` is what the planner is asked to build.
- `check` is one shell command, run in the worktree after the loop. Exit code 0 means the task is done. It is the only judge of success: the loop's own verdict does not count. Write it so it works on every platform you care about; `node -e` is a good default.
- `timeout_s` is optional (default 900) and limits the check.

`examples/bench/` has two tiny tasks to start from.

### Starting from a past commit

A task can start from an older commit instead of HEAD, and can keep back the files that judge it:

```yaml
prompt: |
  Make parseDuration accept "1h30m".
check: npm ci && npm test
base: 3f9c2ab
hidden:
  from: 8d41e07
  paths:
    - test/duration.test.js
```

- `base` is a commit, tag or branch. The run starts from that commit. It is optional; without it the run starts from HEAD.
- `hidden.from` is the commit that holds the files to hold back, usually the one that fixed the problem. `hidden.paths` lists them, relative to the repository root. Paths may not be absolute or contain `..`, and each must be a file at `hidden.from`. A task with `hidden` must also have a `base`, and `hidden.from` must not be `base` or one of its ancestors; otherwise the hidden files would be in the history the agent can read, and bench refuses the task.

The hidden files are not in the tree while the loop runs. After the loop finishes and before the check, pairloop writes them into the tree exactly as they are at `hidden.from`, so the check can run them. A task with `base` alone and no `hidden` is only a worktree of that commit.

pairloop looks up every `base` and `hidden.from` before it takes the lock or makes anything. A name that isn't a commit, or a hidden path missing at `hidden.from`, stops bench with a message naming the task.

#### Why hidden files mean a cut-down clone

The agent can run git, and the fixing commit is in the repository's history. A worktree shares that history, so `git log --all` or `git show` would hand the agent the answer. A task with `hidden` therefore runs in a separate clone made from a bundle of `base` and its ancestors only. The clone has no later commits, no other branches and no remote.

The clone is made outside your repository, at `<system temp folder>/pairloop-bench/<bench-id>/wt-<n>`, so that `git -C ..` from inside it doesn't reach your repository's own history. The bench folder there holds a `.pairloop-bench-clone` marker with a hash of your repository's path, not the path itself. pairloop deletes only folders that carry that marker, and removes the clone when the run ends, including when the loop fails. A clone or temporary ref left by a killed bench is deleted at the start of the next one. The clone copies your `.pairloop/rules/` and uses your `user.name` and `user.email` (or pairloop's own when you have none). Tasks without `hidden` still run in a worktree under `.pairloop/bench/`.

This keeps the answer out of git's reach from where the agent runs. Bench is not a sandbox: an agent that knows your repository's absolute path could still read it from disk.

Tasks that name a real project's history often come from private code. Keep such task sets outside the public repository and pass their folder to `pairloop bench`.

## Reading the report

`report.md` has a table per config, then a table per task, then any errors. `results.json` holds every result for your own scripts; it is written after each run, so a crash or Ctrl-C keeps what finished.

| Column | Meaning |
| --- | --- |
| Passed | runs whose check exited 0, out of runs |
| Pass rate | passed divided by runs |
| Median rounds | the middle value of the loop rounds each run took |
| Median seconds | the middle value of wall time per run, check included |
| Total cost | the sum of costs the tools reported |
| Cost per success | total cost divided by passes |
| Helper calls | how many times the agents called a helper model (see below) |

Cost per success is "—" when no run reported a cost or when nothing passed. Only claude-code reports cost today, so a config built on other tools shows "—" for cost. The pass rate and rounds still compare across configs; cost comparisons only mean something between configs that all report it. If some runs of a config report cost and others don't, the total counts only the ones that did.

Failed and errored runs count in the medians, with the rounds and seconds they used, so a config that fails early pulls its medians down.

Helper calls are not priced. Helper mode ([helper.md](helper.md)) sends the agent's reading and searching to a cheaper model, and bench counts those calls from each run's log but doesn't know what they cost. A config that used a helper has "(excludes helper)" next to its costs, in the report and in `results.json`, whose per-run results and per-config `summary` both carry `helperCalls`. Compare cost per success across configs with that in mind: a config with a hosted helper is cheaper in this table than it is on your bill.

Each run's folder is kept at `.pairloop/bench/<bench-id>/runs/<config>/<task>/<repeat>/`, with the plan, reviews and logs.

## Stopping

Ctrl-C stops the current run, removes its worktree, writes the results so far and exits 1. The cut-short run is not counted as a result. A second Ctrl-C kills every agent at once.
