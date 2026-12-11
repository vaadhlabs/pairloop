import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";

export async function makeRepo(): Promise<{ root: string; cleanup(): Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pairloop-test-")));
  const git = (...args: string[]) => execa("git", args, { cwd: root });
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Pairloop Test");
  await git("config", "user.email", "pairloop@example.com");
  await git("config", "commit.gpgsign", "false");
  await writeFile(join(root, "README.md"), "# test\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "initial");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
