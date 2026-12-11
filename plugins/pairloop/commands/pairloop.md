---
description: Run the pairloop plan, build, test, review and fix loop on a request
argument-hint: <what to build or change>
---

Run pairloop on this request: $ARGUMENTS

Call the `pairloop_run` MCP tool with the request as its prompt. If that tool isn't available, use the terminal instead: write the request, exactly as given, to a temporary file outside the project (in the system temp folder; a new file inside the project makes the tree dirty and the run refuses to start), then run `npx @tensorcost/pairloop run -f <file>` from the repo root with that file's path. Never put the request itself in the command line, since the shell would read its quotes and symbols.

When it finishes, report the summary, the exit code and the run id. Exit code 0 means accepted. Exit code 3 means it stopped for a human decision, so say what it is waiting on. Exit code 1 means an error, such as a tool that failed or wasn't found; say what failed. To continue a stopped or failed run, call `pairloop_resume` (or run `npx @tensorcost/pairloop resume`); to look at one, call `pairloop_status` (or run `npx @tensorcost/pairloop status`).

Never commit or push, and don't edit files yourself to finish the work. pairloop leaves its changes in the working tree for the user to review.
