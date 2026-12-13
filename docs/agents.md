# Agents and endpoints

A role is filled by an agent or by an endpoint.

An agent is a program that reads and edits files and runs commands on its own. pairloop starts it in the project folder with a prompt and waits for it to exit. An endpoint is a model behind an HTTP API. It only returns text, so pairloop gives it hands (see below).

## Presets

These names work in `agent:` with no further setup.

| Name | Program | Read-only | Flags checked on this machine | Version checked |
|---|---|---|---|---|
| `claude-code` | `claude` | yes | yes | 2.1.148 |
| `cursor-agent` | `cursor-agent` | yes, with `--mode plan` | yes | 2026.04.17-787b533 |
| `codex` | `codex` | yes, with `--sandbox read-only` | no | not checked |
| `grok` | `grok` | no | no | not checked |
| `gemini` | `gemini` | no | no | not checked |
| `agy` | `agy` | no | no | not checked |
| `aider` | `aider` | no | no | not checked |
| `opencode` | `opencode` | no | no | not checked |

"Checked" means the flags the preset uses were found in `<program> --help` for that version. It does not mean a full run was tried. The presets marked not checked were written from the tools' documentation. If one fails on your version, set `extra_args` on the role, or define the tool as your own agent (below), and tell us which flag changed.

`agy` is Antigravity CLI, which replaced Gemini CLI on 2026-06-18. It only works with credentials cached from an earlier interactive login. When it can't get approval for a step it denies that step and still exits 0, so a run can look finished when nothing happened. That is why pairloop's no-output and no-change checks matter for it: a step with no answer or no changed files fails, whatever the exit code says.

To see which model ids a tool takes, run `pairloop models <role>`, or pick one on the settings page. claude-code's list is built in (`opus`, `sonnet` and `haiku`, each the latest of its family); cursor-agent's comes from `cursor-agent --list-models`. pairloop doesn't know how to list codex's, grok's, gemini's, aider's or opencode's models yet, so for those you type the id or leave `model:` out for the tool's default.

agy has no model option, so a role's `model:` is ignored with it. `pairloop doctor` prints a warning for that. agy also has no approval flag in the argv pairloop uses. When it can't get approval for an edit it refuses the edit and still exits 0. So an agy implementer or escalation role may never edit anything, and doctor warns about that too. If your agy has an approval setting, add its flag under `extra_args` on the role:

```yaml
roles:
  implementer: { agent: agy, extra_args: ["<approval flag from agy --help>"] }
```

Real-tool smoke run: `tests/e2e/smoke.test.ts` runs a whole loop against whatever tools are installed. It only runs when `PAIRLOOP_E2E=1` is set, because it uses paid tools. Results of that run are not recorded here yet.

### Running on an API key

Set `auth: api_key` and `api_key_env: <VARIABLE>` on a role and pairloop reads the key from that variable and passes it to the tool in the tool's own environment variable: `ANTHROPIC_API_KEY` for claude-code, `CURSOR_API_KEY` for cursor-agent. The key is never on the command line and is hidden from the logs. If the variable is empty the run stops before any agent runs and says which one. Only claude-code, cursor-agent and endpoints can take a key this way. Any other tool would still run on its own sign-in, so a config that sets `auth: api_key` on one is refused.

claude-code on an API key also gets `--bare`. With `--bare` claude doesn't load your plugins, hooks, MCP servers or memory, so an unattended run behaves the same on any machine. It also stops finding the project's CLAUDE.md by itself, so pairloop adds `--add-dir` naming the folder the agent runs in (the worktree, or the workspace folder), and the repo's CLAUDE.md is read from there. With `auth: login` nothing changes.

The queue worker and `bench` start runs nobody watches. They print a line for each role still on a login, and `unattended.require_api_key: true` in the config makes them refuse instead (see [config.md](config.md)). `pairloop doctor` prints how each role is paid: your login (a seat), an API key (cash), or an endpoint (cash, or free on this machine).

### On Windows

npm installs these tools as `.cmd` files, and Windows can't pass an argument with a line break to one of those. So on Windows a tool that normally gets the prompt as an argument (`cursor-agent`, `grok`, `gemini`, `agy`, `opencode`, and `{prompt}` in your own agent) gets one line instead: "Read the task in <path> and do it.", where the file holds the rules and the prompt. `claude-code` gets its rules through `--append-system-prompt-file` rather than `--append-system-prompt`. `codex` and `aider` work the same as elsewhere. On macOS and Linux nothing changes.

## Read-only roles

`claude-code` uses its own sign-in (`claude auth login`) by default. With `auth: api_key` it uses the key in the variable `api_key_env` names (see Running on an API key above); an `ANTHROPIC_API_KEY` that is merely set in your environment may be billed instead of your login, which `doctor` warns about. `pairloop doctor` checks sign-in for `claude-code` and `cursor-agent`; if the check itself can't run or says nothing, doctor prints `warn ... could not check sign-in` and the exit code is unaffected.

The planner and reviewer must not edit files. A preset that cannot run read-only is refused in those two roles when the config loads: `grok`, `gemini`, `agy`, `aider` and `opencode` are fine as implementer or escalation, but not as planner or reviewer. Pick `claude-code`, `cursor-agent`, `codex`, an endpoint, or your own agent with a `read_only` command.

Only `claude-code` can use a `helper:` today (it takes `--mcp-config`); see [helper.md](helper.md).

## Your own agent

Describe any command line tool in the `agents:` section.

```yaml
agents:
  my-tool:
    read_only: ["my-tool", "--ask", "{prompt_file}"]
    edit: ["my-tool", "--do", "{prompt_file}", "--model", "{model}"]
roles:
  implementer: { agent: my-tool, model: small-1 }
```

The first element is the program. pairloop starts it directly with those arguments, never through a shell. Placeholders:

| Placeholder | Becomes |
|---|---|
| `{prompt_file}` | Path of the file that holds the prompt. |
| `{prompt}` | The prompt text itself (on Windows, a one-line pointer to the prompt file). |
| `{system_file}` | Path of a file with the role's rules. |
| `{output_file}` | Path where the tool should write its answer. With it, the prompt names that path; without it, the prompt asks for the answer as the reply. |
| `{model}` | The role's `model`. |
| `{endpoint}` | The role's `endpoint`, with any user name and password cut out. |

If a placeholder has no value, that argument is dropped along with the flag before it. If the command has no `{system_file}`, the rules are put at the top of the prompt file instead. For a read-only step with no `{output_file}`, whatever the tool prints becomes the answer.

## Endpoints

```yaml
roles:
  implementer: { endpoint: "http://localhost:11434/v1", model: qwen3-coder, api_key_env: null }
```

With no `agent`, pairloop calls the endpoint itself: `/chat/completions` for `api: openai` (the default) or `/messages` for `api: anthropic`. For a hosted endpoint, set `api_key_env` to the name of the variable that holds the key.

For a read-only role pairloop sends the context and reads back the reply. A planner endpoint also gets the project's file list (tracked and untracked files that git doesn't ignore, up to 2,000 of them), since it can't look around for itself.

For an edit role the model cannot run anything, so it answers in blocks that pairloop applies. To change a file that exists, it sends only the lines that change:

```
=== EDIT: src/server.ts ===
<<<<<<< SEARCH
app.get("/", home);
app.listen(port);
=======
app.get("/", home);
app.get("/health", health);
app.listen(port);
>>>>>>> REPLACE
=== END EDIT ===
```

One EDIT block can hold several SEARCH/REPLACE pairs, applied in order, each against the file as the pairs before it left it, and an empty REPLACE deletes the lines. The three lines that mark a pair are 7 characters long by default. When the text being changed has lines like them (a Markdown underline of `=======`, or a merge-conflict example), the model uses a longer run, the same length in all three: `<<<<<<<< SEARCH`, `========`, `>>>>>>>> REPLACE`. Inside a pair, only that pair's own markers count; every other line is text. One slip is forgiven: a pair that never gets its `>>>>>>> REPLACE` line but is followed by its block's `=== END EDIT ===` (the last one before the next block, or the end of the answer) is closed there, as the model meant. A new file, or one being rewritten almost completely, comes whole:

```
=== FILE: src/health.ts ===
<the full content of the file>
=== END FILE ===
```

This keeps a local model from retyping thousands of unchanged lines to add twenty, which is slow and leaves room for accidental changes.

Before it asks, pairloop sends the current text of every path the model may write, so it can copy the lines it changes. A path that doesn't exist yet is marked as a new file. A file over 200,000 characters, or one that isn't UTF-8 text, isn't sent, and a block for it is refused.

A SEARCH has to match exactly one place in the file. Windows line ends in the file don't matter, and if nothing matches exactly pairloop tries once more ignoring spaces at the ends of lines. Nothing looser than that: a different indentation doesn't match. A SEARCH that matches one place exactly but two once those spaces are ignored is refused as ambiguous. The file keeps its permissions and its final newline, and each line keeps its own line end; an added line takes the one most of the file uses.

pairloop writes only paths the plan lists under Files (plus paths named by findings in later rounds), whether the block is EDIT or FILE. It refuses `.git` anywhere in a path, the `.pairloop` folder, paths that leave the project and links that point outside it. An answer is applied whole or not at all: if any block is malformed, refused, or has a SEARCH that matches nowhere or more than once, nothing is written. pairloop then asks the model once more, saying exactly what failed (every failing pair, not just the first), and applies the second answer the same way. An answer with no blocks at all gets that second try too; when it tried to call a tool or read a file instead (`<tool_call>`, `<function=`, `tool_calls`, `function_call`), the second try tells the model it can't, that everything it may see is in the prompt, and to make the best change it can and say what it couldn't check. If the second answer fails, the step fails and the error lists each reason. Both answers and the follow-up are in the step's `<step>-<n>.out.txt`. When an escalation agent is set, a build or fix that fails this way goes to it rather than ending the run; a failure to reach the endpoint at all still ends the run.

Files are written only once every block has passed: each to a temporary file first, then all of them moved into place. If the disk refuses a write, nothing is written and the step fails at once, without asking the model again, since it can't fix your disk.

An endpoint cannot run the tests or the shell, so for hard work pick a tool that can, or use the endpoint as a planner or reviewer.

To use a local endpoint through an agent, `aider` accepts `endpoint` next to `agent: aider` and passes it as its API base.

### Provider differences

Some hosted providers differ from the plain OpenAI-style API, and pairloop picks up the difference from the host in the address. Text a model streams in a separate reasoning field (`reasoning_content` or `reasoning`, and only `reasoning_content` on `api.deepseek.com`) is never part of the answer pairloop reads, but it counts toward the token figure shown while the answer streams. Requests to `openrouter.ai` also send `usage: { include: true }`, so it reports usage.

When a stream reports usage more than once, the last report wins, and a later chunk with no usage keeps the one before it. A token count a provider never reports stays unknown rather than becoming zero.

A 429 that carries a `Retry-After` header (in seconds or as an HTTP date) is waited out and asked once more, as long as the wait fits in the time the call has left under the role's timeout. The wait and every retry share that one timeout. A 429 with no usable `Retry-After`, or a second 429 that asks for a wait that fits, ends the call with `<host> refused the request (429): <the provider's message>`.

When the wait a 429 asks for is as long as the time the call has left, or longer (a free tier's daily cap, say), pairloop treats it as a usage limit rather than a failure. The run ends `paused`, the reset time is now plus the `Retry-After`, and `pairloop resume` and the queue's wait work as they do for a claude-code or cursor-agent limit. The paused line names the agent as `endpoint`.

Known differences not handled:

- Providers that want a per-user cache key to reuse cached prompts (`user` on Fireworks and Together). pairloop sends none, so those providers may not cache.
- Providers that reject `json_schema` response formats.
- Different effort values for reasoning models from one provider to the next.
- DeepSeek's peak-hour prices, which change what a call costs by time of day.
- Kimi's need to be sent its earlier thinking back on the next turn.

The recorded responses behind the tests are in `tests/fixtures/endpoint/quirks/`. Each has a comment file saying where its shape comes from. None was captured from a live provider; they are built from the providers' documentation.

### Basic auth

An endpoint behind a proxy that wants a user name and password can carry them in the address: `http://alice:pa55word@llm.internal:8080/v1`. pairloop cuts them out of the address and sends them as a Basic `authorization` header, and `doctor`, the settings page and error messages show the address as `http://***@llm.internal:8080/v1`. A password may hold a raw `@`; the host is what follows the last `@` before the path.

The password then sits in `config.yaml` in plain text, and that file is meant to be committed. Prefer a key: if the server takes a bearer token, put it in an environment variable and name the variable in `api_key_env`. With both set, `api: openai` sends only the key, since both go in the same header, and `api: anthropic` sends the key as `x-api-key` next to the Basic header. `pairloop doctor` warns about the first case, and it asks the endpoint's `/models` with the same headers a run sends, so a refused password or key shows up as "refused the credentials" before a run does.

Basic auth only applies when pairloop calls the endpoint itself, in a role with no `agent`. `aider` and your own agents get the address with the user name and password cut out, since a program's arguments can be read by anything else on the machine, and `pairloop doctor` warns about such a role.

On the settings page the field shows `***@` in place of the user name and password. Leave it as it is and saving keeps the stored address; change it and what you typed is saved, so type the full address with the password again.
