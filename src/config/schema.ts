import { z } from "zod";
import { PRESETS, PRESET_NAMES } from "../agents/presets.js";

export type RoleName = "planner" | "implementer" | "reviewer" | "escalation";

/** Every role, in loop order. */
export const ROLES: readonly RoleName[] = Object.freeze(["planner", "implementer", "reviewer", "escalation"]);

const freeze = <T extends object>(o: T): Readonly<T> => Object.freeze(o);

export const DEFAULTS = freeze({
  loop: freeze({ max_fix_rounds: 2, difficulty_gate: true, max_must_fix: 5, verify_findings: true }),
  tests: freeze({ command: null as string | null, timeout_s: 900, baseline: true }),
  verify: freeze({ allow: freeze(["npm test", "npx vitest", "pytest", "go test", "cargo test"]) }),
  git: freeze({ require_clean: true }),
  rules: freeze({ max_tokens: 1500 }),
  role: freeze({ timeout_s: 1800 }),
  worktree: freeze({ default: false, setup: null as string | null }),
  parallel: freeze({ max: 2 }),
  review: freeze({ mode: "agent" as "agent" | "single_call", fresh_final: false, from_planner: false }),
});

// Fresh copy per parse so a loaded config can never mutate DEFAULTS or another config.
const freshAllow = () => [...DEFAULTS.verify.allow];

const helperSchema = z.object({
  endpoint: z.string().min(1),
  model: z.string().min(1),
  api: z.enum(["openai", "anthropic"]).optional(),
  api_key_env: z.string().nullable().optional(),
});

// fresh: every call starts a new session; chain: a role keeps one session across the run, where its tool supports it.
const sessionModeSchema = z.enum(["fresh", "chain"]);

const roleSchema = z
  .object({
    agent: z.string().optional(),
    endpoint: z.string().optional(),
    model: z.string().optional(),
    api_key_env: z.string().nullable().optional(),
    api: z.enum(["openai", "anthropic"]).optional(),
    // login: the tool runs on a subscription sign-in, so a call costs no cash; api_key: calls are billed to a key.
    auth: z.enum(["login", "api_key"]).default("login"),
    timeout_s: z.number().positive().default(DEFAULTS.role.timeout_s),
    extra_args: z.array(z.string()).optional(),
    helper: helperSchema.optional(),
    // overrides the top-level sessions for this role
    session: sessionModeSchema.optional(),
  })
  .superRefine((r, ctx) => {
    if (r.auth === "api_key" && !r.endpoint && !r.api_key_env) {
      ctx.addIssue({ code: "custom", path: ["auth"], message: "auth api_key needs api_key_env" });
    }
    if (!r.agent && !r.endpoint) {
      ctx.addIssue({ code: "custom", path: ["agent"], message: "required when endpoint is missing" });
    }
    if (!r.agent && r.endpoint && !r.model) {
      ctx.addIssue({ code: "custom", path: ["model"], message: "required when endpoint is set without agent" });
    }
  });

export type RoleConfig = z.output<typeof roleSchema>;
/** A role as written, before defaults fill in. */
export type RoleInput = z.input<typeof roleSchema>;

// A price in USD per million tokens; a cache rate left out is the input rate.
const priceSchema = z
  .object({
    input: z.number().min(0),
    cache_write: z.number().min(0).optional(),
    cache_read: z.number().min(0).optional(),
    output: z.number().min(0),
  })
  .transform((p) => ({ input: p.input, cache_write: p.cache_write ?? p.input, cache_read: p.cache_read ?? p.input, output: p.output }));

const commandAgentSchema = z.object({
  read_only: z.array(z.string()).min(1),
  edit: z.array(z.string()).min(1),
});

const memberWorktreeSchema = z.object({
  link: z.array(z.string()).optional(),
  setup: z.string().nullable().optional(),
});

const configSchema = z
  .object({
    version: z.literal(1),
    roles: z.object({
      planner: roleSchema,
      implementer: roleSchema,
      reviewer: roleSchema,
      escalation: z.union([z.literal("none"), roleSchema]).default("none"),
    }),
    loop: z
      .object({
        max_fix_rounds: z.number().int().min(0).max(5).default(DEFAULTS.loop.max_fix_rounds),
        difficulty_gate: z.boolean().default(DEFAULTS.loop.difficulty_gate),
        max_must_fix: z.number().int().min(1).default(DEFAULTS.loop.max_must_fix),
        verify_findings: z.boolean().default(DEFAULTS.loop.verify_findings),
      })
      .default(() => ({ ...DEFAULTS.loop })),
    tests: z
      .object({
        command: z.string().nullable().default(DEFAULTS.tests.command),
        timeout_s: z.number().positive().default(DEFAULTS.tests.timeout_s),
        // A new run runs the tests once on the unchanged tree and stops when they fail; false skips that (slow suites).
        baseline: z.boolean().default(DEFAULTS.tests.baseline),
        // Workspace runs only: a member's test command by member name; null turns that member's tests off.
        members: z.record(z.string(), z.string().nullable()).default(() => ({})),
      })
      .default(() => ({ ...DEFAULTS.tests, members: {} })),
    verify: z.object({ allow: z.array(z.string()).default(freshAllow) }).default(() => ({ allow: freshAllow() })),
    git: z.object({ require_clean: z.boolean().default(DEFAULTS.git.require_clean) }).default(() => ({ ...DEFAULTS.git })),
    rules: z.object({ max_tokens: z.number().int().positive().default(DEFAULTS.rules.max_tokens) }).default(() => ({ ...DEFAULTS.rules })),
    worktree: z
      .object({
        default: z.boolean().default(DEFAULTS.worktree.default),
        setup: z.string().nullable().default(DEFAULTS.worktree.setup),
        link: z.array(z.string()).default(() => []),
        // Workspace runs only: link and setup per member name; what a member leaves out comes from the values above.
        members: z.record(z.string(), memberWorktreeSchema).default(() => ({})),
      })
      .default(() => ({ ...DEFAULTS.worktree, link: [] as string[], members: {} })),
    // Unattended runs (the queue worker, bench): true refuses a role that runs on a login instead of an API key.
    unattended: z.object({ require_api_key: z.boolean().default(false) }).default(() => ({ require_api_key: false })),
    parallel: z.object({ max: z.number().int().min(1).max(8).default(DEFAULTS.parallel.max) }).default(() => ({ ...DEFAULTS.parallel })),
    agents: z.record(z.string(), commandAgentSchema).default(() => ({})),
    prices: z.record(z.string(), priceSchema).default(() => ({})),
    // Caps on cash (not list price): what one run may spend, and what all runs started from this project or workspace may spend in a local day.
    limits: z.object({ run_usd: z.number().positive().optional(), day_usd: z.number().positive().optional() }).default(() => ({})),
    sessions: sessionModeSchema.default("fresh"),
    review: z
      .object({
        // agent: the reviewer reads files itself; single_call: no tools, one call, with one chance to ask for files
        mode: z.enum(["agent", "single_call"]).default(DEFAULTS.review.mode),
        // a chained review that would accept the change is checked once more by a reviewer in a new session
        fresh_final: z.boolean().default(DEFAULTS.review.fresh_final),
        // the first review of a plan forks the planner's session (claude-code planner and reviewer only)
        from_planner: z.boolean().default(DEFAULTS.review.from_planner),
      })
      .default(() => ({ ...DEFAULTS.review })),
  })
  .superRefine((cfg, ctx) => {
    const known = [...PRESET_NAMES, ...Object.keys(cfg.agents)];
    for (const [name, role] of Object.entries(cfg.roles)) {
      if (role !== "none" && name === "escalation" && role.session === "chain") {
        ctx.addIssue({ code: "custom", path: ["roles", name, "session"], message: "escalation always starts a new session; remove session: chain" });
      }
      // only a tool pairloop can hand a key to is billed to one; any other would run on its own sign-in, unseen
      if (role !== "none" && role.auth === "api_key" && !role.endpoint && role.agent && (role.agent in cfg.agents || (PRESETS[role.agent] !== undefined && !PRESETS[role.agent]!.keyVar))) {
        ctx.addIssue({ code: "custom", path: ["roles", name, "auth"], message: "auth api_key works with claude-code, cursor-agent and endpoints" });
      }
      if (role !== "none" && (name === "planner" || name === "reviewer") && role.agent && !(role.agent in cfg.agents) && PRESETS[role.agent]?.readOnly === false) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", name, "agent"],
          message: `${role.agent} can't run read-only; pick another agent for this role`,
        });
        continue;
      }
      if (role === "none" || !role.agent || known.includes(role.agent)) continue;
      ctx.addIssue({
        code: "custom",
        path: ["roles", name, "agent"],
        message: `unknown agent "${role.agent}" (known: ${known.join(", ")})`,
      });
    }
  });

export { configSchema };
export type Config = z.output<typeof configSchema>;
