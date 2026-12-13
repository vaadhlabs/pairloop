# Worktree runs

A run works in its own git worktree, so you can keep editing your own files while it works and a run never refuses because of them. `pairloop init` writes `worktree.default: true` into a new config, so this is how runs start. To work in your own tree for one run, add `--here` (`pairloop run --here "<prompt>"` or `pairloop "<prompt>" --here`; `--no-worktree` does the same). A config from before 0.1.2 has no `worktree.default`, so it runs in place unless you pass `--worktree`; `pairloop doctor` says so once.

## What happens

pairloop adds a detached worktree at HEAD under `.pairloop/worktrees/<run-id>` and carries over what you see: your tracked changes (staged or not) and untracked files that aren't ignored. Ignored files are never copied. The run starts from HEAD plus your changes as they were at that moment. Your tree, index, HEAD and branches are not touched until you apply the result. Submodule commits and contents aren't carried.

The run folder stays in your project (`.pairloop/runs/<run-id>/`), so `status`, `resume` and the settings page see worktree runs like any other. Agents, tests, finding checks and snapshots all work in the worktree. `git.require_clean` doesn't apply, because your tree is left alone.

## Link and setup

A fresh worktree has no `node_modules` or build output, and none of your ignored files: a `.env`, local certificates or anything else `.gitignore` covers is not copied. Link what the tests need, or have setup make it. `init` links the dependency folders it finds that git ignores (`node_modules`, `.venv`, `venv`, `vendor`) and, when it sees a lockfile, writes a matching setup command into config.yaml as a comment (`npm ci`, `pnpm install --frozen-lockfile`, `uv sync`, `pip install -r requirements.txt`). It is left commented because setup runs for every worktree and is slow; linking is usually enough. Two folders are never linked, because they point back at your own code and a worktree's tests would run that instead of the run's changes: `node_modules` in a JS workspace (npm, yarn or pnpm workspaces, where it holds links to the project's own packages), and a `.venv` or `venv` holding an editable install of the project. For those `init` writes `setup` uncommented, with the install that matches the lockfile (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`, `uv sync`, or a new venv and `pip install -e .`), and for pytest a test command that uses the worktree's own environment. Two settings in `.pairloop/config.yaml` deal with all this:

- `worktree.link`: ignored folders to symlink from your project, for example `[node_modules]`. They are your own folders, not copies, so parallel runs share them and nothing in them is part of the run's result.
- `worktree.setup`: one shell command that runs in the worktree before planning, such as `npm run build`. A non-zero exit stops the run and shows the end of its output.

See [config.md](config.md#worktree) for the details.

## When a run ends

Whatever the state, pairloop writes `.pairloop/runs/<run-id>/result.patch` (the binary diff from the run's start to the worktree as it is) and keeps the worktree so you can look at it. `pairloop status <run>` shows both paths.

You can resume a worktree run while its worktree exists; the patch is written again when it ends.

## Apply

```
pairloop apply <run>
```

Applies the run's changes to your working tree with `git apply`. It writes files only; it never stages anything. On success it prints the files changed, removes the worktree and marks the run `applied`.

While the worktree is there, it is what gets applied: pairloop writes `result.patch` again from the worktree as it is now, so a round you brought back with `pairloop restore <run> <round>`, or an edit you made in the worktree yourself, is what lands. It says so when that differs from the patch written at the end of the run. If the worktree was deleted by hand, the saved patch applies as it is.

An empty patch prints "nothing to apply" and still removes the worktree. If HEAD moved since the run started, you get a warning and the apply goes ahead.

`apply` refuses a run that is still running, a run in your own tree, and a run already applied or discarded. It also waits its turn on your tree: while a run works in your own tree, or another apply is writing, it's refused with that run's id.

The run's snapshot refs (`refs/pairloop/<run-id>/*`) stay after an apply, so every round can still be recovered from git. To drop them:

```
git for-each-ref --format='delete %(refname)' refs/pairloop/<run-id>/ | git update-ref --stdin
```

## Conflicts

If you edited the same lines the run did, `git apply` refuses and pairloop changes nothing. It prints the command that merges with conflict markers instead:

```
git apply --3way .pairloop/runs/<run-id>/result.patch
```

That one stages what it merges and may leave markers, which is why pairloop doesn't run it for you.

## Discard

```
pairloop discard <run>
```

Removes the worktree and the run's snapshot refs (`refs/pairloop/<run-id>/*`, no others) and marks the run `discarded`. The run folder stays, with its plan, reviews and patch; the patch is written again first, so it holds the worktree as you dropped it. Fine when the worktree is already gone. Refused while the run is running.

## Workspace runs

A run started with `--workspace <file>` has one worktree per member repo and hands back one patch per member (`result-<member>.patch` in the run folder). The three commands take the same flag, which you can leave out when the folder you are in holds the only `.code-workspace` file and isn't itself in a git repo:

```
pairloop apply <run> --workspace <file>
pairloop apply <run> --only <member> --workspace <file>
pairloop discard <run> --workspace <file>
pairloop restore <run> <round> --workspace <file>
```

`apply` rebuilds each member's patch from its worktree and runs the same checks as a single repo (nothing under `.pairloop` or `.git`, no symlink out of the repo, `git apply --check`) against every member before it writes anything. It takes the run's lock and each member's own `.pairloop/lock`; if any member's lock is held, or any member's check fails, nothing is changed in any member, and the refusal names the member. A conflict prints that member's `git -C <repo> apply --3way <patch>` command. Only when every member passes does it apply them, one repo at a time, working trees only, never the index. Each member's worktree is removed as soon as its patch is in.

If a later member fails after an earlier one landed (a file changed between the check and the write), `apply` stops and says which members are in and which aren't. The run stays `accepted`, `status` shows the applied members, and running `apply` again does the rest. `--only <member>` applies just that member and leaves the others for later.

`discard` removes every member's worktree and the run's snapshot refs in every member repo. Members already applied stay applied. `restore` puts every member's worktree back to that round, and keeps what the trees held under one new label (`before-restore`) in every member; it is refused, naming the member, when a member's worktree is gone or already applied.

## Your test runner and kept worktrees

A kept worktree is a full copy of your project, tests included, under `.pairloop/worktrees/`. A test runner that scans dot-folders finds those copies and runs them too: your own `npm test` gets slower and fails on other runs' unfinished code, and so does `tests.command` in a run in your own tree, where the failure becomes a finding the implementer can't fix. Vitest does this with its default settings. Exclude `.pairloop` once:

- vitest, in `vitest.config.ts`: `exclude: [...configDefaults.exclude, ".pairloop/**"]` (import `configDefaults` from `vitest/config`)
- jest: `testPathIgnorePatterns: ["/node_modules/", "/.pairloop/"]` (the first entry is jest's default, which your list replaces)
- pytest skips dot-folders unless your config sets `norecursedirs`; if it does, add `.pairloop` to it, as in `norecursedirs = .pairloop build`

A run in your own tree and `pairloop doctor` both warn when `tests.command` is set and kept worktrees exist. Applying or discarding a run removes its worktree.

## Parallel runs

Worktree runs can run beside each other and beside one run in your own tree, up to `parallel.max` (default 2). Each one holds its own lock in `.pairloop/locks/<run-id>`; one more than `parallel.max` is refused with the ids of the runs in the way. Runs in your own tree still go one at a time.

## Queue

```
pairloop queue add "add a health check endpoint"
pairloop queue add -f prompt.md
pairloop queue list
pairloop queue remove <id>
pairloop queue work
```

`queue add` puts a prompt in `.pairloop/queue/`, one file per item. `queue list` shows waiting and running items, oldest first. `queue remove` takes out a waiting item; a running one leaves the queue by itself when its run ends.

`queue work` starts the oldest waiting prompts as worktree runs, up to `parallel.max` at a time, all in one process, and returns when nothing is waiting and nothing runs. Prompts added while it works are picked up too. Each run's lines start with the last four characters of its run id, such as `[3f2a]`, so you can tell them apart; at the end you get one line per run and a tally. Every run ends like any other worktree run, with a patch and a kept worktree, so you apply or discard each one yourself. Each run starts from your tree as it is when the worker starts that run, not when you queued it, so a half-finished edit of yours becomes part of its starting point. An item leaves the queue once its run has started, whatever the outcome; one that couldn't start (a failing `worktree.setup`, say) stays queued and is tried again by the next `queue work`.

The exit code is 0 when every run was accepted, 3 when any stopped for you, and 1 when any failed or you stopped the worker. Only one worker runs per repository (`.pairloop/queue/worker.lock`); a second one is refused. If worktree runs started elsewhere fill `parallel.max`, the worker waits for a free slot and looks again every few seconds; until a prompt gets a slot it stays `waiting`, so you can still remove it.

When a run pauses because a tool's plan hit its usage limit, the worker starts no new prompt until the limit resets. It waits until the time the tool gave, or 30 minutes when the tool didn't say. Runs already going carry on meanwhile, and a run that pauses while the worker waits shares the same wait. Then it resumes the paused runs before it takes any new prompt. After three such pauses in a row with no run finishing in between, the worker starts nothing more, lets its runs end and stops with `queue: stopped after three usage-limit pauses in a row; the paused runs are listed in pairloop runs`. A paused run counts toward exit code 3, and `pairloop resume <run>` carries it on by hand. Only the worker that saw a run pause resumes it. Runs left paused by a worker that stopped are listed in `pairloop runs`, and the next `queue work` doesn't pick them up, so resume them by hand.

With `limits.day_usd` set, the worker checks today's spend before it starts or resumes a run. Once the day cap is reached it starts nothing more, says `queue: stopped: today's spend cap is reached ($50.10 of the $50.00 day cap); raise limits.day_usd or run the queue tomorrow`, lets the runs going end, and exits 3. Every prompt that hadn't started stays waiting.

Ctrl-C stops the worker from starting anything new and cuts its runs short. They end `interrupted`, keep their worktrees and can be resumed with `pairloop resume <run>`; nothing goes back in the queue, and prompts that hadn't started stay where they were. A second Ctrl-C quits at once and leaves things the same way.

### Local models

`parallel.max` defaults to 2 because parallel runs share one machine. Two runs against the same local model server mean two prompts loaded at once: more memory, and each answer slower. If your models run locally, keep `parallel.max` at 1 or 2 and raise it only when the server has room; for hosted models the limit is mostly about your rate limits and bill.
