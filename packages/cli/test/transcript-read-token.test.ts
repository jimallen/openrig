import { fakeTransportProtection } from "./helpers/wire-daemon-client.js";
// workspaces-omm9: every /api/transcripts route sits behind the daemon's terminal guard (daemon/src/routes/transcripts.ts), but
// `rig transcript` (local) and `rig restore-packet write --source-session` sent no token, so a daemon with a terminal token (every
// daemon that listens beyond loopback) refused them even when the CLI held the right one. Each row runs the real command through a
// real DaemonClient into the daemon's real auth middleware and records what left the client and what came back. The token goes only
// to an address this home's daemon serves (workspaces-glpc); since workspaces-1tob DaemonClient sends it on every request itself.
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
import { authBearerTokenMiddleware } from "../../daemon/src/middleware/auth-bearer-token.js";

const target = vi.hoisted(() => ({ url: "http://127.0.0.1:7433" }));
vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => target.url) };
});

const DAEMON_TOKEN = "synthetic-omm9-daemon-token";
const WRONG_TOKEN = "synthetic-omm9-other-token";
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };
// Addresses this home's daemon serves, and ones it does not (another host, or a home host at a port its daemon does not serve).
const SERVED = ["http://127.0.0.1:7433", "http://100.64.7.8:7444", "http://192.0.2.4:7444"];
const FOREIGN = ["http://203.0.113.9:7444", "http://192.0.2.4:7445"];
const JSONL = `{"type":"session_meta","payload":{"cwd":"/work/x","id":"src-session"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":"hello"}}`;

/** The daemon's transcript routes behind its real terminal middleware; `seen` records each request's path, its Authorization
 *  header, and the status that came back. */
function daemon() {
  const app = new Hono();
  app.use("*", authBearerTokenMiddleware({ expectedToken: DAEMON_TOKEN, credential: "terminal" }));
  app.get("/api/transcripts/:session/tail", (c) => c.json({ session: c.req.param("session"), lines: ["one"], content: "one" }));
  app.get("/api/transcripts/:session/grep", (c) => c.json({ session: c.req.param("session"), matches: [] }));
  app.get("/api/transcripts/:session/full", (c) => c.json({ content: JSONL, cwd: "/work/x" }));
  const seen: Array<{ path: string; auth: string | null; status: number }> = [];
  const clientFactory = (url: string) => new DaemonClient(url, {
    ...fakeTransportProtection,
    homeAddresses: HOME,
    fetchImpl: async (u, init) => {
      const href = typeof u === "string" ? u : u instanceof URL ? u.href : u.url;
      const response = await app.request(new Request(href, init));
      seen.push({ path: new URL(href).pathname, auth: new Headers(init?.headers).get("authorization"), status: response.status });
      return response;
    },
  });
  const deps: StatusDeps = { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory };
  return { seen, deps, clientFactory };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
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

describe("workspaces-omm9: the transcript reads carry the home terminal token to this home's daemon", () => {
  it.each(NAMES.flatMap((verb) => SERVED.map((url) => [verb, url] as const)))("rig %s at %s, holding the daemon's token: sent, 200", async (verb, url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", DAEMON_TOKEN);
    target.url = url;
    const d = daemon();
    const route = await VERBS[verb](d);
    expect(d.seen).toEqual([{ path: route, auth: `Bearer ${DAEMON_TOKEN}`, status: 200 }]);
    expect(process.exitCode).toBe(OK_EXIT[verb]);
  });

  it.each(NAMES)("rig %s holding a token the daemon does not accept: refused, 401, and the command fails", async (verb) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", WRONG_TOKEN);
    target.url = SERVED[0]!;
    const d = daemon();
    const route = await VERBS[verb](d);
    expect(d.seen).toEqual([{ path: route, auth: `Bearer ${WRONG_TOKEN}`, status: 401 }]);
    expect(process.exitCode).not.toBe(OK_EXIT[verb]);
  });

  it.each(NAMES.flatMap((verb) => FOREIGN.map((url) => [verb, url] as const)))("rig %s at %s, an address this home's daemon does not serve: no home token leaves", async (verb, url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", DAEMON_TOKEN);
    target.url = url;
    const d = daemon();
    const route = await VERBS[verb](d);
    expect(d.seen).toEqual([{ path: route, auth: null, status: 401 }]);
  });
});

// workspaces-1tob (CoS ruling 2026-11-27) replaces omm9's census (every file that reads a guarded GET route must ask for the token):
// DaemonClient now sends the home token on every request itself, so no call site asks for it, and none may. The census is over every
// line in cli and tui src that names one of the home-token helpers; each is classified, and only client.ts and the two raw-fetch callers
// (which bypass DaemonClient) may name one.
describe("workspaces-1tob census: no cli/tui call site asks for the home token; DaemonClient sends it", () => {
  const HELPERS = /\b(homeTerminalHeaders|terminalAuthHeaders|homeTerminalHeaderSource|resolveTerminalToken)\b/;
  /** Callers that send their request without a DaemonClient, so they take the header source (the glpc destination rule) themselves. */
  const RAW_FETCH: Record<string, string> = {
    "packages/cli/src/commands/chatroom.ts": "chat watch opens its own authenticated SSE stream",
    "packages/cli/src/commands/daemon.ts": "daemon status and owned-start health probes use direct fetch",
    "packages/cli/src/commands/host.ts": "the local bind health probe uses direct fetch",
    "packages/cli/src/commands/workflow-follow.ts": "workflow follow opens its own authenticated SSE stream",
    "packages/cli/src/daemon-lifecycle.ts": "kernel readiness polls directly after owned daemon startup",
    "packages/cli/src/node-launchd-daemon.ts": "launchd startup verifies its child's health directly",
    "packages/cli/src/commands/doctor.ts": "fetchDaemonHostRows posts with its own fetch; the source decides by the same homeTokenMaySendTo",
    "packages/tui/src/main.ts": "the TUI's own daemon client takes a header source on every request (tui/src/daemon-client.ts)",
  };
  it("every line naming a home-token helper is in client.ts, a comment, or a raw-fetch caller (the population is printed)", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = execFileSync("git", ["ls-files", "--", "packages/cli/src", "packages/tui/src"], { cwd: root, encoding: "utf8" })
      .split("\n").filter((f) => /\.(ts|tsx)$/.test(f));
    const hits = files.flatMap((file) => fs.readFileSync(path.join(root, file), "utf8").split("\n")
      .map((text, i) => ({ file, line: i + 1, text: text.trim() })).filter((h) => HELPERS.test(h.text)));
    const kind = (h: { file: string; text: string }) => /^(\/\/|\/\*|\*)/.test(h.text) ? "comment"
      : h.file === "packages/cli/src/client.ts" ? "client" : h.file in RAW_FETCH ? "raw-fetch" : "call-site";
    const classes = hits.map((h) => ({ ...h, kind: kind(h) }));
    const count = (k: string) => classes.filter((c) => c.kind === k).length;
    process.stdout.write(`1tob census: ${files.length} cli+tui src files, ${hits.length} lines name a home-token helper: client ${count("client")}, `
      + `raw-fetch ${count("raw-fetch")}, comment ${count("comment")}, call-site ${count("call-site")}\n`);
    expect(files.length).toBeGreaterThan(100);
    // Positive controls: the census sees the client's own attach, and both raw-fetch callers.
    const clientLines = fs.readFileSync(path.join(root, "packages/cli/src/client.ts"), "utf8").split("\n");
    const fetchStart = clientLines.findIndex((line) => line.includes("private async fetch("));
    const fetchEnd = clientLines.findIndex((line) => line.includes("private async requestJson<"));
    const attachments = classes.filter((c) => c.kind === "client" && c.line > fetchStart && c.line <= fetchEnd && /decideHomeToken\(resolveTerminalToken\(\), writes\)/.test(c.text));
    process.stdout.write(`1tob token attachment count: ${attachments.length}\n`);
    expect(attachments).toHaveLength(1);
    const transcript = fs.readFileSync(path.join(root, "packages/cli/src/commands/transcript.ts"), "utf8");
    expect(transcript).not.toMatch(/\b(?:resolveTerminalToken|readCredentialFile|readFileSync)\s*\(/);
    expect([...new Set(classes.filter((c) => c.kind === "raw-fetch").map((c) => c.file))].sort()).toEqual(Object.keys(RAW_FETCH).sort());
    expect(classes.filter((c) => c.kind === "call-site").map((c) => `${c.file}:${c.line}: ${c.text}`)).toEqual([]);
  });
});
