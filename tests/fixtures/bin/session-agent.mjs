// Test fixture: appends its argv to SESSION_LOG (one JSON line) and answers like claude's JSON reply.
// SESSION_FAIL_ONCE=<file>: the first call (no such file) creates it and fails saying the session is gone.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

for await (const _ of process.stdin) { /* drain the prompt */ }
if (process.env.SESSION_LOG) appendFileSync(process.env.SESSION_LOG, JSON.stringify(process.argv.slice(2)) + "\n");
const once = process.env.SESSION_FAIL_ONCE;
if (once && !existsSync(once)) {
  writeFileSync(once, "x");
  process.stdout.write(JSON.stringify({ is_error: false, usage: { input_tokens: 10, output_tokens: 1 }, total_cost_usd: 0.01 }));
  process.stderr.write("No conversation found with session ID: u1\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  result: "x", ...(process.env.SESSION_NO_ID ? {} : { session_id: process.env.SESSION_ID ?? "f9" }),
  usage: { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 }, total_cost_usd: 0.02,
}));
