import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RoundRecord } from "../run/store.js";
import { parsePlan, type Plan } from "../steps/plan.js";
import type { Review } from "../steps/review.js";
import { groupedTail, TAIL_LINES, type TestResult } from "../steps/tests.js";
import { readOptional } from "../util/fs.js";


export async function loadPlan(runDir: string): Promise<Plan> {
  return parsePlan(await readFile(join(runDir, "plan.md"), "utf8"));
}

export async function readReview(runDir: string, round: number): Promise<Review> {
  return JSON.parse(await readFile(join(runDir, `findings-${round}.json`), "utf8")) as Review;
}

export async function readReviewIfAny(runDir: string, round: number): Promise<Review | undefined> {
  const text = await readOptional(join(runDir, `findings-${round}.json`));
  return text === undefined ? undefined : (JSON.parse(text) as Review);
}

/** A round's test result rebuilt from status.json and its saved output, so a resumed review sees the same input. */
export async function testResult(runDir: string, rec: RoundRecord): Promise<TestResult> {
  const t = rec.tests ?? { ran: false, exitCode: null, passed: null, failed: null, timedOut: false };
  const tail = async (file: string) => ((await readOptional(join(runDir, file))) ?? "").split(/\r?\n/).slice(-TAIL_LINES).join("\n");
  if (t.members) {
    // a workspace run: each member's output is in its own file, shown under the member's name
    const members = [];
    for (const m of t.members) members.push({ ...m, environment: m.environment === true, outputTail: await tail(`tests-${rec.round}-${m.name}.txt`) });
    return { ...t, environment: t.environment === true, members, outputTail: groupedTail(members) };
  }
  const { members: _none, ...counts } = t;
  return { ...counts, environment: t.environment === true, outputTail: t.ran ? await tail(`tests-${rec.round}.txt`) : "" };
}
