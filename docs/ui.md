# Settings page

```
pairloop ui
```

This starts a small web server on your machine and opens the page in your browser. `--no-open` prints the address and does not open it. `--port <n>` picks the port; the default is any free one.

The page edits the same files the command line reads, so a team can still review changes in git. Saving checks the config against the same rules as `loadConfig` and shows errors next to the field. Comments in `config.yaml` are kept.

## Sections

Roles. One row per role with its tool, model and a status: Ready, Not checked, Check (amber: the tool was found but something, such as its sign-in, couldn't be checked), or what is wrong, such as "aider not found", "no answer from localhost:11434" or "OPENAI_API_KEY not set". Notes that `pairloop doctor` prints as warnings, such as a model setting the tool ignores, are listed under the row after a check. When a tool is installed but signed out (Claude Code, cursor-agent), its row says so and offers Sign in, which opens a terminal window running the tool's own sign-in command (`claude auth login`, `cursor-agent login`). Signing in happens in that window, never on the page; press Check again when you're done. Copy command copies the same command for when no terminal can be opened (on Linux it tries x-terminal-emulator, gnome-terminal, konsole and xterm). On macOS the first time asks you to allow control of Terminal. "Find tools again" runs detection again, which finds a local model server on any port. "Check all" runs the same checks as `pairloop doctor`. Detection only counts a server whose `/v1/models` answer has a `data` list.

Model is always a dropdown, so you pick a model instead of typing an id you'd have to look up. For a tool, the first choice is Tool's default, which leaves `model:` out of the config; an endpoint has no default, so it starts at Choose a model. Then come the models the tool or endpoint offers, shown as `label (id)` (`Sonnet (latest) (sonnet)`): Claude Code's from a list built into pairloop, cursor-agent's from `cursor-agent --list-models`, an endpoint's from its `/models`. The key and any saved password go only to the address they were saved for: an endpoint or key variable you have changed but not saved is asked without them, and the dropdown says "save this role to list models with your key". A model in your config that isn't in the list stays selected and reads `<id> (not in the list)`. Other… opens a box for any id. While the list loads the dropdown says Loading models…. When a list can't be had, the box stays open and the reason is shown under the dropdown, for example "couldn't list cursor-agent's models: cursor-agent isn't on PATH"; tools with no known way to list their models (codex, for now) say that instead. Lists are kept for 24 hours; Refresh asks again. `pairloop models` prints the same lists.

Rules. The shared file and one tab per role, each a text editor with a token count against `rules.max_tokens`. "Reset to starter" asks first.

Loop. Fix rounds, difficulty gate, verify findings, max must-fix, test command and timeout, and the check allow list. Under "Worktrees and parallel runs": run in a worktree by default (`worktree.default`), a setup command for each new worktree (`worktree.setup`), folders to link in from the project such as `node_modules` (`worktree.link`, one per line), and how many worktree runs go at once (`parallel.max`, 1 to 8).

Queue. A box to add a prompt (up to 20,000 characters, the same checks as `pairloop queue add`) and the list of items, oldest first, each waiting or running. A running item shows its run. Remove works on waiting items only. "Start working" runs `pairloop queue work` in the background, with the same pairloop that serves the page, in your project; its output goes to `.pairloop/queue/worker.log`. The button is off while a worker is running, since there is one worker per repo. The worker starts queued prompts as worktree runs, up to `parallel.max` at a time, and stops when the queue is empty. The list refreshes every few seconds while the section is open.

Runs. Recent runs with state, rounds and verdict; a run that used a worktree is marked. A worktree run that is over and not yet settled has Apply and Discard, in the list and when opened. Apply puts its result in your working tree (never the index) and removes the worktree; if the patch doesn't apply cleanly, nothing changes and the page shows the `git apply --3way` command to run yourself. Discard deletes the worktree and the run's snapshot refs; the run folder stays. Both ask first and print the same words as `pairloop apply` and `pairloop discard`. Opening one shows the prompt, the plan, each round and the test output, with a restore button for every snapshot: "Restore round 2" for a round, "Restore start" or "Restore before-restore" for the others. It asks first, and the tree it replaces is kept as a before-restore snapshot.

## A workspace

```
pairloop ui --workspace site.code-workspace
```

Opened for a workspace, the page edits the workspace's files in `.pairloop/ws-<name>/` instead of a repo's. You can leave `--workspace` out when the folder you are in holds only that one `.code-workspace` file and isn't in a git repo. See [workspaces.md](workspaces.md).

Members. Comes first in a workspace. Each member repo with its path, its branch, whether it is clean or has changes, and its test command. Folders the workspace lists that aren't git repos are under "Skipped folders", with the reason.

Roles and Loop. Edit the workspace's `config.yaml`. Loop has a test command box per member in place of the single one: an empty box uses the command in that member's own `.pairloop/config.yaml`, and a filled one is saved as `tests.members.<name>`. A workspace run always uses worktrees, so there is no "run in a worktree by default" switch.

Rules. One tab per level: Personal, Workspace, and one per member. Each level has the shared file and a file per role, with the token count against `rules.max_tokens`. The page says which folder each level is saved in.

- Personal saves to your own rules folder (`PAIRLOOP_CONFIG_DIR/rules` when that is set) and makes the folder if it is missing, readable only by you. A file there that is a link (from a dotfiles setup, say) is written through the link, so the link stays.
- Workspace saves to `.pairloop/ws-<name>/rules/`, with the same rule as a member's: nothing is written or shown through a link that leads out of `.pairloop/ws-<name>/`.
- A member's tab saves to that repo's `.pairloop/rules/`, and only while the repo is there. When the save makes the repo's `.pairloop/`, it also writes the `.pairloop/.gitignore` that `init` writes, which ignores run state only; the rules are there to commit. Nothing is written through a link that leads out of the repo, and the page doesn't show the text of such a file; the skipped file is named above the editor instead, the same way a run skips it.

Queue. The same as for a repo, with the items in `.pairloop/ws-<name>/queue/`. Start working runs `pairloop --workspace <file> queue work`; there is one worker per workspace.

Runs. A workspace run's detail lists its members, each with the files it changed (from its worktree, while there is one) or marked applied. Apply puts every member's patch in its repo, Apply `<member>` puts in just that one and leaves the run open for the rest, and Discard drops the run's worktrees in every member. Each asks first.

## Safety

- The server listens on 127.0.0.1 only.
- Every request must carry a random token that is in the address `pairloop ui` prints. Requests with another `Host` header are refused.
- It never shows a key. It shows whether the named variable is set. A user name and password inside an endpoint address show as `***` in status messages and in the endpoint field; the page never receives them. Saving with the field unchanged keeps the stored address; an edited address is saved as typed.
- Queue, Apply, Discard, Start working and saving rules are POST, PUT or DELETE requests and pass the same token, Host and Origin checks. The worker is started with an argument list, never through a shell.
- It stops when you press Ctrl-C or after 30 minutes with no request.

The page doesn't start a run directly. Start runs from your editor or the command line, or queue them here and press Start working.
