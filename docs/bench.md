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

The versions of the hidden files at `hidden.from` are not in the tree while the loop runs; if a hidden path already existed at `base`, its older version is there. After the loop finishes and before the check, pairloop writes them into the tree exactly as they are at `hidden.from`, so the check can run them. A task with `base` alone and no `hidden` is only a worktree of that commit.

pairloop looks up every `base` and `hidden.from` before it takes the lock or makes anything. A name that isn't a commit, or a hidden path missing at `hidden.from`, stops bench with a message naming the task.

#### Why hidden files mean a cut-down clone

The agent can run git, and the fixing commit is in the repository's history. A worktree shares that history, so `git log --all` or `git show` would hand the agent the answer. A task with `hidden` therefore runs in a separate clone made from a bundle of `base` and its ancestors only. The clone has no later commits, no other branches and no remote.

The clone is made outside your repository, at `<system temp folder>/pairloop-bench-<your user id>/<bench-id>/wt-<n>`, so that `git -C ..` from inside it doesn't reach your repository's own history. That folder is created for you alone (mode 0700), so on a shared machine other users can't read the clones; if it exists and is a symlink or belongs to someone else, bench stops with a message instead of using it. The bench folder there holds a `.pairloop-bench-clone` marker with a hash of your repository's path, not the path itself. pairloop deletes only folders that carry that marker, and removes the clone when the run ends, including when the loop fails. A clone or temporary ref left by a killed bench is deleted at the start of the next one. The clone copies your `.pairloop/rules/` and uses your `user.name` and `user.email` (or pairloop's own when you have none). Tasks without `hidden` still run in a worktree under `.pairloop/bench/`.

This keeps the answer out of git's reach from where the agent runs. Bench is not a sandbox: an agent that knows your repository's absolute path could still read it from disk.

Tasks that name a real project's history often come from private code. Keep such task sets outside the public repository and pass their folder to `pairloop bench`.

## Reading the report

`report.md` has four sections, in this order: By arm, Pairs, By task and Errors. Pairs appears only when the bench has two or more arms, and Errors only when a run had one. `results.json` holds every result for your own scripts; it is written after each run, so a crash or Ctrl-C keeps what finished.

An arm is a `--config` or `--solo` file. In the report the arms keep the order you gave them: `--config` files first, then `--solo` files.

### By arm

| Column | Meaning |
| --- | --- |
| Passed | runs whose check exited 0, out of runs |
| Pass rate | passed divided by runs, with its 95% Wilson interval, as `80% (58–92%)`; the report says so under the tables |
| List per success | total list price divided by passes |
| Cash per success | total cash divided by passes |
| Median rounds | the middle value of the loop rounds each run took |
| Median seconds | the middle value of wall time per run, check included |
| Total list, Total cash | the sums the arm's runs reported |
| Escalations | calls the arm's runs made to the escalation agent, all runs added up; an arm that passes by escalating every time shows it here |
| Helper calls | how many times the agents called a helper model ([helper.md](helper.md)) |

The interval is the honest part of the pass rate. With few runs it is wide: 2 of 2 reads `100% (34–100%)`, which says very little. Two arms whose intervals overlap heavily haven't been told apart yet; add tasks or repeats before you pick one.

List price is what the tokens would cost at the published rates. Cash is what you were charged, which differs when a role runs on a subscription login and so costs no cash. Either shows "—" when no run reported it or when nothing passed. Calls that couldn't be priced, such as a model with no known rate, are named under the table and are left out of both totals, so the costs for that arm are a floor. If some runs of an arm report a cost and others don't, the total counts only the ones that did. Helper calls are priced like any other call.

Failed and errored runs count in the medians, with the rounds and seconds they used, so an arm that fails early pulls its medians down.

A run is blocked when a spend cap stopped it, or a tool's usage limit paused it, before it finished. Its check isn't run, because the tree is half done for a reason that says nothing about the arm. A blocked run is left out of Passed, the pass rate, the medians, cost per success and Pairs, and its reason is under Errors as `blocked: …`. What it spent stays in the totals. When any run is blocked, By arm gets a Blocked column with the count per arm. All arms count against the project's day ledger (`limits.day_usd` in each arm's config), so once the day cap is reached the remaining runs are blocked at once and cost nothing.

### Pairs

The first arm is the reference. For each other arm, Pairs lists the tasks it passed that the reference failed, and the tasks the reference passed that it failed:

```
- team passed 1 task solo-team failed: parse-duration
- solo-team passed 0 tasks team failed
```

A task counts as passed for an arm when more than half of its repeats passed. Tasks that one arm never ran are left out. This is a better read than two pass rates side by side, because it shows whether the arms win on the same tasks or on different ones.

## Reading the diffs blind

Every run's diff against its starting commit is saved at `.pairloop/bench/<bench-id>/diffs/<config>/<task>/<repeat>.diff`, and its path is in `results.json` as `diffFile`. The diff is taken after the loop and before hidden files are written in, so it holds only what the agent changed. Anything git ignores, and `.pairloop/`, is left out.

To judge the changes without knowing who wrote them, add `--export-diffs <dir>`:

```
pairloop bench examples/bench --config a.yaml --config b.yaml --export-diffs review
```

For each task, the diffs of the runs that passed are written to `review/<task>/A.diff`, `B.diff` and so on, in a shuffled order. `review/key.json` says which arm wrote each letter, as `{"tasks": {"<task>": {"A": "<arm>"}}}`. A passing run whose diff couldn't be read is left out of the folders and listed beside `tasks` under `missing`. Nothing else in the folder names an arm, not the file names, the folder names or the contents. Read the diffs first and open `key.json` afterwards. The folder must be new or empty, and bench stops before it starts if it isn't.

Each run's folder is kept at `.pairloop/bench/<bench-id>/runs/<config>/<task>/<repeat>/`, with the plan, reviews and logs.

## Stopping

Ctrl-C stops the current run, removes its worktree, writes the results so far and exits 1. The cut-short run is not counted as a result. A second Ctrl-C kills every agent at once.
