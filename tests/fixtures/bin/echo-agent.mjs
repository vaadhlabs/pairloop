// Test fixture: prints its argv, stdin and three env vars as JSON.
// ECHO_WRITE=<path> also writes "written by echo-agent" there; ECHO_EXIT sets the exit code.
import { writeFileSync } from "node:fs";

let stdin = "";
if (!process.stdin.isTTY) {
  for await (const chunk of process.stdin) stdin += chunk;
}
if (process.env.ECHO_WRITE) writeFileSync(process.env.ECHO_WRITE, "written by echo-agent");
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin, openaiKey: process.env.OPENAI_API_KEY ?? null, anthropicKey: process.env.ANTHROPIC_API_KEY ?? null, cursorKey: process.env.CURSOR_API_KEY ?? null }));
process.exit(Number(process.env.ECHO_EXIT ?? 0));
