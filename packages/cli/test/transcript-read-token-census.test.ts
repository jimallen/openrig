import { fakeTransportProtection } from "./helpers/wire-daemon-client.js";
import { must } from "./helpers/must.js";
// workspaces-omm9: every /api/transcripts route sits behind the daemon's terminal guard (daemon/src/routes/transcripts.ts), but
// `rig transcript` (local) and `rig restore-packet write --source-session` sent no token, so a daemon with a terminal token (every
// daemon that listens beyond loopback) refused them even when the CLI held the right one. Each row runs the real command through a
// real DaemonClient into the daemon's real auth middleware and records what left the client and what came back. Since workspaces-06u5
// the guard is the peer-trust gate and no request carries a token (a leftover one in the environment is ignored).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { restorePacketCommand } from "../src/commands/restore-packet.js";
import type { StatusDeps } from "../src/commands/status.js";
import { transcriptCommand } from "../src/commands/transcript.js";
import { peerTrustGateMiddleware } from "../../daemon/src/middleware/peer-trust-gate.js";

const target = vi.hoisted(() => ({ url: "http://127.0.0.1:7433" }));
vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => target.url) };
});

const LEFTOVER_TOKEN = "synthetic-omm9-leftover-token";
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };
// Addresses this home's daemon serves, and ones it does not (another host, or a home host at a port its daemon does not serve).
const SERVED = ["http://127.0.0.1:7433", "http://100.64.7.8:7444", "http://192.0.2.4:7444"];
const FOREIGN = ["http://203.0.113.9:7444", "http://192.0.2.4:7445"];
const JSONL = `{"type":"session_meta","payload":{"cwd":"/work/x","id":"src-session"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":"hello"}}`;

/** The daemon's transcript routes behind its real peer-trust gate (in-process: a trusted peer); `seen` records each request's path
 *  and the status that came back. */
function daemon() {
  const app = new Hono();
  app.use("*", peerTrustGateMiddleware());
  app.get("/api/transcripts/:session/tail", (c) => c.json({ session: c.req.param("session"), lines: ["one"], content: "one" }));
  app.get("/api/transcripts/:session/grep", (c) => c.json({ session: c.req.param("session"), matches: [] }));
  app.get("/api/transcripts/:session/full", (c) => c.json({ content: JSONL, cwd: "/work/x" }));
  const seen: { path: string; status: number }[] = [];
  const clientFactory = (url: string) => new DaemonClient(url, {
    ...fakeTransportProtection,
    homeAddresses: HOME,
    fetchImpl: async (u, init) => {
      const href = typeof u === "string" ? u : u instanceof URL ? u.href : u.url;
      const response = await app.request(new Request(href, init));
      seen.push({ path: new URL(href).pathname, status: response.status });
      return response;
    },
  });
  const deps: StatusDeps = { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory };
  return { seen, deps, clientFactory };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined;
});

const VERBS = {
  "transcript --tail": async (d: ReturnType<typeof daemon>) => {
    await transcriptCommand(d.deps).parseAsync(["node", "transcript", "dev@my-rig", "--tail", "5", "--json"]);
    return "/api/transcripts/dev%40my-rig/tail";
  },
  "transcript --grep": async (d: ReturnType<typeof daemon>) => {
    await transcriptCommand(d.deps).parseAsync(["node", "transcript", "dev@my-rig", "--grep", "x", "--json"]);
    return "/api/transcripts/dev%40my-rig/grep";
  },
  "restore-packet write --source-session": async (d: ReturnType<typeof daemon>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omm9-"));
    try {
      await restorePacketCommand({ lifecycleDeps: d.deps.lifecycleDeps, clientFactory: d.clientFactory }).parseAsync([
        "node", "restore-packet", "write", "--source-session", "src-session", "--target", path.join(dir, "packet"),
        "--target-rig", "omm9-rig", "--target-runtime", "claude-code", "--source-rig-override", "omm9-src",
        "--current-work-summary", "omm9 row.", "--authority-boundaries", "test-only.",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return "/api/transcripts/src-session/full";
  },
} as const;
type Verb = keyof typeof VERBS;
const NAMES = Object.keys(VERBS) as Verb[];
const OK_EXIT: Record<Verb, number | undefined> = { "transcript --tail": undefined, "transcript --grep": undefined, "restore-packet write --source-session": undefined };

// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): omm9's rows asked whether the transcript reads carried the home
// token; the daemon now holds none, so what stands is that each read reaches the daemon at every address and succeeds, whatever token
// the environment still names (a leftover OPENRIG_TERMINAL_BEARER_TOKEN admits nothing and refuses nothing).
describe("workspaces-omm9, 06u5: the transcript reads reach the daemon and succeed with no token", () => {
  it.each(NAMES.flatMap((verb) => [...SERVED, ...FOREIGN].map((url) => [verb, url] as const)))("rig %s at %s: sent, 200", async (verb, url) => {
    target.url = url;
    const d = daemon();
    const route = await VERBS[verb](d);
    expect(d.seen).toEqual([{ path: route, status: 200 }]);
    expect(process.exitCode).toBe(OK_EXIT[verb]);
  });

  it.each(NAMES)("rig %s with a leftover token in the environment: still sent, 200", async (verb) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", LEFTOVER_TOKEN);
    target.url = must(SERVED[0], "first served URL");
    const d = daemon();
    const route = await VERBS[verb](d);
    expect(d.seen).toEqual([{ path: route, status: 200 }]);
    expect(process.exitCode).toBe(OK_EXIT[verb]);
  });
});

// workspaces-1tob (CoS ruling 2026-11-27) replaced omm9's census: DaemonClient sent the home token itself, so no call site might ask for
// it. workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token") deleted the token, so the census tightens: no line of cli or
// tui src outside a comment names a home-token helper, client.ts included. The positive controls run the same classifier over
// synthetic lines (it must see a call and must not count a comment), since the real tree now holds no hit to control against.
describe("workspaces-1tob census, carried by workspaces-06u5: no cli/tui code names a home-token helper", () => {
  const HELPERS = /\b(homeTerminalHeaders|terminalAuthHeaders|homeTerminalHeaderSource|resolveTerminalToken|decideHomeToken)\b/;
  const isComment = (text: string) => /^(\/\/|\/\*|\*)/.test(text);
  it("every line naming a home-token helper is a comment (the population is printed)", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = execFileSync("git", ["ls-files", "--", "packages/cli/src", "packages/tui/src"], { cwd: root, encoding: "utf8" })
      .split("\n").filter((f) => /\.(ts|tsx)$/.test(f));
    const hits = files.flatMap((file) => fs.readFileSync(path.join(root, file), "utf8").split("\n")
      .map((text, i) => ({ file, line: i + 1, text: text.trim() })).filter((h) => HELPERS.test(h.text)));
    const code = hits.filter((h) => !isComment(h.text));
    process.stdout.write(`06u5 census: ${String(files.length)} cli+tui src files, ${String(hits.length)} lines name a home-token helper: comment ${String(hits.length - code.length)}, code ${String(code.length)}\n`);
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain("packages/cli/src/client.ts");
    // Instrument controls: the classifier sees a call (each helper name) and does not count a comment.
    for (const name of ["homeTerminalHeaders", "terminalAuthHeaders", "homeTerminalHeaderSource", "resolveTerminalToken", "decideHomeToken"]) {
      const line = `const h = ${name}();`;
      expect(HELPERS.test(line) && !isComment(line)).toBe(true);
    }
    expect(isComment("// resolveTerminalToken() was deleted")).toBe(true);
    const transcript = fs.readFileSync(path.join(root, "packages/cli/src/commands/transcript.ts"), "utf8");
    expect(transcript).not.toMatch(/\b(?:resolveTerminalToken|readCredentialFile|readFileSync)\s*\(/);
    expect(code.map((c) => `${c.file}:${String(c.line)}: ${c.text}`)).toEqual([]);
  });
});
