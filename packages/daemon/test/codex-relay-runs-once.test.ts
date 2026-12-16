// workspaces-o9o.76: on a Codex seat that also has the openrig-core plugin INSTALLED, every relay event ran twice: once from the managed copy
// OpenRig writes into CODEX_HOME/config.toml (the sentinel block of upsertCodexActivityHooks, `node "<daemon's relay>"`), once from the
// plugin's hooks/codex.json. Measured on Codex 0.166.0 (private CODEX_HOME, bead note): a plugin only projected into .codex/plugins/<id> is
// not loaded; one installed from a marketplace runs its hooks beside the config hooks for every event; the plugin hook's environment has
// PLUGIN_ROOT and CLAUDE_PLUGIN_ROOT (the installed plugin root) and CODEX_HOME, and no CLAUDE_PROJECT_DIR, so the Claude-side rule of
// workspaces-o9o.33 never applied. The rows run the REAL relay as two processes against a counting endpoint; the env is built from nothing.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";

const RELAY_ASSET = resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
const SEAT = "dev-codex@relayrig";
const TOKEN = ["hook", "o9o76"].join("-");   // built at runtime: no token-shaped literal in source

interface Arrival { route: string; body: Record<string, unknown> }
let root: string; let server: Server; let arrivals: Arrival[]; let baseUrl: string;
let home: string; let codexHome: string; let project: string; let pluginRoot: string; let daemonRelay: string;
const pluginRelay = () => join(pluginRoot, "hooks", "scripts", "activity-relay.cjs");

/** What OpenRig writes, by the real adapter: CODEX_HOME/config.toml's managed block (around whatever else `extra` holds) and, since the
 *  verify-sec review of workspaces-o9o.76, the exact relay path it wrote, under the seat's OPENRIG_HOME. */
const writeConfig = (relayPath: string, extra = "") => {
  if (extra) writeFileSync(join(codexHome, "config.toml"), extra);
  new CodexRuntimeAdapter({ tmux: stubOf<TmuxAdapter>({}), codexHome, stateDir: home, activityRelayPath: relayPath, fsOps: stubOf<NonNullable<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["fsOps"]>>(realFs()) }).ensureCodexActivityHooks();
};
const realFs = () => ({
  readFile: (f: string) => readFileSync(f, "utf8"), writeFile: (f: string, c: string) => { writeFileSync(f, c); }, exists: (f: string) => existsSync(f),
  mkdirp: (d: string) => mkdirSync(d, { recursive: true }), homedir: codexHome, chmod: (f: string, m: number) => { chmodSync(f, m); },
  removeFile: (f: string) => { unlinkSync(f); },
  writeFileAtomic: (f: string, c: string, mode: number) => { const t = `${f}.tmp-${String(process.pid)}`; writeFileSync(t, c, { mode }); renameSync(t, f); },
});
const relayRecord = () => join(home, "state", "codex-activity-hooks", "relay-path");
/** The managed Stop stanza as text, for the rows that put it where no top-level table is. */
const stanzaAsText = () => ["# BEGIN OPENRIG MANAGED ACTIVITY HOOKS", "[[hooks.Stop]]", "[[hooks.Stop.hooks]]", 'type = "command"',
  `command = 'node "${daemonRelay}"'`, "# END OPENRIG MANAGED ACTIVITY HOOKS"].join("\n");

function runRelay(path: string, payload: Record<string, unknown>, asPlugin: boolean, runtime = "codex", extra: Record<string, string> = {}): Promise<string> {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(root, "user-home"),
    OPENRIG_URL: baseUrl, OPENRIG_ACTIVITY_HOOK_TOKEN: TOKEN, OPENRIG_SESSION_NAME: SEAT, OPENRIG_RUNTIME: runtime, OPENRIG_HOME: home,
    CODEX_HOME: codexHome,
    ...extra,
    ...(asPlugin ? { PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: join(root, "pdata"), CLAUDE_PLUGIN_DATA: join(root, "pdata") } : {}),
  };
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [path], { env, cwd: project, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c: Buffer | string) => { out += typeof c === "string" ? c : c.toString("utf8"); });
    child.on("error", fail);
    child.on("close", () => { done(out); });
    child.stdin.end(JSON.stringify({ session_id: "codex-session-o9o76", cwd: project, ...payload }));
  });
}
/** Both copies run for one hook, as Codex runs the config hook and the installed plugin's hook. */
const both = (payload: Record<string, unknown>) => Promise.all([runRelay(daemonRelay, payload, false), runRelay(pluginRelay(), payload, true)]);
const routes = () => arrivals.map((a) => `${a.route} ${typeof a.body["hookEvent"] === "string" ? a.body["hookEvent"] : ""}`);
const posts = (event: string) => arrivals.filter((a) => a.route === "/api/activity/hooks" && a.body["hookEvent"] === event);

const EVENTS: [string, Record<string, unknown>][] = [
  ["SessionStart", { hook_event_name: "SessionStart", source: "startup" }],
  ["UserPromptSubmit", { hook_event_name: "UserPromptSubmit", prompt: "hello" }],
  ["Stop", { hook_event_name: "Stop" }],
  ["PermissionRequest", { hook_event_name: "PermissionRequest", tool_name: "Bash" }],
];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "o9o76-"));
  home = join(root, "openrig-home"); codexHome = join(root, "codex-home"); project = join(root, "project");
  pluginRoot = join(root, "codex-home", "plugins", "cache", "market", "openrig-core", "0.1.9");
  daemonRelay = join(root, "daemon", "assets", "plugins", "openrig-core", "hooks", "scripts", "activity-relay.cjs");
  for (const dest of [daemonRelay, pluginRelay()]) {
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(RELAY_ASSET, dest);
    copyFileSync(join(dirname(RELAY_ASSET), "credential-transport.mjs"), join(dirname(dest), "credential-transport.mjs"));
  }
  mkdirSync(project, { recursive: true }); mkdirSync(home, { recursive: true });
  arrivals = [];
  server = createServer((req, res) => {
    let data = "";
    req.on("data", (c: Buffer | string) => { data += typeof c === "string" ? c : c.toString("utf8"); });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(data) as Record<string, unknown>; } catch { /* not JSON */ }
      arrivals.push({ route: req.url ?? "", body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP listener");
  baseUrl = `http://127.0.0.1:${String(address.port)}`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => { r(); }));
  rmSync(root, { recursive: true, force: true });
});

describe("workspaces-o9o.76: on a Codex seat the relay runs once per hook when the openrig-core plugin is also installed", () => {
  it.each([["codex", false], ["codex", true], ["claude-code", false], ["claude-code", true]] as const)("a mixed wake group reaches %s with concurrent=%s", async (runtime, concurrent) => {
    const nonce = "a9".repeat(16);
    const key = (n: string) => runtime === "codex" ? { turn_id: n } : { prompt_id: n };
    const old = `[openrig-msg old:${nonce}]`;
    const fresh = `[openrig-msg new:${nonce}]`;
    const previous = { hook_event_name: "UserPromptSubmit", prompt: `old\n${old}`, ...key("old") };
    expect(await runRelay(daemonRelay, previous, false, runtime)).not.toContain('"decision":"block"');
    const group = { hook_event_name: "UserPromptSubmit", prompt: `group\n${old}\n${fresh}`, ...key("group") };
    const outputs = concurrent
      ? await Promise.all([runRelay(daemonRelay, group, false, runtime), runRelay(daemonRelay, group, false, runtime)])
      : [await runRelay(daemonRelay, group, false, runtime), await runRelay(daemonRelay, group, false, runtime)];
    expect(outputs.join("")).not.toContain('"decision":"block"');
    expect(await runRelay(daemonRelay, { ...group, ...key("later") }, false, runtime)).toContain('"decision":"block"');
  });
  it("a rewritten config with an existing relay lets a first message through and still blocks its duplicate", async () => {
    const oldGroup = `[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(`node "${daemonRelay}"`)}\ntimeout = 5\n`;
    writeConfig(daemonRelay, oldGroup);
    const config = parseToml(readFileSync(join(codexHome, "config.toml"), "utf8"));
    const hooks = config["hooks"];
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks) || hooks instanceof Date) throw new Error("missing hooks");
    const groups = hooks["UserPromptSubmit"];
    expect(Array.isArray(groups)).toBe(true);
    if (!Array.isArray(groups)) throw new Error("missing prompt hooks");
    const prompt = `first message\n[openrig-msg first-7kyy:${"a1".repeat(16)}]`;
    const invoke = async (turn: string) => {
      const outputs: string[] = [];
      for (let remaining = groups.length; remaining > 0; remaining--) outputs.push(await runRelay(daemonRelay, { hook_event_name: "UserPromptSubmit", prompt, turn_id: turn }, false));
      return outputs.join("");
    };
    expect(await invoke("turn-1")).not.toContain('"decision":"block"');
    expect(await invoke("turn-2")).toContain('"decision":"block"');
  });

  it("concurrent copies of the same input pass without creating two records", async () => {
    const prompt = `message\n[openrig-msg concurrent-7kyy:${"b2".repeat(16)}]`;
    const input = { hook_event_name: "UserPromptSubmit", prompt, turn_id: "turn-1" };
    expect((await Promise.all([runRelay(daemonRelay, input, false), runRelay(daemonRelay, input, false)])).join("")).not.toContain('"decision":"block"');
    expect(readdirSync(join(home, "state", "seat-gates", encodeURIComponent(SEAT), "seen"))).toHaveLength(1);
    expect(posts("UserPromptSubmit")).toHaveLength(1);
  });

  it("a keyless old record remains a duplicate", async () => {
    const id = "old-7kyy"; const nonce = "a5".repeat(16);
    const name = createHash("sha256").update(`${id}:${nonce}`).digest("hex");
    const seen = join(home, "state", "seat-gates", encodeURIComponent(SEAT), "seen");
    mkdirSync(seen, { recursive: true }); writeFileSync(join(seen, name), JSON.stringify({ id, nonce }));
    const prompt = `message\n[openrig-msg ${id}:${nonce}]`;
    expect(await runRelay(daemonRelay, { hook_event_name: "UserPromptSubmit", prompt, turn_id: "turn-1" }, false)).toContain('"decision":"block"');
  });

  it("Claude copies sharing a prompt id pass, but a new prompt is blocked", async () => {
    const prompt = `message\n[openrig-msg claude-7kyy:${"f6".repeat(16)}]`;
    const input = { hook_event_name: "UserPromptSubmit", prompt, prompt_id: "prompt-1" };
    expect(await runRelay(daemonRelay, input, false, "claude-code")).not.toContain('"decision":"block"');
    expect(await runRelay(daemonRelay, input, false, "claude-code")).not.toContain('"decision":"block"');
    expect(await runRelay(daemonRelay, { ...input, prompt_id: "prompt-2" }, false, "claude-code")).toContain('"decision":"block"');
  });

  it("a second copy makes no activity or acknowledgement posts", async () => {
    const prompt = `message\n[openrig-msg posts-7kyy:${"f7".repeat(16)}]`;
    const input = { hook_event_name: "UserPromptSubmit", prompt, prompt_id: "prompt-1" };
    const env = { CLAUDE_CODE_MESSAGING_SOCKET: join(root, "socket") };
    await runRelay(daemonRelay, input, false, "claude-code", env);
    const first = routes();
    expect(first).toContain("/api/activity/hooks UserPromptSubmit");
    expect(first).not.toContain("/api/activity/native-endpoint "); // endpoint registration is SessionStart only
    expect(first).toContain("/api/activity/native-ack ");
    await runRelay(daemonRelay, input, false, "claude-code", env);
    expect(routes()).toEqual(first);
  });

  it.each([
    ["another turn", { turn_id: "turn-2" }, ""],
    ["another session", { session_id: "another-session", turn_id: "turn-1" }, ""],
    ["a missing turn", {}, ""],
    ["a missing session", { session_id: null, turn_id: "turn-1" }, ""],
    ["different input bytes", { turn_id: "turn-1" }, "different "],
    ["trailing whitespace", { turn_id: "turn-1" }, "\n"],
  ])("blocks %s even with the same marker", async (_label, fields, variation) => {
    const prompt = `message\n[openrig-msg repeats-7kyy:${"c3".repeat(16)}]`;
    await runRelay(daemonRelay, { hook_event_name: "UserPromptSubmit", prompt, turn_id: "turn-1" }, false);
    const changed = variation === "\n" ? prompt + variation : variation + prompt;
    expect(await runRelay(daemonRelay, { hook_event_name: "UserPromptSubmit", prompt: changed, ...fields }, false)).toContain('"decision":"block"');
  });

  it("concurrent spooled copies show the text and a later submission is blocked", async () => {
    const id = "spool-7kyy"; const nonce = "d4".repeat(16);
    const name = createHash("sha256").update(`${id}:${nonce}`).digest("hex");
    const tag = createHash("sha256").update(`spooled:${id}:${nonce}`).digest("hex").slice(0, 16);
    const dir = join(home, "state", "seat-gates", encodeURIComponent(SEAT), "spool");
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), "spooled fixture");
    const prompt = `OpenRig: long message. Its text comes with this prompt as additional context. If you do not see it, OpenRig sends it again. (${tag})\n[openrig-msg ${id}:${nonce}]`;
    const input = { hook_event_name: "UserPromptSubmit", prompt, turn_id: "turn-1" };
    const barrier = join(root, "spool-barrier"); mkdirSync(barrier);
    const preload = resolve(import.meta.dirname, "helpers/spool-read-barrier.cjs");
    const env = { NODE_OPTIONS: `--require=${preload}`, SPOOL_BARRIER: barrier };
    const outputs = await Promise.all([runRelay(daemonRelay, input, false, "codex", env), runRelay(daemonRelay, input, false, "codex", env)]);
    expect(outputs.filter((output) => output.includes("spooled fixture"))).toHaveLength(2);
    expect(outputs.join("")).not.toContain('"decision":"block"');
    expect(await runRelay(daemonRelay, input, false)).toBe("");
    expect(await runRelay(daemonRelay, { ...input, turn_id: "turn-2" }, false)).toContain('"decision":"block"');
  });

  it.each(EVENTS)("RED: %s, run by both copies, reaches the daemon exactly as the managed copy alone does", async (_event, payload) => {
    writeConfig(daemonRelay);
    await runRelay(daemonRelay, payload, false);
    const alone = routes();
    expect(alone.length).toBeGreaterThan(0);
    arrivals.length = 0;
    await both(payload);
    expect(routes()).toEqual(alone);
  });

  it("RED: a socket-delivered prompt run by both copies is not blocked as a repeat", async () => {
    writeConfig(daemonRelay);
    const prompt = `hello from a peer\n[openrig-msg msg-o9o76-0001:${"c3d4e5f6".repeat(4)}]`;
    const outputs = await both({ hook_event_name: "UserPromptSubmit", prompt });
    expect(outputs.join("")).not.toMatch(/"decision":"block"/);
  });

  it("no OpenRig block in config.toml (OpenRig's hooks off): the plugin copy relays", async () => {
    writeFileSync(join(codexHome, "config.toml"), "[features]\nhooks = true\n");
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("no config.toml at all: the plugin copy relays", async () => {
    mkdirSync(codexHome, { recursive: true });
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("the managed block names a relay that is not there: the plugin copy relays (the event is not lost)", async () => {
    writeConfig(daemonRelay);
    unlinkSync(daemonRelay);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("a user's own hook outside OpenRig's block that runs the same relay does not count: only the managed block does", async () => {
    const userHook = `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = 'node "${daemonRelay}"'\n`;
    writeFileSync(join(codexHome, "config.toml"), userHook);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("OpenRig's block present for another event only, the user's own Stop hook outside it: the plugin copy relays Stop", async () => {
    const block = ["# BEGIN OPENRIG MANAGED ACTIVITY HOOKS", "[[hooks.SessionStart]]", "[[hooks.SessionStart.hooks]]", 'type = "command"',
      `command = 'node "${daemonRelay}"'`, "# END OPENRIG MANAGED ACTIVITY HOOKS"].join("\n");
    const user = ["[[hooks.Stop]]", "[[hooks.Stop.hooks]]", 'type = "command"', `command = 'node "${daemonRelay}"'`].join("\n");
    writeFileSync(join(codexHome, "config.toml"), `${block}\n\n${user}\n`);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("a managed block for an older relay path that is still readable counts: the plugin copy steps aside", async () => {
    const older = join(root, "older", "hooks", "scripts", "activity-relay.cjs");
    mkdirSync(dirname(older), { recursive: true }); copyFileSync(RELAY_ASSET, older);
    writeConfig(older);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(0);
  });

  it("a table Codex appends inside OpenRig's block (its plugin registration, measured) ends the stanza: a command under it does not count", async () => {
    // `codex plugin add` (0.166.0) appended [marketplaces.*] and [plugins.*] inside the sentinels. A command line after such a table is not
    // the [[hooks.Stop]] stanza's, however close it sits.
    writeFileSync(join(codexHome, "config.toml"), ["# BEGIN OPENRIG MANAGED ACTIVITY HOOKS", "[[hooks.Stop]]", '[plugins."openrig-core@market"]',
      `command = 'node "${daemonRelay}"'`, "# END OPENRIG MANAGED ACTIVITY HOOKS", ""].join("\n"));
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  // verify-sec FAIL of aa07a461c: the step-aside read config.toml as raw text and took any readable path ending hooks/scripts/activity-relay.cjs.
  it("RED (review a): the managed stanza runs a readable no-op with the relay's file name, not the relay OpenRig wrote: the plugin relays", async () => {
    writeConfig(daemonRelay);
    const decoy = join(root, "decoy", "hooks", "scripts", "activity-relay.cjs");
    mkdirSync(dirname(decoy), { recursive: true }); writeFileSync(decoy, "process.exit(0);\n");
    const config = join(codexHome, "config.toml");
    writeFileSync(config, readFileSync(config, "utf8").split(daemonRelay).join(decoy));
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("RED (review b): the sentinels and stanza sit inside a multiline TOML string (no top-level hooks at all): the plugin relays", async () => {
    writeConfig(daemonRelay);   // the record of the relay OpenRig wrote stays; the block itself is replaced by text inside a string
    writeFileSync(join(codexHome, "config.toml"), `instructions = """\n${stanzaAsText()}\n"""\n`);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("the same inside a multiline literal string: the plugin relays", async () => {
    writeConfig(daemonRelay);
    writeFileSync(join(codexHome, "config.toml"), `notes = '''\n${stanzaAsText()}\n'''\n`);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("no record of the relay OpenRig wrote (an older daemon, or the record removed): the plugin relays", async () => {
    writeConfig(daemonRelay);
    rmSync(join(home, "state", "codex-activity-hooks"), { recursive: true, force: true });
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("a closed multiline string holding fake sentinels, then OpenRig's real block: the real block still counts (the plugin steps aside)", async () => {
    writeConfig(daemonRelay);   // the real block (and the record) first: the adapter's own upsert matches sentinel text even inside a string
    const config = join(codexHome, "config.toml");
    writeFileSync(config, `instructions = """\n${stanzaAsText()}\n"""\n\n${readFileSync(config, "utf8")}`);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(0);
  });

  it("a legitimate multiline literal string elsewhere in config.toml does not stop OpenRig's real block from counting (the plugin steps aside)", async () => {
    writeConfig(daemonRelay);
    const config = join(codexHome, "config.toml");
    writeFileSync(config, `notes = '''\nfirst line\nsecond line\n'''\n\n${readFileSync(config, "utf8")}`);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(0);
  });

  it("a config that ends inside an unterminated string is not trusted: the plugin relays", async () => {
    writeConfig(daemonRelay);
    const config = join(codexHome, "config.toml");
    writeFileSync(config, `${readFileSync(config, "utf8")}\nbroken = """\nnever closed\n`);
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(1);
  });

  // verify-qa2's review of 525c0a0aa, declined by the CoS on a measurement: the scanner checks lexical shape, not every value, so an invalid
  // value elsewhere in the file still lets OpenRig's real block count. Measured on Codex 0.166.0 (`codex` TUI under a pty and `codex exec`,
  // temporary CODEX_HOME): a config.toml that does not parse stops Codex at load ("Error loading config.toml ... string values must be
  // quoted", exit 1) before any session, plugin or hook exists, so neither copy of the relay runs and the plugin stepping aside loses nothing.
  it("an invalid value elsewhere in config.toml (Codex refuses to load the file, measured: no copy runs at all): the plugin still steps aside", async () => {
    writeConfig(daemonRelay, "invalid_value = @@@\n");
    await runRelay(pluginRelay(), { hook_event_name: "Stop" }, true);
    expect(posts("Stop")).toHaveLength(0);
  });

  it("OpenRig records the exact relay path it wrote: mode 0600 in a 0700 directory, and removes the record when it strips its block", () => {
    writeConfig(daemonRelay);
    expect(readFileSync(relayRecord(), "utf8")).toBe(`${daemonRelay}\n`);
    expect(statSync(relayRecord()).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(relayRecord())).mode & 0o777).toBe(0o700);
    new CodexRuntimeAdapter({ tmux: stubOf<TmuxAdapter>({}), codexHome, stateDir: home, activityRelayPath: daemonRelay, fsOps: stubOf<NonNullable<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["fsOps"]>>(realFs()) }).removeCodexActivityHooks();
    expect(existsSync(relayRecord())).toBe(false);
  });

  it("the managed copy always relays, whatever the plugin is doing", async () => {
    writeConfig(daemonRelay);
    await runRelay(daemonRelay, { hook_event_name: "Stop" }, false);
    expect(posts("Stop")).toHaveLength(1);
  });

  it("the Claude rule is unchanged on a Claude seat: CLAUDE_PROJECT_DIR, not CODEX_HOME, decides there", async () => {
    // A Claude plugin hook with no settings.local.json in its project and a Codex config that does run the relay: Claude's rule reads the
    // project's settings, finds no managed copy, and the plugin copy relays.
    writeConfig(daemonRelay);
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(root, "user-home"), OPENRIG_URL: baseUrl, OPENRIG_ACTIVITY_HOOK_TOKEN: TOKEN,
      OPENRIG_SESSION_NAME: SEAT, OPENRIG_RUNTIME: "claude-code", OPENRIG_HOME: home, CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PROJECT_DIR: project, CODEX_HOME: codexHome };
    await new Promise<void>((done, fail) => {
      const child = spawn(process.execPath, [pluginRelay()], { env, cwd: project, stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", fail); child.on("close", () => { done(); });
      child.stdin.end(JSON.stringify({ hook_event_name: "Stop" }));
    });
    expect(posts("Stop")).toHaveLength(1);
  });
});
