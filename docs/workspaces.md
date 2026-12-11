# Workspaces

Some products live in more than one repo: a website and its CMS, a frontend and its infrastructure code. A task in one usually needs the other in view, and the edits may land in either or both. A workspace lets one run see and edit several repos, and hands back one patch per repo for you to apply or discard.

## What a workspace is

A workspace is a `.code-workspace` file, the one Cursor, VS Code and Windsurf open. pairloop reads its `folders` list and ignores the rest (`settings`, extensions and so on). Comments and trailing commas are fine, as editors write them.

```json
{
  "folders": [
    { "path": "website" },
    { "path": "strapi", "name": "cms" }
  ]
}
```

- Each `path` is read relative to the file's folder; absolute paths and `~` work too.
- A member's name is its `name` when that is a plain name (letters, digits, `.`, `_` and `-`), or else the folder's name. pairloop uses it as a folder name and at the start of every path, so a display label like `Website (Next.js)` is shown as the folder's name, with a note. If the folder's name isn't plain either (`my app`), the workspace is refused until the entry gets a plain `name`. Two members whose names differ only in case are refused; give one a `name`.
- Every member must be the top level of a git repo. A folder that isn't (a notes folder, say) is skipped with one line naming it, and the rest of the workspace runs.
- A folder with a `uri` instead of a `path` is a remote folder, and the workspace is refused. So is a workspace with no git repo left.

pairloop keeps its files for the workspace in `.pairloop/ws-<name>/` next to the file, where `<name>` is the file name without `.code-workspace`: `config.yaml`, `rules/`, `runs/`, `worktrees/`, `locks/` and `queue/`. Two workspace files in one folder each get their own. `init --workspace` writes `.pairloop/.gitignore` beside the file, which ignores each workspace's run state (`ws-*/runs/`, `ws-*/locks/`, `ws-*/worktrees/`, `ws-*/queue/`). If that folder is inside a git repo, commit the workspace's `config.yaml` and `rules/` there to share them; that repo's own `.gitignore` is left alone.

## Making one

With an editor, save a workspace from it (File, Save Workspace As in VS Code and Cursor) and then write pairloop's starter config and rules for it:

```
pairloop init --workspace site.code-workspace
```

Without an editor, list the repos:

```
pairloop workspace new site ../website ../strapi
```

This writes `site.code-workspace` in the current folder, with paths stored relative to it, and the starter config and rules in `.pairloop/ws-site/`. It refuses to overwrite a file that exists. The result is an ordinary workspace file that any of those editors can open later. Neither command writes anything inside the member repos.

`pairloop workspace show [file]` lists the members, each repo's branch and whether it is clean, and where each level of rules comes from.

## Choosing a workspace

Every command that works in a workspace takes `--workspace <file>`: `run`, `status`, `resume`, `restore`, `apply`, `discard`, `queue`, `ui`, `doctor` and `init`. Except for `init`, you can leave it out when the folder you are in isn't inside a git repo and holds exactly one `.code-workspace` file; pairloop then uses that one and says so in one line. In any other case pairloop works in the repo you are in, as before. Every command pairloop prints for a workspace run (resume, restore, apply, discard) carries the `--workspace` it needs, so it works pasted from any folder.

The state folder goes by the file's name. If you rename or move the `.code-workspace` file, its runs stay with the old name: rename the file back to apply or discard them.

```
pairloop run --workspace site.code-workspace "show the new pricing fields on the plans page"
```

The MCP tools `pairloop_run`, `pairloop_status` and `pairloop_resume` take a `workspace` argument with the file's path. Without it, a server started in such a folder picks the file the same way, and each result starts with a line naming it.

## Three levels of rules

A role's rules come from three places, in this order:

1. Personal: your own folder (`~/.config/pairloop/rules/`, or `PAIRLOOP_CONFIG_DIR`). Every run on this machine, workspace or not.
2. Workspace: `.pairloop/ws-<name>/rules/`. What the product is, how its repos connect, house rules. A file or folder here that is a link leading out of `.pairloop/ws-<name>/` is skipped with a warning.
3. Repo: each member's own `.pairloop/rules/`, under a heading with the member's name, in folder order.

Each level holds `shared.md` and one file per role, as in a single repo. `rules.max_tokens` from the workspace config applies to all of them together; over it, the run still starts and warns at each agent step, naming the largest level. See [rules.md](rules.md).

## Config

Roles, `loop`, `verify`, `parallel` and the `worktree` defaults come from `.pairloop/ws-<name>/config.yaml`. Each member is tested with its own `tests.command` from its own `.pairloop/config.yaml`. To set or override one in the workspace, use `tests.members.<name>`; per-member `link` and `setup` go under `worktree.members.<name>`. A member with no test command is skipped for tests, and the run says so. See [config.md](config.md#workspace-config).

`pairloop doctor --workspace <file>` checks the roles once, then prints each member's path, branch, whether it is clean, and its test command (or that it has none, and why), and the skipped folders.

## How a run works

A workspace run always works in worktrees. At the start pairloop makes a worktree of each member's HEAD, carrying your uncommitted changes, in `.pairloop/ws-<name>/worktrees/<run>/<member>/`. That folder holds the member worktrees and nothing else, and it is where every agent works. Your own trees, indexes and branches are not touched until you apply.

- Paths in plans, findings and edits start with the member's name, such as `cms/src/api/plan.ts`.
- Snapshots are taken per member, as git refs in each member repo, so restore works per repo.
- Tests run in each member that has a test command. The counts add up, and the run's tests fail if any member's do. The reviewer sees the output grouped by member.
- A reviewer's check runs in the member its file path names. A plan's acceptance check starts with `<member>:` to say which repo it belongs to (`cms: npm test`). pairloop doesn't run acceptance checks, in a workspace or a single repo: they are for the reviewer.
- The reviewer sees one diff per member, under the member's name.
- No agent may commit or switch branches in any member.

At the end the run folder holds one `result-<member>.patch` for each member that changed.

`parallel.max` is counted per workspace and per repo separately: a workspace's runs hold their locks in `.pairloop/ws-<name>/locks/`, so they don't count against a member repo's own worktree runs, and those don't count against the workspace.

## Apply and discard

```
pairloop apply <run> --workspace site.code-workspace
pairloop apply <run> --only cms --workspace site.code-workspace
pairloop discard <run> --workspace site.code-workspace
```

`apply` checks every member's patch against its repo first and changes nothing anywhere if one fails, naming that member. Then it applies them one repo at a time, to working trees only. `--only <member>` applies one member and leaves the rest for later. `discard` removes every member's worktree and the run's snapshots. Details are in [worktrees.md](worktrees.md#workspace-runs).

## Queue, settings page and MCP

The queue works the same way, with its items in `.pairloop/ws-<name>/queue/`: `pairloop queue add --workspace <file> "..."`, then `queue work --workspace <file>`. One worker runs per workspace.

`pairloop ui --workspace <file>` opens the settings page for the workspace. Roles and Loop edit the workspace's config, with a test command box per member. Rules has a tab for Personal, Workspace and each member. Members lists each repo with its path, branch, whether it is clean and its test command, and the folders that were skipped. A workspace run's detail lists its members with the files each changed, and offers Apply for the whole run, Apply for one member, and Discard. See [ui.md](ui.md).

## Keeping agents to the workspace

pairloop is not a sandbox. Claude Code, Cursor, Codex and the other tools run with your own permissions, in a workspace run as in a single-repo run, and any of them can read outside its working folder if it decides to. What pairloop does is narrower, and this section says where each piece stops.

**What pairloop itself does.** The agents' working folder holds only the member repos' worktrees. pairloop never reads, lists, copies, links or puts in a prompt a file from outside the member repos and the workspace's own `.pairloop/ws-<name>/` folder. The endpoint editor and the helper refuse paths outside the members the same way they refuse ignored files in a single-repo run.

**What is enforced for claude-code.** In a workspace run pairloop changes the flags it passes to `claude`:

- Read-only roles (planner, reviewer) get `--allowedTools` with `Read(//<folder>/**)` rules for the working folder and nothing else, in place of the plain `Read,Grep,Glob` a single-repo run uses. Edits and Bash stay denied through `--disallowedTools`, as before.
- Edit roles keep `--permission-mode acceptEdits` and get the same `Read(...)` rules as an allow list. Nothing is widened.
- A member tree can link folders in from your repo (`node_modules`, for example, from `worktree.link`). Claude Code only honours an allow rule when both the requested path and the file it resolves to match, so pairloop adds a rule for the real location of each folder it linked itself, and only those. A symlink that came with the repo is never followed, so a committed `docs -> ~` gets no rule. A link to a file gets none either, and a link whose target is `/`, your home folder or a folder holding the working folder is refused with a warning; reads through it fail.
- pairloop never passes `--add-dir`.

Claude Code's permissions page says it applies `Read` deny rules to Grep and Glob on a best-effort basis; it says nothing of allow rules, and `Grep(...)` and `Glob(...)` path rules match nothing, so pairloop uses neither. Grep and Glob inside the working folder need no approval. Anything outside the rules is not pre-approved, and a `claude -p` run has nobody to ask, so the call is refused. Whether Grep and Glob are pre-approved inside a linked folder is not promised.

This is an allow list, not a deny list: it keeps pairloop from pre-approving reads outside the workspace. It does not override your own Claude Code settings. An allow rule in `~/.claude/settings.json` or the repo's `.claude/settings*.json`, or `bypassPermissions` set there, still applies. Edit roles can also run Bash, which Claude Code does not confine to the rules above. A folder name with parentheses, commas, `*`, `?`, brackets (or a backslash on macOS and Linux) in it can't be written into a rule safely, so pairloop leaves that folder out and prints one warning naming it; reads through it are refused (the working folder itself stays readable, since reads there need no approval). On Windows a drive path is written the way Claude Code matches it (`C:\Users\a` as `//c/Users/a`); a UNC path gets no rule.

Rule syntax: Claude Code's permissions page, https://code.claude.com/docs/en/permissions.md ("Read and Edit"). The rules were checked against the documentation and `claude --help`, not by running a prompt.

**What is not scoped.** Every other preset (codex, cursor-agent, gemini and the rest, and any custom command) gets no read rules in a workspace run. pairloop passes whatever deny or sandbox flags the tool offers where it has them, as in a single-repo run, and no more.

**Tools in a folder that isn't a repo.** The working folder holds the member worktrees but is not a git repo itself. Claude Code and aider (with `--no-git`) have been checked there. codex gets `--skip-git-repo-check` in a workspace run, taken from its documentation and not yet run here. The other presets haven't been checked; `pairloop doctor --workspace` lists the ones your roles use. If one refuses to start outside a repo, its step fails with the tool's own error.

**Keep secrets out of folders that hold workspaces.** A workspace file often sits in a folder next to other projects, key files and `.env` files. Nothing here stops an agent that decides to look. Put such files elsewhere, or in a folder that is not the working folder's parent, and prefer environment variables for keys.
