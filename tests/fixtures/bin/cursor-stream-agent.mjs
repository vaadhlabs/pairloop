// Test fixture: prints a real cursor-agent stream-json session (tests/fixtures/cursor-stream.jsonl), with the tree it
// was recorded in (/w) replaced by the folder it runs in, a line at a time. CURSOR_STREAM_BIG=1 adds 12 MB of
// thinking lines first, more than the 10 MB capture cap.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const text = readFileSync(fileURLToPath(new URL("../cursor-stream.jsonl", import.meta.url)), "utf8").replaceAll("/w", process.cwd());
const out = (s) => new Promise((done) => (process.stdout.write(s) ? done() : process.stdout.once("drain", done)));
if (process.env.CURSOR_STREAM_BIG) {
  const line = JSON.stringify({ type: "thinking", subtype: "delta", text: "x".repeat(10_000) }) + "\n";
  for (let i = 0; i < 1200; i++) await out(line);
}
for (const l of text.split("\n")) if (l) await out(l + "\n");
