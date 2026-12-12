import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULTS } from "../config/schema.js";
import { diffSince, restore, snapshot } from "../git/git.js";
import { snapshotMembers, splitMemberPath, strayEntries, type RunMember } from "../run/members.js";
import { appendLog } from "../run/store.js";
import { findingPath, type StepContext } from "./plan.js";
import { renderRound, type Finding, type Review } from "./review.js";
import { runShell } from "./tests.js";
import { took } from "../util/time.js";

const SHELL_META = [";", "&", "|", "`", "$", "(", ")", ">", "<", "\n", "\r"];

/** The trimmed command starts with an allowed prefix (then end or a space) and chains nothing. */
export function isAllowedCheck(cmd: string, allow: string[]): boolean {
  const c = cmd.trim();
  if (!c || SHELL_META.some((m) => c.includes(m))) return false;
  return allow.some((raw) => {
    const prefix = raw.trim();
    return prefix !== "" && c.startsWith(prefix) && (c.length === prefix.length || c[prefix.length] === " ");
  });
}

/** The check couldn't settle the finding either way (missing, not allowed, didn't run, timed out). */
function demote(f: Finding, note: string): Finding {
  return { ...f, severity: "should_fix", unverified: true, verify_note: note };
}

/** The check passed on the current code: evidence the finding is wrong, so it is not unverified. */
function refute(f: Finding): Finding {
  const { unverified: _u, ...rest } = f;
  return { ...rest, severity: "should_fix", verify_note: "check passed on current code" };
}

/** Rules for the reviewer's `check` field, matching isAllowedCheck. */
export function checkRulesText(allow: string[]): string {
  return (
    "## Rules for `check`\n\n" +
    "A check is one shell command that fails on the current code. It must start with one of these prefixes: " +
    `${allow.map((a) => `\`${a}\``).join(", ")}. ` +
    "Write one plain command: no chaining (`;`, `&&`, `||`, `&`), no pipes, no redirects (including `>` and `2>&1`), " +
    "no subshells or parentheses, no backticks and no `$`. A command that breaks these rules is not run, and the finding is demoted."
  );
}

/** Where a check runs (`cwd`) and every tree it must leave as it found it, each with the snapshot taken before checks ran. */
type CheckPlace = { cwd: string; trees: Array<{ tree: string; ref: string; links: readonly string[] | undefined }> };

async function verifyOne(ctx: StepContext, f: Finding, place: () => Promise<CheckPlace>): Promise<Finding> {
  const check = f.check?.trim();
  if (!check) return demote(f, "no check given");
  if (!isAllowedCheck(check, ctx.config.verify.allow)) return demote(f, "check not on allow list");
  if (ctx.signal?.aborted) throw new Error("aborted");
  const { cwd, trees } = await place();

  const timeoutMs = (ctx.config.tests.timeout_s ?? DEFAULTS.tests.timeout_s) * 1000;
  const started = new Date();
  ctx.log(`[verify] ${f.id}: ${check}`);
  const r = await runShell(check, { cwd, timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}) });
  if (ctx.signal?.aborted) throw new Error("aborted");
  const ms = Date.now() - started.getTime();
  let dirty = false;
  for (const t of trees) {
    if ((await diffSince(t.tree, t.ref, t.links)) === "") continue;
    dirty = true;
    await restore(t.tree, t.ref, t.links);
  }
  await appendLog(ctx.runDir, {
    role: "verify",
    agent: "shell",
    step: "review",
    started: started.toISOString(),
    ended: new Date().toISOString(),
    exit: r.exitCode,
    note: f.id,
  });
  const lowered = "the finding is lowered to should-fix, unverified";
  const end = (what: string, out: Finding) => {
    ctx.log(`[verify] ${f.id}: ${what}`);
    return out;
  };
  if (dirty) return end(`the check changed files, which were put back; ${lowered}`, demote(f, "check changed files"));
  if (r.timedOut) return end(`the check timed out after ${took(ms)}; ${lowered}`, demote(f, "check timed out"));
  if (r.exitCode === null || r.exitCode === 126 || r.exitCode === 127) {
    return end(`the check didn't run (exit ${r.exitCode ?? "none"}); ${lowered}`, demote(f, "check did not run"));
  }
  if (r.exitCode === 0) return end(`the check passed in ${took(ms)}, so the finding is lowered to should-fix`, refute(f));
  return end(`the check failed (exit ${r.exitCode}) in ${took(ms)}, so the finding stands`, f);
}

/** Past the cap: lowered without running its check. Not unverified; there were simply enough must-fix already. */
function overCap(f: Finding): Finding {
  return { ...f, severity: "should_fix", verify_note: "over the must-fix cap" };
}

/**
 * Keep a must-fix only when its check fails today, and at most max_must_fix of them: once that many are kept,
 * the remaining checks don't run. Rewrites the round's files.
 */
export async function verifyFindings(ctx: StepContext, r: Review, round: number): Promise<Review> {
  const cap = ctx.config.loop.max_must_fix;
  const capped: Finding[] = [];
  let kept = 0;
  let ref: string | null = null;
  let refs: Record<string, string> | null = null;
  // what sat at the top of a workspace run's working folder before the first check ran
  let before: string[] = [];
  for (const f of r.findings) {
    if (f.severity !== "must_fix") {
      capped.push(f);
      continue;
    }
    if (kept >= cap) {
      capped.push(overCap(f));
      continue;
    }
    if (!ctx.config.loop.verify_findings) {
      kept++;
      capped.push(f);
      continue;
    }
    if (ctx.signal?.aborted) throw new Error("aborted");
    let v: Finding;
    if (ctx.workspace) {
      // the check runs in the member its path names, and no member may change; without a member it never runs
      const path = findingPath(f.where);
      const at = path ? splitMemberPath(ctx.members, path) : null;
      if (!at) {
        capped.push(demote(f, "names no workspace member"));
        continue;
      }
      v = await verifyOne(ctx, f, async () => {
        if (!refs) {
          before = await strayEntries(ctx.root, ctx.members);
          refs = await snapshotMembers(ctx.members, ctx.status.id, `verify-${round}`);
        }
        return { cwd: at.member.tree, trees: ctx.members.map((m: RunMember) => ({ tree: m.tree, ref: refs![m.name]!, links: m.links })) };
      });
    } else {
      ref ??= await snapshot(ctx.root, ctx.status.id, `verify-${round}`, ctx.links);
      const r = ref;
      v = await verifyOne(ctx, f, async () => ({ cwd: ctx.root, trees: [{ tree: ctx.root, ref: r, links: ctx.links }] }));
    }
    if (v.severity === "must_fix") kept++;
    capped.push(v);
  }

  if (refs) {
    // a check runs in a member's tree, but nothing stops it writing beside it; no snapshot sees that, so say it now
    const fresh = (await strayEntries(ctx.root, ctx.members)).filter((x) => !before.includes(x));
    if (fresh.length) {
      const many = fresh.length > 1;
      ctx.log(`warning: ${fresh.join(", ")} appeared at the top of ${ctx.root} while finding checks ran; ${many ? "they are" : "it is"} in no repo, so no patch carries ${many ? "them" : "it"}`);
    }
  }

  const out: Review = { ...r, findings: capped };
  await writeFile(join(ctx.runDir, `findings-${round}.json`), JSON.stringify(out, null, 2) + "\n");
  await writeFile(join(ctx.runDir, `round-${round}.md`), renderRound(out, round));
  return out;
}
