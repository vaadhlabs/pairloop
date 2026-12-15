// Settings page. Vanilla ES module: every node is built with createElement and textContent,
// so nothing from the API or from a run file is ever parsed as HTML.
const token = new URL(import.meta.url).searchParams.get("t") ?? "";
const inBrowser = typeof document !== "undefined";
const NAME = (inBrowser && document.body.dataset.name) || "pairloop";
const ROLES = ["planner", "implementer", "reviewer", "escalation"];
const SECTIONS = [["roles", "Roles"], ["rules", "Rules"], ["loop", "Loop"], ["queue", "Queue"], ["runs", "Runs"]];
const $ = (id) => document.getElementById(id);

let state = null; // last GET /api/state
let cfg = null; // draft config, edited in place
let section = "roles";
let errors = []; // field errors from the last failed save: { path, message }
let uiMode = {}; // role -> "agent" | "other" | "endpoint", for choices not yet visible in the config
let chips = {}; // role -> { ok, message } from the last check
let models = {}; // role -> { key, loading, list, other } behind the Model dropdown
let rulesTab = "shared";
let levelTab = "personal"; // in a workspace: which level's rules are shown
let drafts = {}; // rules file (in a workspace "<level>/<file>") -> unsaved text
let openRun = null; // { id, status, files } while one run is open
let queue = { items: [], worker: false, skipped: [] }; // last GET /api/queue
let queueTimer;
let runsTimer;
let dirty = false;
let uid = 0;
let toastTimer;

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "x-pairloop-token": token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { status: 0, json: { error: `${NAME} ui has stopped. Start it again with: ${NAME} ui` } };
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, json: json ?? {} };
}

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k === "value") value = v;
    else if (k === "checked" || k === "selected" || k === "disabled") el[k] = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  if (value !== undefined) el.value = value;
  return el;
}

function banner(text) {
  const b = $("banner");
  b.textContent = text;
  b.hidden = !text;
}

function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2500);
}

const failure = (r, fallback) => r.json.error ?? fallback ?? `request failed (${r.status})`;
const touch = () => (dirty = true);

/** A label, a control and a slot for the error at `path` (a dotted config path). */
function field(path, text, control, hint) {
  const id = `f${++uid}`;
  control.id = id;
  const err = h("p", { class: "err", id: `${id}-err`, "data-path": path ?? undefined, hidden: true });
  if (path) control.setAttribute("aria-describedby", err.id);
  return h("div", { class: "field" }, h("label", { for: id, text }), control, hint ? h("p", { class: "hint", text: hint }) : null, path ? err : null);
}

function checkbox(text, checked, onchange, path) {
  const input = h("input", { type: "checkbox", checked, onchange: (e) => onchange(e.target.checked) });
  const id = `f${++uid}`;
  input.id = id;
  const err = h("p", { class: "err", "data-path": path, hidden: true });
  return h("div", { class: "field check" }, h("label", { for: id }, input, text), err);
}

function showErrors() {
  const stray = [];
  for (const el of $("content").querySelectorAll("[data-path]")) {
    el.hidden = true;
    el.textContent = "";
  }
  for (const e of errors) {
    const slot = [...$("content").querySelectorAll("[data-path]")].find((el) => el.dataset.path === e.path);
    if (slot) {
      slot.hidden = false;
      slot.textContent = e.message;
    } else stray.push(e.path ? `${e.path}: ${e.message}` : e.message);
  }
  if (errors.length) banner(stray.join("\n"));
}

/* ---------- loading and saving ---------- */

async function refresh() {
  const r = await api("GET", "/api/state");
  if (r.status !== 200) return banner(failure(r));
  state = r.json;
  cfg = state.config ? structuredClone(state.config) : null;
  uiMode = {};
  dirty = false;
  const levels = state.levels ?? [{ id: null, rules: state.rules }];
  for (const l of levels) for (const [name, rule] of Object.entries(l.rules)) drafts[ruleKey(l, name)] ??= rule.text;
}

async function saveConfig() {
  errors = [];
  banner("");
  const r = await api("PUT", "/api/config", cfg);
  if (r.status === 200) {
    await refresh();
    render();
    return toast("Saved");
  }
  if (r.json.errors) errors = r.json.errors;
  else banner(failure(r));
  showErrors();
}

function saveBar(extra = []) {
  return h("div", { class: "actions" }, ...extra, h("button", { class: "primary", type: "button", text: "Save", onclick: saveConfig }));
}

/* ---------- roles ---------- */

function modeOf(role) {
  const rc = cfg.roles[role];
  if (rc === "none") return "none";
  if (uiMode[role]) return uiMode[role];
  if (rc.agent) return rc.agent in cfg.agents ? "other" : "agent";
  return "endpoint";
}

function switchTool(role, choice) {
  const was = cfg.roles[role];
  chips[role] = null;
  if (choice === "none") {
    cfg.roles[role] = "none";
    delete uiMode[role];
  } else {
    const rc = was === "none" ? {} : was;
    cfg.roles[role] = rc;
    if (choice.startsWith("agent:")) {
      if (modeOf(role) === "endpoint") for (const k of ["endpoint", "api", "api_key_env"]) delete rc[k];
      rc.agent = choice.slice(6);
      uiMode[role] = "agent";
    } else if (choice === "other") {
      delete rc.agent;
      uiMode[role] = "other";
    } else {
      delete rc.agent;
      uiMode[role] = "endpoint";
      const first = state.detected.endpoints[0];
      if (first && !rc.endpoint) {
        rc.endpoint = first.url;
        if (first.models[0]) rc.model = first.models[0];
      }
    }
  }
  touch();
  render();
}

/** Sets or removes `key` on the role's config; an empty box means "not set". */
function setKey(role, key, value) {
  const rc = cfg.roles[role];
  if (value === "" || value === undefined) delete rc[key];
  else rc[key] = value;
  touch();
}

function toolSelect(role, mode) {
  const rc = cfg.roles[role];
  const found = state.detected.agents;
  const opts = [];
  if (role === "escalation") opts.push(h("option", { value: "none", text: "None", selected: mode === "none" }));
  for (const a of found) opts.push(h("option", { value: `agent:${a}`, text: a, selected: mode === "agent" && rc.agent === a }));
  if (mode === "agent" && rc.agent && !found.includes(rc.agent)) {
    opts.push(h("option", { value: `agent:${rc.agent}`, text: `${rc.agent} (not found)`, selected: true }));
  }
  opts.push(h("option", { value: "other", text: "Other command…", selected: mode === "other" }));
  opts.push(h("option", { value: "endpoint", text: "Model endpoint…", selected: mode === "endpoint" }));
  return h("select", { onchange: (e) => switchTool(role, e.target.value) }, opts);
}

function setCommand(name, key, text) {
  const argv = text.split(/\s+/).filter(Boolean);
  const tpl = cfg.agents[name] ?? { read_only: [], edit: [] };
  tpl[key] = argv;
  if (tpl.read_only.length || tpl.edit.length) cfg.agents[name] = tpl;
  else delete cfg.agents[name];
  touch();
}

function commandFields(role) {
  const name = cfg.roles[role].agent;
  const tpl = cfg.agents[name];
  const box = (key, label, hint) =>
    field(`agents.${name}.${key}`, label, h("input", { type: "text", value: tpl ? tpl[key].join(" ") : "", onchange: (e) => setCommand(name, key, e.target.value) }), hint);
  return [
    box("read_only", "Command (read-only)", "Used when the role only reads, as planner and reviewer do. Split on spaces; {prompt_file} is the prompt."),
    box("edit", "Command (edits files)", "Used when the role changes files."),
  ];
}

const OTHER = "\u0000other";
/** What decides a role's models: a change to any of these asks again. */
const modelKey = (rc) => JSON.stringify([rc.agent ?? null, rc.endpoint ?? null, rc.api ?? null, rc.api_key_env ?? null]);

/**
 * The Model dropdown for a role's model and its list (`entry`): first the tool's default (an endpoint has none, so
 * it asks for a choice), then the list as `label (id)`, a current id the list lacks, and Other…, which opens a box
 * for any id. A list that couldn't be had keeps the box open and says why; any note the list came with is shown.
 */
export function modelChoices(model, entry, endpoint) {
  if (!entry || entry.loading) return { options: [{ value: "", text: "Loading models…", selected: true }], loading: true, box: false, note: null };
  const list = entry.list?.models ?? [];
  const failed = !list.length && entry.list?.source === "none";
  const picked = entry.other ? OTHER : (model ?? "");
  const options = [{ value: "", text: endpoint ? "Choose a model" : "Tool's default" }];
  for (const m of list) options.push({ value: m.id, text: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id });
  if (model && !list.some((m) => m.id === model)) options.push({ value: model, text: `${model} (not in the list)` });
  options.push({ value: OTHER, text: "Other…" });
  for (const o of options) o.selected = o.value === picked;
  // a note also comes with a list asked without the role's key (an unsaved endpoint): it says to save first
  return { options, loading: false, box: Boolean(entry.other) || failed, note: entry.list?.note ?? null };
}

async function loadModels(role, refresh) {
  const rc = cfg.roles[role];
  const key = modelKey(rc);
  // Other… stays open on a refresh, not when the role moves to another tool or endpoint
  const other = models[role]?.key === key ? models[role].other : false;
  models[role] = { key, loading: true, other };
  if (refresh) redrawModel(role);
  const r = await api("POST", `/api/models/${role}`, { role: rc, ...(refresh ? { refresh: true } : {}) });
  if (models[role]?.key !== key) return; // the role changed while it was asked
  const list = r.status === 200 ? r.json : { models: [], source: "none", note: `couldn't list the models: ${failure(r)}` };
  models[role] = { key, loading: false, list, other };
  redrawModel(role);
}

const redrawModel = (role) => document.querySelector(`[data-model="${role}"]`)?.replaceWith(modelField(role));

function pickModel(role, value) {
  models[role].other = value === OTHER;
  if (value !== OTHER) setKey(role, "model", value);
  redrawModel(role);
}

function modelField(role) {
  const rc = cfg.roles[role];
  if (models[role]?.key !== modelKey(rc)) void loadModels(role, false);
  const c = modelChoices(rc.model, models[role], modeOf(role) === "endpoint");
  const sel = h("select", { disabled: c.loading, onchange: (e) => pickModel(role, e.target.value) }, c.options.map((o) => h("option", o)));
  const box = c.box ? h("input", { type: "text", "aria-label": "Model id", placeholder: "Model id", value: rc.model ?? "", onchange: (e) => setKey(role, "model", e.target.value.trim()) }) : null;
  const again = h("button", { type: "button", class: "link", text: "Refresh", disabled: c.loading, onclick: () => loadModels(role, true) });
  return h("div", { "data-model": role }, field(`roles.${role}.model`, "Model", sel, c.note), box, again);
}

function endpointFields(role) {
  const rc = cfg.roles[role];
  const listId = `endpoints-${role}`;
  const url = h("input", {
    type: "text",
    list: listId,
    value: rc.endpoint ?? "",
    onchange: (e) => {
      setKey(role, "endpoint", e.target.value.trim());
      render();
    },
  });
  const key = state.keys[role];
  const env = h("input", { type: "text", value: rc.api_key_env ?? "", onchange: (e) => setKey(role, "api_key_env", e.target.value.trim()) });
  const set = key && key.name === rc.api_key_env ? (key.set ? `${key.name} is set` : `${key.name} is not set`) : "The name of the variable, never the key";
  return [
    h("datalist", { id: listId }, state.detected.endpoints.map((e) => h("option", { value: e.url }))),
    field(`roles.${role}.endpoint`, "Endpoint address", url),
    field(`roles.${role}.api_key_env`, "API key variable", env, set),
  ];
}

/** What a role's status chip shows for a check result: warn means it passed but something couldn't be verified. */
export function chipState(c) {
  if (!c) return { cls: "", text: "Not checked", detail: null, notes: [] };
  if (c.pending) return { cls: "", text: "Checking", detail: null, notes: [] };
  const notes = c.notes ?? [];
  if (!c.ok) return { cls: "bad", text: c.message, detail: null, notes };
  if (c.message === "not used") return { cls: "ok", text: "Not used", detail: null, notes };
  return { cls: c.warn ? "warn" : "ok", text: c.warn ? "Check" : "Ready", detail: c.message, notes };
}

function renderChip(role) {
  const c = chips[role];
  if (c && !c.ok && !c.pending && c.signIn) return signInChip(role, c);
  const { cls, text, detail } = chipState(c);
  return h("div", { "data-chip": role }, h("span", { class: `chip ${cls}`, text }), detail ? h("span", { class: "detail", text: detail }) : null);
}

/** A signed-out tool: say so plainly and offer to open its own sign-in in a terminal. */
function signInChip(role, c) {
  const tool = c.signIn.command.split(" ")[0];
  const open = async () => {
    const r = await api("POST", `/api/signin/${role}`);
    if (r.status !== 200) return banner(failure(r));
    c.signInNote = r.json.opened
      ? `Finish signing in in the Terminal window that opened, then press Check again.`
      : `Couldn't open a terminal here. Run ${r.json.command} in your own terminal, then press Check again.`;
    document.querySelector(`[data-chip="${role}"]`)?.replaceWith(renderChip(role));
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(c.signIn.command);
      toast(`Copied: ${c.signIn.command}`);
    } catch {
      banner(`Run this in a terminal: ${c.signIn.command}`);
    }
  };
  return h(
    "div",
    { "data-chip": role, class: "signin" },
    h("span", { class: "chip bad", text: `${tool} is not signed in` }),
    h(
      "div",
      { class: "signin-actions" },
      h("button", { type: "button", class: "primary", text: "Sign in", onclick: open }),
      h("button", { type: "button", text: "Copy command", onclick: copy }),
      c.signInNote ? h("button", { type: "button", text: "Check again", onclick: () => checkRole(role) }) : null,
    ),
    h("span", { class: "detail", text: c.signInNote ?? `Opens ${c.signIn.command} in a terminal. Signing in happens there, not on this page.` }),
  );
}

function renderNotes(role) {
  const { notes } = chipState(chips[role]);
  return h("ul", { class: "notes", "data-notes": role, hidden: !notes.length }, notes.map((n) => h("li", { text: n })));
}

/** An escalation list is shown, not edited here; a save writes it back as it is. */
const listRow = (role, list) => h("div", { class: "role-row", role: "group", "aria-label": role }, h("div", { class: "role-name", text: role }),
  h("p", { class: "hint", text: `Tried in order: ${list.map((e) => `${e.agent ?? e.endpoint}${e.model ? ` (${e.model})` : ""}`).join(", then ")}. Change the list in config.yaml.` }), renderChip(role), renderNotes(role));

function roleRow(role) {
  const rc = cfg.roles[role];
  if (Array.isArray(rc)) return listRow(role, rc);
  const mode = modeOf(role);
  const tool = mode === "other" ? null : toolSelect(role, mode);
  const cells = [h("div", { class: "role-name", text: role })];
  if (mode === "other") {
    const name = h("input", {
      type: "text",
      value: rc.agent ?? "",
      onchange: (e) => {
        setKey(role, "agent", e.target.value.trim());
        render();
      },
    });
    cells.push(h("div", {}, field(null, "Tool", toolSelect(role, mode)), field(`roles.${role}.agent`, "Agent name", name), rc.agent ? commandFields(role) : null));
  } else cells.push(h("div", {}, tool ? field(mode === "agent" || mode === "none" ? `roles.${role}.agent` : null, "Tool", tool) : null, mode === "endpoint" ? endpointFields(role) : null));
  if (mode === "none") cells.push(h("div"));
  else {
    const protocol = h("select", { onchange: (e) => setKey(role, "api", e.target.value) }, [
      h("option", { value: "", text: "openai (default)" }),
      h("option", { value: "anthropic", text: "anthropic", selected: rc.api === "anthropic" }),
    ]);
    cells.push(h("div", {}, modelField(role), mode === "endpoint" ? field(`roles.${role}.api`, "Protocol", protocol) : null));
  }
  cells.push(renderChip(role), renderNotes(role));
  return h("div", { class: "role-row", role: "group", "aria-label": role }, cells);
}

async function checkRole(role) {
  chips[role] = { ok: false, pending: true, message: "" };
  document.querySelector(`[data-chip="${role}"]`)?.replaceWith(renderChip(role));
  const r = await api("POST", `/api/check/${role}`);
  chips[role] = r.status === 200 ? r.json : { ok: false, message: failure(r) };
  document.querySelector(`[data-chip="${role}"]`)?.replaceWith(renderChip(role));
  document.querySelector(`[data-notes="${role}"]`)?.replaceWith(renderNotes(role));
}

async function findTools() {
  const r = await api("POST", "/api/detect");
  if (r.status !== 200) return banner(failure(r));
  state.detected = r.json;
  render();
  toast(`Found ${r.json.agents.length} tools and ${r.json.endpoints.length} endpoints`);
}

function rolesSection() {
  if (!cfg) return noConfig();
  const checkAll = async () => {
    for (const role of ROLES) await checkRole(role);
  };
  return h(
    "section",
    {},
    h("h2", { text: "Roles" }),
    h("p", { class: "lead", text: "Which tool does each job. Checks run on the saved file." }),
    ROLES.map(roleRow),
    saveBar([
      h("button", { type: "button", text: "Find tools again", onclick: findTools }),
      h("button", { type: "button", text: "Check all", onclick: checkAll }),
      dirty ? h("span", { class: "hint", text: "Unsaved changes. Checks use the saved file." }) : null,
    ]),
  );
}

function noConfig() {
  const file = state.workspace?.file ?? "";
  const init = state.workspace ? `${NAME} init --workspace ${/^[\w./:@~+-]+$/.test(file) ? file : JSON.stringify(file)}` : `${NAME} init`;
  return h("section", {}, h("h2", { text: "No config yet" }), h("p", { text: state.configError ?? "" }), h("p", { class: "hint", text: `Run ${init}, then reload this page.` }));
}

/* ---------- workspace members ---------- */

function membersSection() {
  const w = state.workspace;
  const row = (m) =>
    h("li", { class: "queue-item" }, h("p", { class: "prompt" }, h("strong", { text: m.name }), h("span", { class: "detail", text: m.repo })), h("div", { class: "meta" },
      h("span", { class: `chip ${m.clean === true ? "ok" : m.clean === false ? "warn" : ""}`, text: m.clean === true ? "clean" : m.clean === false ? "changed" : "unknown" }),
      h("span", { class: "hint", text: `branch ${m.branch ?? "detached"}` }),
      h("span", { class: "hint", text: m.tests?.command ? `tests: ${m.tests.command}` : "no test command" })));
  return h(
    "section",
    {},
    h("h2", { text: "Members" }),
    h("p", { class: "lead", text: `The repos in ${w.file}. A run works in a worktree of each one and leaves your own trees alone.` }),
    h("ul", { class: "queue-list" }, w.members.map(row)),
    w.notes.length ? [h("h3", { text: "Skipped folders" }), h("ul", {}, w.notes.map((n) => h("li", { text: n })))] : null,
  );
}

/* ---------- rules ---------- */

const tokensOf = (text) => Math.ceil(text.length / 4);
/** The drafts key of a rules file: its name, or in a workspace "<level>/<name>". */
const ruleKey = (level, name) => (level?.id ? `${level.id}/${name}` : name);
const LEVEL_LEAD = {
  personal: "Your own rules, for every run on this machine.",
  workspace: "Rules for every run in this workspace: what the product is and how its repos connect.",
};

function rulesSection() {
  const level = state.levels ? (state.levels.find((l) => l.id === levelTab) ?? state.levels[0]) : null;
  const files = level ? level.rules : state.rules;
  const key = (n) => ruleKey(level, n);
  const names = Object.keys(files);
  if (!names.includes(rulesTab)) rulesTab = names[0];
  const max = cfg?.rules.max_tokens;
  const area = h("textarea", { rows: 18, value: drafts[key(rulesTab)] ?? "", spellcheck: "false" });
  const count = h("p", { class: "count", "aria-live": "polite" });
  const update = () => {
    const n = tokensOf(area.value);
    count.textContent = max ? `${n} of ${max} tokens` : `${n} tokens`;
    count.classList.toggle("over", Boolean(max) && n > max);
  };
  area.addEventListener("input", () => {
    drafts[key(rulesTab)] = area.value;
    update();
  });
  update();
  const levelTabs = level
    ? h("div", { class: "tabs", role: "group", "aria-label": "Rules levels" }, state.levels.map((l) => h("button", { type: "button", "aria-pressed": String(l === level), text: l.title, onclick: () => ((levelTab = l.id), render()) })))
    : null;
  const where = level ? { level: level.id } : undefined;
  const tabs = h(
    "div",
    { class: "tabs", role: "group", "aria-label": "Rules files" },
    names.map((n) => h("button", { type: "button", "aria-pressed": String(n === rulesTab), text: n, onclick: () => ((rulesTab = n), render()) })),
  );
  const save = async () => {
    const r = await api("PUT", `/api/rules/${encodeURIComponent(rulesTab)}`, { text: area.value, ...where });
    if (r.status !== 200) return banner(failure(r));
    banner("");
    files[rulesTab] = r.json;
    toast("Saved");
  };
  const reset = async () => {
    if (!confirm(`Put the starter text back in ${rulesTab}? Your text in this file is replaced.`)) return;
    const r = await api("POST", `/api/rules/${encodeURIComponent(rulesTab)}/reset`, where);
    if (r.status !== 200) return banner(failure(r));
    banner("");
    files[rulesTab] = r.json;
    drafts[key(rulesTab)] = r.json.text;
    render();
    toast("Starter text restored");
  };
  return h(
    "section",
    {},
    h("h2", { text: "Rules" }),
    h("p", { class: "lead", text: "Plain text each tool reads before it works. The shared file goes to every role." }),
    levelTabs,
    level ? h("p", { class: "hint", text: `${LEVEL_LEAD[level.id] ?? `Rules for runs that include ${level.title}.`} Saved in ${level.dir}.` }) : null,
    level?.notes.length ? h("p", { class: "err", text: `Skipped: ${level.notes.join("; ")}` }) : null,
    tabs,
    field(null, `Rules for ${rulesTab}`, area),
    count,
    h("div", { class: "actions" }, h("button", { class: "primary", type: "button", text: "Save", onclick: save }), h("button", { type: "button", text: "Reset to starter", onclick: reset })),
  );
}

/* ---------- loop ---------- */

function numberInput(value, onchange, attrs = {}) {
  return h("input", { type: "number", value: value ?? "", ...attrs, onchange: (e) => onchange(e.target.value === "" ? null : Number(e.target.value)) });
}

function loopSection() {
  if (!cfg) return noConfig();
  const allow = h("textarea", {
    rows: 6,
    spellcheck: "false",
    value: cfg.verify.allow.join("\n"),
    onchange: (e) => {
      cfg.verify.allow = e.target.value.split("\n").map((l) => l.trim()).filter(Boolean);
      touch();
    },
  });
  const command = h("input", {
    type: "text",
    value: cfg.tests.command ?? "",
    onchange: (e) => {
      cfg.tests.command = e.target.value.trim() || null;
      touch();
    },
  });
  /** In a workspace each member has its own test command; an empty box leaves it to the member's own config. */
  const memberTest = (m) => {
    const input = h("input", { type: "text", value: cfg.tests.members?.[m.name] ?? "", onchange: (e) => {
      const v = e.target.value.trim();
      cfg.tests.members ??= {};
      if (v) cfg.tests.members[m.name] = v;
      else delete cfg.tests.members[m.name];
      touch();
    } });
    return field(`tests.members.${m.name}`, `Test command for ${m.name}`, input, `Leave empty to use the command in ${m.name}'s own .pairloop/config.yaml.`);
  };
  cfg.worktree ??= { default: false, setup: null, link: [] };
  cfg.parallel ??= { max: 2 };
  const setup = h("input", {
    type: "text",
    value: cfg.worktree.setup ?? "",
    onchange: (e) => {
      cfg.worktree.setup = e.target.value.trim() || null;
      touch();
    },
  });
  const link = h("textarea", {
    rows: 3,
    spellcheck: "false",
    value: (cfg.worktree.link ?? []).join("\n"),
    onchange: (e) => {
      cfg.worktree.link = e.target.value.split("\n").map((l) => l.trim()).filter(Boolean);
      touch();
    },
  });
  return h(
    "section",
    {},
    h("h2", { text: "Loop" }),
    h("p", { class: "lead", text: "How many times the loop fixes what the reviewer finds, and how it checks the work." }),
    field("loop.max_fix_rounds", "Fix rounds", numberInput(cfg.loop.max_fix_rounds, (v) => ((cfg.loop.max_fix_rounds = v), touch()), { min: 0, max: 5, step: 1 }), "0 to 5. Zero means one build and one review."),
    checkbox("Difficulty gate", cfg.loop.difficulty_gate, (v) => ((cfg.loop.difficulty_gate = v), touch()), "loop.difficulty_gate"),
    h("p", { class: "hint", text: "A plan marked hard skips the implementer and goes to escalation." }),
    checkbox("Verify findings", cfg.loop.verify_findings, (v) => ((cfg.loop.verify_findings = v), touch()), "loop.verify_findings"),
    h("p", { class: "hint", text: "A must-fix counts only if its check fails. Otherwise it drops to should-fix." }),
    field("loop.max_must_fix", "Max must-fix findings", numberInput(cfg.loop.max_must_fix, (v) => ((cfg.loop.max_must_fix = v), touch()), { min: 1, step: 1 }), "At most this many findings stay must-fix."),
    state.workspace ? state.workspace.members.map(memberTest) : field("tests.command", "Test command", command, "Leave empty to skip tests."),
    field("tests.timeout_s", "Test timeout in seconds", numberInput(cfg.tests.timeout_s, (v) => ((cfg.tests.timeout_s = v), touch()), { min: 1, step: 1 })),
    h("h3", { text: "Worktrees and parallel runs" }),
    state.workspace ? h("p", { class: "hint", text: "A workspace run always works in worktrees, one per member. Apply puts each result in its repo." }) : [
      checkbox("Run in a worktree by default", cfg.worktree.default, (v) => ((cfg.worktree.default = v), touch()), "worktree.default"),
      h("p", { class: "hint", text: "A worktree run works in its own copy of the repo, so you can keep editing. Apply puts its result in your tree." }),
    ],
    field("worktree.setup", "Worktree setup command", setup, "One shell command that runs in a new worktree before planning, such as npm ci. Leave empty for none."),
    field("worktree.link", "Linked folders", link, "One path per line. These ignored folders, such as node_modules, are linked from your project into each worktree."),
    field("parallel.max", "Runs at once", numberInput(cfg.parallel.max, (v) => ((cfg.parallel.max = v), touch()), { min: 1, max: 8, step: 1 }), "1 to 8 worktree runs at the same time. Local models share one machine, so the default is 2."),
    field("verify.allow", "Check allow list", allow, "One command prefix per line. A reviewer check runs only if it starts with one of these."),
    saveBar(),
  );
}

/* ---------- queue ---------- */

/** One queue item as the strings and flags its row shows. The text is the prompt's first line, shown as plain text. */
export function queueRow(item) {
  const at = new Date(item.added_at);
  return {
    id: item.id,
    state: item.state,
    text: item.headline ?? String(item.prompt ?? "").trim().split(/\r?\n/)[0],
    added: Number.isNaN(at.getTime()) ? "—" : at.toLocaleString(),
    run: item.run_id ?? "",
    canRemove: item.state === "waiting",
  };
}

export function queueSummary(q) {
  const count = (state) => q.items.filter((i) => i.state === state).length;
  if (q.items.length === 0) return "Nothing is waiting.";
  return `${count("waiting")} waiting, ${count("running")} running. ${q.worker ? "A worker is running." : "No worker is running."}`;
}

async function loadQueue() {
  const r = await api("GET", "/api/queue");
  if (r.status === 200) queue = r.json;
  else if ($("banner").textContent !== failure(r)) banner(failure(r));
  return r.status === 200;
}

async function removeItem(id) {
  const r = await api("DELETE", `/api/queue/${encodeURIComponent(id)}`);
  if (r.status !== 200) banner(failure(r));
  else banner("");
  await loadQueue();
  drawQueue();
}

async function startWorking() {
  const r = await api("POST", "/api/queue/work");
  if (r.status !== 200) banner(failure(r));
  else if (!r.json.started) banner(r.json.message ?? "The worker did not start.");
  else (banner(""), toast("Worker started"));
  await loadQueue();
  drawQueue();
}

/** The list and the Start button: redrawn on their own, so a prompt being typed is never lost. */
function drawQueue() {
  const box = $("queue-box");
  if (!box) return;
  const rows = queue.items.map((item) => {
    const x = queueRow(item);
    return h(
      "li",
      { class: "queue-item" },
      h("p", { class: "prompt", text: x.text }),
      h(
        "div",
        { class: "meta" },
        h("span", { class: `chip ${x.state === "running" ? "warn" : ""}`, text: x.state }),
        x.canRemove ? h("button", { type: "button", text: "Remove", "aria-label": `Remove ${x.id}`, onclick: () => removeItem(x.id) }) : null,
        h("span", { class: "hint id", text: x.run ? `${x.id}, run ${x.run}` : x.id }),
      ),
    );
  });
  const waiting = queue.items.some((i) => i.state === "waiting");
  box.replaceChildren(
    ...[
      h("p", { class: "lead", text: queueSummary(queue) }),
      h("div", { class: "actions" }, h("button", { class: "primary", type: "button", text: "Start working", disabled: queue.worker || !waiting, onclick: startWorking }), queue.worker ? h("span", { class: "hint", text: "A worker is running. It stops when the queue is empty." }) : null),
      rows.length ? h("ul", { class: "queue-list" }, rows) : null,
      queue.skipped?.length ? h("p", { class: "err", text: `Skipped files in .pairloop/queue: ${queue.skipped.join("; ")}` }) : null,
    ].filter(Boolean),
  );
}

function queueSection() {
  const prompt = h("textarea", { rows: 4, maxlength: 20000, spellcheck: "false", placeholder: "Describe what to build" });
  const add = async () => {
    const r = await api("POST", "/api/queue", { prompt: prompt.value });
    if (r.status !== 200) return banner(failure(r));
    banner("");
    prompt.value = "";
    toast("Added to the queue");
    await loadQueue();
    drawQueue();
  };
  clearInterval(queueTimer);
  queueTimer = setInterval(async () => {
    if (await loadQueue()) drawQueue();
  }, 4000);
  return h(
    "section",
    {},
    h("h2", { text: "Queue" }),
    h("p", { class: "lead", text: "Prompts that run later, each in its own worktree. Start working runs as many as the parallel setting allows, then stops." }),
    field(null, "New prompt", prompt, "Up to 20,000 characters."),
    h("div", { class: "actions" }, h("button", { type: "button", text: "Add to queue", onclick: add })),
    h("div", { id: "queue-box" }),
  );
}

/* ---------- runs ---------- */

/** The buttons a run row offers: a worktree run that is over and not yet applied or discarded can be applied or dropped. */
export function runActions(r) {
  return r.worktree && !["running", "applied", "discarded"].includes(r.state) ? ["Apply", "Discard"] : [];
}

const SETTLE = {
  Apply: ["/apply", (id, only) => {
    if (only) return `Apply the ${only} part of run ${id} to ${only}'s working tree? Nothing is staged or committed. The other members are left as they are.`;
    if (state.workspace) return `Apply run ${id} to each member's working tree? Nothing is staged or committed, and its worktrees are removed afterwards.`;
    return `Apply run ${id} to your working tree? Nothing is staged or committed, and its worktree is removed afterwards.`;
  }, "Applied"],
  Discard: ["/discard", (id) => `Discard run ${id}? ${state.workspace ? "Its worktrees and the changes in them are" : "Its worktree and the changes in it are"} deleted. The run folder stays.`, "Discarded"],
};

/** Apply or Discard a run; `only` applies one member of a workspace run and keeps the run open. */
async function settleRun(id, verb, only) {
  const [path, ask, done] = SETTLE[verb];
  if (!confirm(ask(id, only))) return;
  const r = await api("POST", `/api/runs/${encodeURIComponent(id)}${path}`, only ? { only } : undefined);
  if (r.status !== 200) {
    banner(failure(r));
    window.scrollTo(0, 0);
    return;
  }
  banner("");
  toast(done);
  await refresh();
  if (only) return openRunById(id);
  if (openRun) openRun = null;
  render(true);
}

const settleButtons = (r) => runActions(r).map((verb) => h("button", { type: "button", text: verb, "aria-label": `${verb} ${r.id}`, onclick: () => settleRun(r.id, verb) }));

export function formatDuration(total) {
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return "—";
  const t = Math.round(total);
  const hrs = Math.floor(t / 3600);
  const min = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return hrs ? `${hrs}h ${min}m ${sec}s` : min ? `${min}m ${sec}s` : `${sec}s`;
}

export function formatCost(usd) {
  return typeof usd === "number" && Number.isFinite(usd) ? `$${usd === 0 || usd >= 0.01 ? usd.toFixed(2) : usd.toFixed(4)}` : "—";
}

/** What a running run is doing, by the step its status names. */
const STEP_WORDS = { plan: "planning", gate: "checking the plan", build: "building", test: "testing", review: "reviewing", fix: "fixing", escalate: "escalated", final_review: "final review" };

/** The state cell's words: a running run says its step and how long that step has taken, a paused one when its limit resets. */
function stateWords(r) {
  if (r.state === "paused" && r.resets_at) return `paused until ${new Date(r.resets_at).toLocaleString()}`;
  if (r.state === "running" && r.current) return `running: ${STEP_WORDS[r.current.step] ?? r.current.step}, ${formatDuration(r.current.seconds)}`;
  return r.state;
}

/** One run as the strings its table row shows. Start time, and when a paused run's limit resets, are in the viewer's local time. */
export function runRow(r) {
  const at = new Date(r.started_at);
  return {
    id: r.id,
    state: stateWords(r),
    verdict: r.verdict ?? "—",
    started: Number.isNaN(at.getTime()) ? "—" : at.toLocaleString(),
    duration: formatDuration(r.duration_s),
    rounds: String(r.round),
    cost: formatCost(r.cost_usd) + (typeof r.cash_usd === "number" ? ` (${formatCost(r.cash_usd)} cash)` : ""),
  };
}

/** While the runs list is on screen, it is read again every few seconds so a running run's step and time stay current. */
function watchRuns() {
  clearInterval(runsTimer);
  runsTimer = setInterval(async () => {
    if (section !== "runs" || openRun) return clearInterval(runsTimer);
    const r = await api("GET", "/api/runs");
    if (r.status !== 200 || section !== "runs" || openRun) return;
    state.runs = r.json.runs;
    render();
  }, 4000);
}

function runsSection() {
  if (openRun) return runDetail();
  watchRuns();
  const rows = state.runs.map((r) => {
    const x = runRow(r);
    return h(
      "tr",
      {},
      h("th", { scope: "row" }, h("button", { type: "button", onclick: () => openRunById(r.id), text: x.id })),
      h("td", {}, x.state, r.worktree ? h("span", { class: "wt", text: r.members ? r.members.join(", ") : "worktree" }) : null),
      h("td", { text: x.verdict }),
      h("td", { text: x.started }),
      h("td", { text: x.duration }),
      h("td", { text: x.rounds }),
      h("td", { text: x.cost }),
    );
  });
  const head = ["Run", "State", "Verdict", "Started", "Duration", "Rounds", "Cost"].map((t) => h("th", { scope: "col", text: t }));
  const table = h("div", { class: "table-wrap" }, h("table", { class: "runs" }, h("thead", {}, h("tr", {}, head)), h("tbody", {}, rows)));
  const lead = `The latest runs in this ${state.workspace ? "workspace" : "repo"}, newest first.`;
  return h("section", {}, h("h2", { text: "Runs" }), h("p", { class: "lead", text: lead }), rows.length ? table : h("p", { text: "No runs yet." }));
}

async function openRunById(id) {
  const r = await api("GET", `/api/runs/${encodeURIComponent(id)}`);
  if (r.status !== 200) return banner(failure(r));
  banner("");
  openRun = { id, ...r.json };
  render(true);
}

/** The files of a run as { title, text } in reading order: prompt, plan, then the rest by name. */
export function runSections(files) {
  const order = (n) => (n === "prompt.md" ? 0 : n === "plan.md" ? 1 : 2);
  return Object.keys(files)
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((title) => ({ title, text: String(files[title]) }));
}

/** One restore button per snapshot: "Restore round <n>" for a round, "Restore <label>" for the others. */
export function snapshotButtons(id, status) {
  const rounds = status.rounds ?? [];
  return Object.keys(status.snapshots ?? {}).map((label) => {
    const r = rounds.find((x) => x.label === label);
    const what = r ? `round ${r.round}` : label;
    return {
      label,
      text: `Restore ${what}`,
      confirm: `Put the working tree back to ${what} of ${id}? The current tree is kept as a before-restore snapshot.`,
    };
  });
}

function runDetail() {
  const { id, status, files } = openRun;
  const summary = state.runs.find((r) => r.id === id);
  const settle = summary ? settleButtons(summary) : [];
  const canApply = settle.length > 0;
  /** A workspace run's members: what changed in each, and Apply for one member until it is applied. */
  const member = (m) => [
    h("div", { class: "snap" }, h("strong", { text: m.name }), m.applied ? h("span", { class: "chip ok", text: "applied" }) : canApply ? h("button", { type: "button", text: `Apply ${m.name}`, onclick: () => settleRun(id, "Apply", m.name) }) : null),
    m.changes === null ? null : h("pre", { text: m.changes || "No changes." }),
  ];
  const restore = async (b) => {
    if (!confirm(b.confirm)) return;
    const label = b.label;
    const r = await api("POST", `/api/runs/${encodeURIComponent(id)}/restore/${encodeURIComponent(label)}`);
    if (r.status !== 200) return banner(failure(r));
    banner("");
    toast(r.json.message ?? "Restored");
  };
  const snaps = snapshotButtons(id, status);
  return h(
    "section",
    {},
    h("button", { type: "button", text: "Back to runs", onclick: () => ((openRun = null), render(true)) }),
    h("h2", { text: id }),
    h("p", { class: "lead", text: `${status.state}, round ${status.round}${status.reason ? `: ${status.reason}` : ""}` }),
    settle.length ? h("div", { class: "actions" }, settle) : null,
    openRun.members ? [h("h3", { text: "Members" }), openRun.members.map(member)] : null,
    runSections(files).flatMap((x) => [h("h3", { text: x.title }), h("pre", { text: x.text })]),
    h("h3", { text: "Snapshots" }),
    snaps.length
      ? snaps.map((b) => h("div", { class: "snap" }, h("span", { text: b.label }), h("button", { type: "button", text: b.text, onclick: () => restore(b) })))
      : h("p", { class: "hint", text: "This run took no snapshots." }),
  );
}

/* ---------- shell ---------- */

/** Focusable controls of a region, in page order; used to put focus back where it was after a redraw. */
const focusables = (root) => [...root.querySelectorAll("button, input, select, textarea")];

/** Redraws the page. Focus returns to the same control, or to the heading when the view itself changed. */
function render(newView = false) {
  if (section !== "queue") clearInterval(queueTimer);
  if (section !== "runs" || openRun) clearInterval(runsTimer);
  const nav = $("nav");
  const active = document.activeElement;
  const region = [nav, $("content")].find((r) => r.contains(active));
  const index = region ? focusables(region).indexOf(active) : -1;
  const sections = state.workspace ? [["members", "Members"], ...SECTIONS] : SECTIONS;
  nav.replaceChildren(...sections.map(([id, text]) => h("li", {}, h("button", { type: "button", text, "aria-current": id === section ? "page" : undefined, onclick: () => go(id) }))));
  const views = { members: membersSection, roles: rolesSection, rules: rulesSection, loop: loopSection, queue: queueSection, runs: runsSection };
  $("content").replaceChildren(views[section]());
  if (section === "queue") loadQueue().then(drawQueue);
  showErrors();
  if (newView) {
    const head = $("content").querySelector("h2");
    head?.setAttribute("tabindex", "-1");
    head?.focus();
  } else if (index >= 0) focusables(region === nav ? nav : $("content"))[index]?.focus();
}

function go(id) {
  section = id;
  if (id === "runs") openRun = null;
  render();
}

if (inBrowser) {
  try {
    await refresh();
    if (state) {
      if (state.configError) banner(state.configError);
      render();
    }
  } catch (e) {
    banner(`Could not load settings: ${e instanceof Error ? e.message : String(e)}`);
  }
}
