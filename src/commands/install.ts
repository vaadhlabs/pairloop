import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NAME, PACKAGE } from "../constants.js";
import { guard } from "./common.js";

export const EDITORS = ["cursor", "claude", "vscode"] as const;
export type Editor = (typeof EDITORS)[number];

const BODY = `Run \`npx ${PACKAGE} "<the user's request>"\` in the terminal from the repo root, with the request the user gave you in place of the placeholder. It plans, builds, tests and reviews the change with other tools and can take several minutes, so wait for it to finish.

When it ends, report the summary it printed: the outcome, the files changed, any open findings. Never commit, push or stage anything; leave that to the user.
`;

const FILES: Record<"cursor" | "claude", { path: string; text: string }> = {
  cursor: { path: `.cursor/commands/${NAME}.md`, text: BODY },
  claude: {
    path: `.claude/commands/${NAME}.md`,
    text: `---\ndescription: Run ${NAME}'s plan, build, test, review loop on a request\nargument-hint: <what to build>\n---\n${BODY}\nThe request: $ARGUMENTS\n`,
  },
};

const TASKS_PATH = ".vscode/tasks.json";
const INPUT_ID = `${NAME}Request`;
// type "process" with an args array: the request reaches pairloop as one argument and no shell parses it.
const TASK = { label: NAME, type: "process", command: "npx", args: [PACKAGE, `\${input:${INPUT_ID}}`], problemMatcher: [] as unknown[] };
const INPUT = { id: INPUT_ID, type: "promptString", description: `What should ${NAME} do?` };

const readIfAny = (file: string) =>
  readFile(file, "utf8").then(
    (t) => t,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    },
  );

async function writeIfAbsent(root: string, rel: string, text: string): Promise<void> {
  const file = join(root, rel);
  if ((await readIfAny(file)) !== null) {
    console.log(`kept ${rel} (exists)`);
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text, { flag: "wx" });
  console.log(`wrote ${rel}`);
}

async function installVscode(root: string): Promise<number> {
  const file = join(root, TASKS_PATH);
  const existing = await readIfAny(file);
  let json: { tasks?: Array<{ label?: string }>; inputs?: Array<{ id?: string }> } & Record<string, unknown> = { version: "2.0.0" };
  if (existing !== null) {
    try {
      json = JSON.parse(existing);
      if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error("not an object");
    } catch {
      // tasks.json allows comments; rewriting it would drop them, so it stays as it is.
      console.error(`can't read ${TASKS_PATH} as plain JSON (comments?); add the ${NAME} task by hand:\n${JSON.stringify({ tasks: [TASK], inputs: [INPUT] }, null, 2)}`);
      return 1;
    }
  }
  const tasks = Array.isArray(json.tasks) ? json.tasks : [];
  if (tasks.some((t) => t?.label === NAME)) {
    console.log(`kept ${TASKS_PATH} (has a ${NAME} task)`);
    return 0;
  }
  const inputs = Array.isArray(json.inputs) ? json.inputs : [];
  json.tasks = [...tasks, TASK];
  json.inputs = inputs.some((i) => i?.id === INPUT_ID) ? inputs : [...inputs, INPUT];
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(json, null, 2) + "\n");
  console.log(`${existing === null ? "wrote" : "updated"} ${TASKS_PATH}`);
  return 0;
}

export async function installCommand(root: string, editor: string): Promise<number> {
  return guard(async () => {
    if (editor === "vscode") return installVscode(root);
    if (editor === "cursor" || editor === "claude") {
      await writeIfAbsent(root, FILES[editor].path, FILES[editor].text);
      return 0;
    }
    console.error(`unknown editor "${editor}"; use ${EDITORS.slice(0, -1).join(", ")} or ${EDITORS.at(-1)}`);
    return 1;
  });
}
