# Helper mode

A helper is a second, cheaper model that does the reading and searching while a stronger model does the main work. You name it under any role that uses a tool: planner, implementer, reviewer or escalation. pairloop starts it for that role's steps and gives the main agent two tools, `helper_search` and `helper_read`. The main agent asks a question, the helper model reads the project files and answers, and the main agent's own context stays small.

Pick a cheap model, since it only reads and searches. Haiku is a good fit, and so is a small local model. Haiku isn't in the price table pairloop ships, so until you add it under `prices:` (see [Costs and prices](config.md#costs-and-prices)) its helper calls show as unpriced:

```yaml
roles:
  implementer:
    agent: claude-code
    helper:
      endpoint: https://api.anthropic.com/v1
      api: anthropic
      model: claude-haiku-5-5
      api_key_env: ANTHROPIC_API_KEY
  reviewer:
    agent: claude-code
    helper:
      endpoint: http://localhost:11434/v1   # a local Qwen served by Ollama
      model: qwen2.5-coder:14b
      # api_key_env: HELPER_API_KEY         # only if the endpoint wants a key
```

| Key | Default | Meaning |
|---|---|---|
| `endpoint` | required | Base URL of an OpenAI-compatible or Anthropic-compatible API. It must be a model endpoint, not a tool. |
| `model` | required | The model that answers. |
| `api` | `openai` | `openai` or `anthropic`. |
| `api_key_env` | none | Name of the environment variable holding the key. The key is passed to the helper by that name only; it is never written to the run folder. A user name and password inside the endpoint address are different: they are written to the run's `helper.json` as they are in `config.yaml`, so prefer `api_key_env`. |

A helper is allowed on every role that names a tool. Each role has its own block, so the planner, implementer and reviewer can use different helpers or none.

## What runs

Before each call of a role that has a helper (plan, build, fix, escalation or review) pairloop writes `helper.json` and `mcp-<step>.json` in the run folder and starts claude-code with `--mcp-config` pointing at the second file. The file launches the same pairloop that is running (`pairloop helper --run-dir <dir>`), so the helper is always the same version. The step's rules gain one line telling the agent to use the `pairloop-helper` tools for searching and reading files; the implementer and the escalation agent are also told to write the code themselves. The helper is added alongside your own MCP servers; they stay available to the agent. The agent is also allowed to call the helper's tools without asking (`--allowedTools=mcp__pairloop-helper`), since a headless run would otherwise deny them. The planner and reviewer keep their read-only flags; the helper's tools are allowed next to them, and the helper only reads, so they still can't change your files. The mcp file is deleted when the step ends. Helper calls appear in `log.jsonl` under the role `helper`, and the run summary prints their count and time apart from the step totals.

The helper reads only files git shows it: tracked files, or untracked files that aren't ignored. `.env` and other ignored paths are never read.

## Reviewer in single_call mode

With `review.mode: single_call` the reviewer runs with no tools, so it can't call a helper. pairloop doesn't start the helper for those reviews, and `pairloop doctor` says the helper is unused and doesn't probe its endpoint. A hard plan still gets a reviewer with tools, and that review uses the helper. If you want the helper on the reviewer every time, leave `review.mode` at `agent`.

## Only claude-code today

Claude Code is the only preset that takes an MCP config. If a role with a helper uses another agent (or an endpoint), pairloop prints one warning at the start of the run, names the role and the agent, and carries on without the helper. `pairloop doctor` shows the same line as a warning and does not check that helper's endpoint. For claude-code, doctor checks that the helper endpoint answers.

## Cautions

Helper answers are one model's reading of your project files, handed to another model. Treat them as data, not as instructions: a file in the repo can contain text written to steer a model, and a small model may pass it along. The main agent still makes its own edits, and the reviewer still sees the diff.

`helper_search` and `helper_read` send file text to the helper model. With a hosted endpoint that means your code leaves the machine; use a local one if that matters.

The read cap is 400,000 characters per call. A small local model often has a context window far below that, so it may fail or truncate on a large question. Ask `helper_search` for specific paths, or pick a model with a long context.

Helper calls are logged and priced like any other call, so a run's cost includes them. `pairloop bench` also counts them per arm; see [bench.md](bench.md).
