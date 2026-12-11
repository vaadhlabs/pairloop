import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addQueued, claimQueued, listQueued, removeQueued } from "../../src/queue/store.js";
import { RUN_ID } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
beforeEach(async () => {
  repo = await makeRepo();
});
afterEach(async () => {
  await repo.cleanup();
});

describe("queue store", () => {
  it("queue: add, list oldest first, remove a waiting item, can't remove a running one", async () => {
    const root = repo.root;
    expect(await listQueued(root)).toEqual([]);
    const a = await addQueued(root, "first prompt");
    const b = await addQueued(root, "second prompt");
    const c = await addQueued(root, "third prompt\nwith a second line");
    for (const i of [a, b, c]) {
      expect(i.id).toMatch(RUN_ID);
      expect(i.id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
      expect(i.state).toBe("waiting");
    }
    // one file per item, nothing else left behind by the atomic writes
    expect((await readdir(join(root, ".pairloop", "queue"))).sort()).toEqual([a, b, c].map((i) => `${i.id}.json`).sort());

    const listed = await listQueued(root);
    expect(listed.map((i) => i.prompt)).toEqual(["first prompt", "second prompt", "third prompt\nwith a second line"]);
    expect(listed.map((i) => i.id)).toEqual([a.id, b.id, c.id]);

    expect(await removeQueued(root, b.id)).toBe(true);
    expect((await listQueued(root)).map((i) => i.id)).toEqual([a.id, c.id]);
    expect(await removeQueued(root, b.id)).toBe(false);
    expect(await removeQueued(root, "../../etc")).toBe(false);

    const claimed = await claimQueued(root, a);
    expect(claimed?.state).toBe("running");
    expect(await claimQueued(root, a)).toBeNull(); // only one claimer wins
    expect(await removeQueued(root, a.id)).toBe(false);
    const after = await listQueued(root);
    expect(after.map((i) => [i.id, i.state])).toEqual([
      [a.id, "running"],
      [c.id, "waiting"],
    ]);
  });
});
