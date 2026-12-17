import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { deriveRelayEvents } from "../src/domain/provider/claude/claude-activity-hooks.js";
import { QUESTION_HOOK_TIMEOUT_SECONDS, MAX_AUTO_ANSWER_MINUTES } from "../src/domain/seat-question-policy.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import type { ProjectionPlan, ProjectionEntry } from "../src/domain/projection-planner.js";
import { fakeCredentialProtection } from "./helpers/xow7-protection.js";
import { must } from "./helpers/must.js";

// OF-278: the seat-side half. Claude Code runs a PermissionRequest hook for the AskUserQuestion dialog while the dialog is open
// (measured on 2.1.319); the daemon decides, this script enacts, and anything but an answer leaves the dialog to the human.
const ASSETS = resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks");
const require_ = createRequire(import.meta.url);
interface Deps { fetch?: typeof fetch; protection?: typeof fakeCredentialProtection; sleep?: (ms: number) => Promise<void>; now?: () => number; requestId?: string }
const hook = require_(resolve(ASSETS, "scripts/question-wait.cjs")) as {
  run: (payload: unknown, env: Record<string, string>, deps: Deps) => Promise<unknown>; HOOK_TIMEOUT_SECONDS: number;
};

const QUESTION = { questions: [{ question: "Which target?", header: "T", multiSelect: false, options: [{ label: "Staging (Recommended)" }, { label: "Production" }] }] };
const PAYLOAD = { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: QUESTION };
const ENV = { OPENRIG_SESSION_NAME: "dev-impl@qrig", OPENRIG_NODE_ID: "node-1", OPENRIG_RUNTIME: "claude-code", OPENRIG_URL: "http://127.0.0.1:1", OPENRIG_ACTIVITY_HOOK_TOKEN: "tok-leftover", OPENRIG_OCCUPANT_GENERATION: "gen-1" };

type Seen = { url: string; body: Record<string, unknown>; auth: string }[];
function fakeFetch(replies: unknown[], seen: Seen = []) {
  let i = 0;
  const fetchImpl: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    seen.push({ url, body: JSON.parse(rawBody) as Record<string, unknown>, auth: new Headers(init?.headers).get("authorization") ?? "" });
    const next = replies[Math.min(i++, replies.length - 1)];
    if (next instanceof Error) return Promise.reject(next);
    const status = typeof next === "object" && next !== null && "status" in next && typeof next.status === "number" ? next.status : 200;
    return Promise.resolve(new Response(JSON.stringify(next), { status, headers: { "content-type": "application/json" } }));
  };
  return { fetchImpl, seen };
}
const instant = { sleep: () => Promise.resolve(), protection: fakeCredentialProtection };

describe("question-wait.cjs", () => {
  // workspaces-06u5 (D3): the activity hook token is deleted, so the hook carries no credential (ENV's leftover variable is ignored) and
  // an opaque injected fetch has nothing to withhold: the request goes out once, with no Authorization, and "none" stops at once. This
  // replaces the "does not disclose the token to an opaque injected fetch" row; retry timing stays pinned by the retry row below.
  it("sends no token, so an opaque injected fetch carries the request once with no Authorization", async () => {
    const { fetchImpl, seen } = fakeFetch([{ ok: true, action: "none" }]);
    let elapsed = 0;
    const decision = await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, now: () => elapsed, sleep: (ms) => { elapsed += ms; return Promise.resolve(); } });
    expect(decision).toBeNull();
    expect(seen.map((s) => s.auth)).toEqual([""]);
    expect(elapsed).toBe(0);
  });
  it("prints the allow decision with the daemon's answers when the daemon sends an answer", async () => {
    const updatedInput = { ...QUESTION, answers: { "Which target?": "Staging (Recommended)" } };
    const { fetchImpl, seen } = fakeFetch([{ ok: true, action: "answer", updatedInput }]);
    const decision = await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, ...instant, requestId: "req-00000001" });
    expect(decision).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput } } });
    expect(seen).toHaveLength(1);
    expect(must(seen[0]).url).toBe("http://127.0.0.1:1/api/activity/question-wait");
    expect(must(seen[0]).auth).toBe("");
    expect(must(seen[0]).body).toMatchObject({ requestId: "req-00000001", sessionName: "dev-impl@qrig", nodeId: "node-1", generation: "gen-1", toolInput: QUESTION });
  });

  it.each([
    ["the daemon says none", { ok: true, action: "none", why: "x" }],
    ["the human answered (none)", { ok: true, action: "none", why: "the question is answered_human" }],
  ])("prints nothing and stops when %s", async (_n, reply) => {
    const { fetchImpl, seen } = fakeFetch([reply]);
    expect(await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, ...instant })).toBeNull();
    expect(seen).toHaveLength(1);
  });

  it("asks again at once after a wait, and again after a failure, always under the one request id and the one start time", async () => {
    const seen: Seen = [];
    const updatedInput = { ...QUESTION, answers: { "Which target?": "Staging (Recommended)" } };
    const { fetchImpl } = fakeFetch([{ ok: true, action: "wait" }, new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), { ok: false }, { ok: true, action: "wait" }, { ok: true, action: "answer", updatedInput }], seen);
    let slept = 0; let t = 5_000_000;
    const decision = await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, protection: fakeCredentialProtection, sleep: (ms: number) => { slept += ms; t += ms; return Promise.resolve(); }, now: () => t });
    expect(decision).not.toBeNull();
    expect(seen).toHaveLength(6);
    expect(new Set(seen.map((s) => s.body["requestId"])).size).toBe(1);
    expect(new Set(seen.map((s) => s.body["askedAtMs"]))).toEqual(new Set([5_000_000]));
    expect(slept).toBe(3 * 5000);   // a failure waits 5 s; a "wait" reply does not
  });

  it.each([[400], [401]])("stops, printing nothing, when the daemon refuses the request with %d (it would be refused again)", async (status) => {
    const { fetchImpl, seen } = fakeFetch([{ ok: false, status, code: "invalid_question_request" }]);
    let reads = 0; const now = () => { if (++reads > 5000) throw new Error("runaway: asked again after a refusal"); return 0; };
    expect(await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, ...instant, now })).toBeNull();
    expect(seen).toHaveLength(1);
  });

  it.each([[429], [500], [503]])("asks again after a %d, as after any failure that may pass", async (status) => {
    const updatedInput = { ...QUESTION, answers: { "Which target?": "Staging (Recommended)" } };
    const { fetchImpl, seen } = fakeFetch([{ ok: false, status }, { ok: true, action: "answer", updatedInput }]);
    expect(await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, ...instant })).not.toBeNull();
    expect(seen).toHaveLength(2);
  });

  it("gives up, printing nothing, when the daemon never comes back within the hook's own timeout", async () => {
    const { fetchImpl } = fakeFetch([new Error("ECONNREFUSED")]);
    let t = 0; let reads = 0;
    // a hook that stopped pausing between failures would spin without the clock moving: the guard turns that into a failure, not a hang
    const now = () => { if (++reads > 5000) throw new Error("runaway: the clock is not moving"); return t; };
    const decision = await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, protection: fakeCredentialProtection, sleep: (ms: number) => { t += ms; return Promise.resolve(); }, now });
    expect(decision).toBeNull();
    expect(t).toBeGreaterThanOrEqual(hook.HOOK_TIMEOUT_SECONDS * 1000);
  });

  it("does nothing for another tool's permission request, or a seat with no identity", async () => {
    const { fetchImpl, seen } = fakeFetch([{ ok: true, action: "answer", updatedInput: {} }]);
    expect(await hook.run({ ...PAYLOAD, tool_name: "Bash" }, ENV, { fetch: fetchImpl, ...instant })).toBeNull();
    expect(await hook.run(PAYLOAD, { OPENRIG_URL: "http://127.0.0.1:1", OPENRIG_ACTIVITY_HOOK_TOKEN: "tok" }, { fetch: fetchImpl, ...instant })).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it("ignores an answer that is not an object (a broken daemon answers nothing)", async () => {
    const { fetchImpl } = fakeFetch([{ ok: true, action: "answer", updatedInput: "yes" }, { ok: true, action: "none" }]);
    expect(await hook.run(PAYLOAD, ENV, { fetch: fetchImpl, ...instant })).toBeNull();
  });
});

interface ClaudeHookManifest {
  hooks: {
    PermissionRequest: { matcher?: string; hooks: { command: string; timeout: number }[] }[];
    PreToolUse: { matcher?: string; hooks: { command: string; async?: boolean }[] }[];
    Stop?: { matcher?: string; hooks: { type?: string; command: string; timeout?: number }[] }[];
  };
}

describe("the shipped manifest", () => {
  const manifestPath = resolve(ASSETS, "claude.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ClaudeHookManifest;
  const fsRead = { exists: () => true, readFile: () => readFileSync(manifestPath, "utf8") };

  // workspaces-o9o.37: PermissionRequest is relayed for EVERY tool (its own unscoped group, the relay alone), and question-wait, the hook that
  // answers, keeps AskUserQuestion's group to itself (permission-request-every-tool.test.ts pins that the unscoped group never answers).
  it("question-wait alone on AskUserQuestion, the relay alone in an unscoped group; a PreToolUse never reports the question", () => {
    const groups = manifest.hooks.PermissionRequest;
    expect(groups.map((g) => [g.matcher ?? null, g.hooks.map((h) => must(/scripts\/([a-z-]+\.cjs)/.exec(h.command))[1])])).toEqual([
      ["AskUserQuestion", ["question-wait.cjs"]],
      [null, ["activity-relay.cjs"]],
    ]);
    // workspaces-o9o.4 relays PreToolUse (async, unscoped) for the running tool, AskUserQuestion's included for its call id; the question
    // is still reported by its PermissionRequest alone (seat-posture-open-calls.test.ts pins that a start never displaces it).
    const preRelay = manifest.hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.command.includes("activity-relay")));
    expect(preRelay.map((g) => [g.matcher ?? null, g.hooks.map((h) => h.async === true)])).toEqual([[null, [true]]]);
  });

  it("gives the question-wait hook a timeout that outlives the longest wait, the same number the script and the policy hold", () => {
    const wait = must(must(manifest.hooks.PermissionRequest[0]).hooks[0]);
    expect(wait.command).toContain("question-wait.cjs");
    expect(wait.timeout).toBe(QUESTION_HOOK_TIMEOUT_SECONDS);
    expect(hook.HOOK_TIMEOUT_SECONDS).toBe(QUESTION_HOOK_TIMEOUT_SECONDS);
    // The longest wait is the longest one measured on Claude Code 2.1.319 (a hook with timeout 1200 s honoured at 960 s), plus five minutes of margin.
    expect(MAX_AUTO_ANSWER_MINUTES).toBe(20);
    expect(QUESTION_HOOK_TIMEOUT_SECONDS).toBe(1500);
    expect(QUESTION_HOOK_TIMEOUT_SECONDS).toBeGreaterThan(MAX_AUTO_ANSWER_MINUTES * 60);
  });

  it("derives an unscoped relay entry and a question-wait entry scoped to AskUserQuestion for PermissionRequest", () => {
    const events = deriveRelayEvents(fsRead, manifestPath);
    expect(events.filter((e) => e.event === "PermissionRequest")).toEqual([
      { event: "PermissionRequest", timeout: 5 },
      { event: "PermissionRequest", script: "question-wait.cjs", matcher: "AskUserQuestion", timeout: QUESTION_HOOK_TIMEOUT_SECONDS },
    ]);
    // Every unscoped entry is the relay: the answering script is never unscoped.
    expect(events.filter((e) => e.matcher === undefined).map((e) => [e.event, e.script ?? "activity-relay.cjs"])).toEqual(
      ["SessionStart", "UserPromptSubmit", "Stop", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Notification"].map((e) => [e, "activity-relay.cjs"]));
  });
});

describe("delivery into a seat's settings.local.json", () => {
  const manifestPath = resolve(ASSETS, "claude.json");
  const MANIFEST = readFileSync(manifestPath, "utf8");
  const STATE = "/state/inst";
  const SRC_DIR = "/assets/hooks/scripts";
  const SETTINGS = "/project/.claude/settings.local.json";
  const relayDest = `${STATE}/state/claude-activity-hooks/activity-relay.cjs`;
  const waitDest = `${STATE}/state/claude-activity-hooks/question-wait.cjs`;

  function setup(withCompanion: boolean, seeded?: string) {
    const store: Record<string, string> = { [`${SRC_DIR}/activity-relay.cjs`]: "// relay", [`${SRC_DIR}/credential-transport.mjs`]: "// transport", "/assets/claude.json": MANIFEST, ...(withCompanion ? { [`${SRC_DIR}/question-wait.cjs`]: "// wait" } : {}), ...(seeded ? { [SETTINGS]: seeded } : {}) };
    const fs: ClaudeAdapterFsOps = {
      readFile: (p: string) => { if (p in store) return must(store[p]); throw new Error(`Not found: ${p}`); }, writeFile: (p: string, c: string) => { store[p] = c; },
      exists: (p: string) => p in store, mkdirp: () => { return; }, copyFile: (s: string, d: string) => { store[d] = store[s] ?? ""; },
      listFiles: () => [], statMode: () => 0o755, chmod: () => { return; }, homedir: "/home/test",
    };
    const adapter = new ClaudeCodeAdapter({ tmux: tmuxStub({}), fsOps: fs, stateDir: STATE, activityRelayPath: `${SRC_DIR}/activity-relay.cjs`, claudeHooksManifestPath: "/assets/claude.json" });
    return { store, adapter };
  }
  const binding = { id: "b1", nodeId: "n1", tmuxSession: "t", tmuxWindow: null, tmuxPane: null, updatedAt: "", cwd: "/project" } as NodeBinding;
  const entry: ProjectionEntry = { category: "runtime_resource", effectiveId: "claude-activity-hooks", sourceSpec: "shared", sourcePath: "shared/activity", resourcePath: "activity", absolutePath: `${SRC_DIR}/activity-relay.cjs`, resourceType: "claude_activity_hooks", classification: "safe_projection" };
  const plan = (entries: ProjectionEntry[]) => ({ runtime: "claude-code", cwd: "/project", entries, startup: {} as ProjectionPlan["startup"], conflicts: [], noOps: [], diagnostics: [] }) as ProjectionPlan;

  it("writes PermissionRequest as an unscoped relay group and a question-wait group scoped to AskUserQuestion, and delivers both scripts side by side", async () => {
    const { store, adapter } = setup(true);
    await adapter.project(plan([entry]), binding);
    const settings = JSON.parse(must(store[SETTINGS])) as ClaudeHookManifest;
    expect(settings.hooks.PermissionRequest).toEqual([
      { hooks: [{ type: "command", command: `node ${shellQuote(relayDest)}`, timeout: 5 }] },
      { matcher: "AskUserQuestion", hooks: [{ type: "command", command: `node ${shellQuote(waitDest)}`, timeout: QUESTION_HOOK_TIMEOUT_SECONDS }] },
    ]);
    expect(store[relayDest]).toBe("// relay");
    expect(store[waitDest]).toBe("// wait");
    // the unscoped events keep their single unscoped group, as before
    expect(settings.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: `node ${shellQuote(relayDest)}`, timeout: 5 }] }]);
  });

  it("leaves the question-wait entry out when its script is not beside the relay: no dangling command", async () => {
    const { store, adapter } = setup(false);
    await adapter.project(plan([entry]), binding);
    const settings = JSON.parse(must(store[SETTINGS])) as ClaudeHookManifest;
    expect(settings.hooks.PermissionRequest).toEqual([{ hooks: [{ type: "command", command: `node ${shellQuote(relayDest)}`, timeout: 5 }] }]);
    expect(waitDest in store).toBe(false);
  });

  it("delivering twice does not duplicate, and removing the resource strips both owned scripts and nothing else", async () => {
    const user = { type: "command", command: "echo mine" };
    const { store, adapter } = setup(true, JSON.stringify({ hooks: { PermissionRequest: [{ matcher: "Bash", hooks: [user] }] } }));
    await adapter.project(plan([entry]), binding);
    await adapter.project(plan([entry]), binding);
    const twice = JSON.parse(must(store[SETTINGS])) as ClaudeHookManifest;
    expect(twice.hooks.PermissionRequest).toHaveLength(3);          // the user's, the relay's, the question-wait's
    await adapter.project(plan([]), binding);
    expect((JSON.parse(must(store[SETTINGS])) as ClaudeHookManifest).hooks).toEqual({ PermissionRequest: [{ matcher: "Bash", hooks: [user] }] });
  });
});
