import { PeerUidUnverifiedError } from "../src/peer-uid-unverified.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { runProgram } from "../src/cli-error.js";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError } from "../src/client.js";
import { NO_HOME_DAEMON_URL } from "../src/home-daemon-address.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { must } from "./helpers/must.js";

/** workspaces-eb1z.2: a daemon answer to a keyed send, one id of each kind. */
const KEYED_SUPERSESSION = { key: "build-status", superseded: ["seat-msg-1"], notSuperseded: [
  { id: "seat-msg-2", reason: "departed", markers: ["socket_write"] }, { id: "seat-msg-3", reason: "in_attempt", markers: [] },
] };

/**
 * workspaces-o9o.169: a loopback port nothing listens on, so a request to it is REFUSED (ECONNREFUSED): provably never sent.
 * Port 1 is not that here: the test fetch guard intercepts it before any connection (a plain error with no cause), and real
 * fetch refuses it as a "bad port"; a write whose failure carries no cause reads as an unknown outcome.
 */
async function closedLoopbackUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  return `http://127.0.0.1:${String(address.port)}`;
}

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); return { logs, exitCode: process.exitCode }; }
    finally { console.log = origLog; console.error = origErr; process.exitCode = origExitCode; }
}

// Channel-separated capture: proves WHICH stream a line went to. captureLogs
// merges stdout+stderr, so it cannot show that the --json envelope lands on
// stdout while the human prose lands on stderr (and neither leaks to the other).
async function captureChannels(
  fn: () => Promise<void>,
): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => stdout.push(args.join(" "));
    console.error = (...args: unknown[]) => stderr.push(args.join(" "));
    try { await fn(); return { stdout, stderr, exitCode: process.exitCode }; }
    finally { console.log = origLog; console.error = origErr; process.exitCode = origExitCode; }
}

function runningDeps(port: number, clientFactory?: StatusDeps["clientFactory"]): StatusDeps {
  return {
    lifecycleDeps: {
      ...mockLifecycleDeps(),
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-01T00:00:00Z" });
        return null;
      }),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    },
    clientFactory: clientFactory ?? ((baseUrl) => new DaemonClient(baseUrl)),
  };
}

describe("Send CLI", () => {
  it("capture helpers propagate rejections and restore console and exit status", async () => {
    const oldLog = console.log, oldError = console.error, oldExit = process.exitCode;
    process.exitCode = 17;
    try {
      await expect(captureLogs(() => Promise.reject(new Error("fixture rejection")))).rejects.toThrow("fixture rejection");
      expect(process.exitCode).toBe(17);
      await expect(captureChannels(() => Promise.reject(new Error("fixture rejection")))).rejects.toThrow("fixture rejection");
      expect(console.log).toBe(oldLog);
      expect(console.error).toBe(oldError);
      expect(process.exitCode).toBe(17);
    } finally { process.exitCode = oldExit; }
  });
  let server: http.Server;
  let port: number;
  let lastSendBody: Record<string, unknown> | null = null;
  let lastBroadcastBody: Record<string, unknown> | null = null;
  // Read through a function: a direct read after `lastBroadcastBody = null` is narrowed to `never`.
  const lastBody = (): Record<string, unknown> | null => lastBroadcastBody;
  const lastSent = (): Record<string, unknown> | null => lastSendBody;
  // S3 (OPR.0.5.4.6): every /send body in order, so the no-double-delivery
  // proof can count plain-text sends vs submit-path requests.
  let sendBodies: Record<string, unknown>[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      req.on("end", () => {
        if (req.method === "POST" && url === "/api/transport/broadcast") {
          const parsed = JSON.parse(body) as { sessions?: string[]; text?: string; [key: string]: unknown };
          lastBroadcastBody = parsed;
          const sessions: string[] = parsed.sessions
            ?? ["seat-a@my-rig", "seat-b@my-rig"]; // pod/rig/global resolve to a fixed pair
          if (parsed.text === "unknown-outcome") {
            // 43k2.54: one recipient's send threw after the write began (delivery_outcome_unknown).
            const results = [
              { ok: true, sessionName: sessions[0] },
              { ok: false, sessionName: sessions[1], reason: "delivery_outcome_unknown", error: "The delivery failed after the attempt began; input may have landed." },
            ];
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ total: 2, sent: 1, failed: 1, results }));
            return;
          }
                    if (parsed.text === "partial") {
            const results = [
              { ok: true, sessionName: sessions[0] },
              { ok: false, sessionName: sessions[1], error: "target needs input" },
            ];
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ total: 2, sent: 1, failed: 1, results }));
            return;
          }
          const results = sessions.map((s) => ({ ok: true, sessionName: s }));
          res.writeHead(200, { "Content-Type": "application/json" });
          // S2 (OPR.0.5.4.3): an unattributed fan-out's response carries the
          // sign-it notice; the stub returns it when triggered so renderer
          // tests can assert it is SURFACED, not dropped.
          const warning = parsed.text === "warn-notice"
            ? "Delivered without sender identity: your recipient has no way of knowing who sent this. Follow up and sign it."
            : undefined;
          res.end(JSON.stringify({ total: results.length, sent: results.length, failed: 0, results, ...(warning ? { warning } : {}) }));
          return;
        }
        if (req.method === "POST" && url === "/api/transport/capture") {
          // S3 (OPR.0.5.4.6) fixtures: the pane EFFECT is the only truth about
          // consumption. staged-session leaves the sent text AT the prompt;
          // consumed-session shows it left the input box.
          const parsed = JSON.parse(body) as { session: string };
          const panes: Record<string, string> = {
            "staged-session": "❯ hello there\n  ⏵⏵ accept edits on (shift+tab to cycle)",
            "consumed-session": "· processing: hello there\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)",
            // r2 F3 negative: a STALE pasted-text placeholder in SCROLLBACK with a
            // blank current prompt — history, never staged evidence.
            "stale-scroll-session": "[Pasted text #3 +12 lines]\nolder scrollback output\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)",
            // round-2 F2 negative: a placeholder IN the current input region that
            // does NOT match this send's identity (+100 lines vs a 1-line payload)
            // — someone else's staged content; unverifiable, never this send.
            "unrelated-paste-session": "❯ [Pasted text #7 +100 lines]\n  ⏵⏵ accept edits on (shift+tab to cycle)",
            // #79: Codex 0.153 renders the composer prompt as `»`; the shared glyph set
            // must read it exactly like `❯`/`›`.
            "codex153-session": "» hello there\n  ⏵⏵ accept edits on (shift+tab to cycle)",
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, sessionName: parsed.session, content: panes[parsed.session] ?? "❯ " }));
          return;
        }
        if (req.method === "POST" && url === "/api/transport/send") {
          const parsed = JSON.parse(body) as { session?: string; [key: string]: unknown };
          lastSendBody = parsed;
          sendBodies.push(parsed);
          if (sendBodies.at(-1)?.["session"] === "keyed-session" || sendBodies.at(-1)?.["session"] === "keyed-empty-session") {
            const keyedSession = String(sendBodies.at(-1)?.["session"]);
            const supersession = keyedSession === "keyed-session" ? KEYED_SUPERSESSION : { key: "build-status", superseded: [], notSuperseded: [] };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: keyedSession, sent: false, verified: false, outcome: "retained", messageId: "seat-msg-9", reason: "handed_to_pump", warning: "Accepted.", supersession }));
            return;
          }
          if (parsed.session === "gated-session" || parsed.session === "held-session") {
            const handed = parsed.session === "gated-session";
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: parsed.session, sent: false, verified: false, outcome: "retained", messageId: "seat-msg-7",
              reason: handed ? "handed_to_pump" : "typing_guard_enabled", warning: handed ? "Accepted, not yet received: OpenRig carries it until the seat's gate records it." : "Inspect with rig seat held-messages." }));
            return;
          }
          if (parsed.session === "staged-session" || parsed.session === "consumed-session" || parsed.session === "stale-scroll-session" || parsed.session === "unrelated-paste-session" || parsed.session === "codex153-session") {
            // S3 RED fixture: the TRANSPORT believes it delivered (its verify
            // is measured-unreliable in exactly this direction) — the staged
            // truth is visible only by pane effect.
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: parsed.session, verified: true, outcome: "delivered" }));
            return;
          }
          if (parsed.session === "dev-impl@my-rig") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "dev-impl@my-rig" }));
          } else if (parsed.session === "slow-hc-session") {
            // hc holds a send ~5 s to see whether the program goes working; the client's 5 s read default must not give up first.
            setTimeout(() => {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, sessionName: "slow-hc-session" }));
            }, 5_800);
          } else if (parsed.session === "verified-session") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "verified-session", verified: true, outcome: "delivered" }));
          } else if (parsed.session === "racy-session") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "racy-session", verified: false, outcome: "rendered-unconfirmed" }));
          } else if (parsed.session === "dead-session") {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, sessionName: "dead-session", reason: "submit_failed", outcome: "failed", error: "Text is visible in 'dead-session' but was not submitted (Enter failed)." }));
          } else if (parsed.session === "unknown-outcome") {
            // 43k2.54 F1: the daemon's honest "accepted, outcome unknown" (routes/transport.ts statusMap: 202).
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, sessionName: "unknown-outcome", reason: "delivery_outcome_unknown", error: "The delivery failed after the attempt began; input may have landed." }));
          } else if (parsed.session === "busy-session") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, sessionName: "busy-session", reason: "mid_work", error: "Target pane appears mid-task. Use force: true to send anyway." }));
          } else if (parsed.session === "unknown-advisory") {
            // OPR.0.4.3.28 — unknown telemetry now PROCEEDS with a non-blocking advisory (warning).
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionName: "unknown-advisory", warning: "producer-link: daemon-ingest link DOWN — activity could not be determined (no_activity_signal); sent anyway (telemetry is advisory)." }));
          } else {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "not found" }));
          }
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function makeCmd(deps: StatusDeps = runningDeps(port)): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(sendCommand(deps));
    return prog;
  }

  beforeEach(() => {
    lastSendBody = null;
    lastBroadcastBody = null;
    sendBodies = [];
    // P18: establish a RESOLVED seat for every test so dispatch renders the real sender; the
    // deliver-and-label test overrides it to empty to exercise the `<unknown sender>` fall-open.
    // (Hermetic-gate default is env-UNSET, so without this env-less delivery would render the unknown
    // marker.) Nested describes that stub their own envs re-run after this; the block afterEach restores.
    vi.stubEnv("OPENRIG_SESSION_NAME", "sender@my-rig");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("send prints success output", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
  });

  // workspaces-mn5k: urgency is the sender's, named by the flag and by nothing else.
  it("mn5k: --urgent carries urgent: true to the daemon; a send without it carries no urgency", async () => {
    sendBodies = [];
    await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "stop now", "--urgent"]); });
    await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "later"]); });
    expect(sendBodies.map((b) => b["urgent"])).toEqual([true, undefined]);
  });
  it.each([
    [["--wait-for-idle", "5"], "--urgent cannot be combined with --wait-for-idle or --dangerously-interact."],
    [["--dangerously-interact", "--reason", "r"], "--urgent cannot be combined with --wait-for-idle or --dangerously-interact."],
  ])("mn5k: --urgent with %j is refused before any send", async (extra, message) => {
    sendBodies = [];
    const { logs, exitCode } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "x", "--urgent", ...extra]); });
    expect(exitCode).toBe(1);
    expect(logs).toContain(message);
    expect(sendBodies).toEqual([]);
  });
  // workspaces-45hp: a fan-out carries the sender's urgency to every recipient, through the broadcast the daemon fans out.
  it.each([[["--pod", "dev"]], [["--rig", "my-rig"]], [["--to", "seat-a@my-rig,seat-b@my-rig"]]])("45hp: --urgent on a fan-out (%j) carries urgent: true to the broadcast", async (mode) => {
    sendBodies = []; lastBroadcastBody = null;
    const { exitCode } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", ...mode, "x", "--urgent"]); });
    expect(exitCode).toBeFalsy();
    expect(sendBodies).toEqual([]);
    expect(lastBody()?.["urgent"]).toBe(true);
  });
  it("45hp (control): a fan-out without --urgent carries no urgency", async () => {
    lastBroadcastBody = null;
    await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "--pod", "dev", "x"]); });
    expect(lastBody()).not.toBeNull();
    expect(lastBody()).not.toHaveProperty("urgent");
  });

  // workspaces-eb1z.2: --replace-key reaches the send route, and the sender is told what was and was not replaced.
  it("eb1z.2: --replace-key carries replaceKey to the daemon; a send without it carries none", async () => {
    sendBodies = [];
    await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "build 42 running", "--replace-key", "build-status"]); });
    await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "later"]); });
    expect(sendBodies.map((b) => b["replaceKey"])).toEqual(["build-status", undefined]);
    expect(sendBodies[1]).not.toHaveProperty("replaceKey");
  });
  it.each([
    [["dev-impl@my-rig", "x", "--replace-key", ""], "--replace-key needs a key; an empty one names nothing. Nothing was sent."],
    [["dev-impl@my-rig", "x", "--replace-key", "k", "--raw"], "--replace-key applies to an ordinary message; --raw and --dangerously-interact cannot carry one. Nothing was sent."],
    [["dev-impl@my-rig", "x", "--replace-key", "k", "--dangerously-interact", "--reason", "r"], "--replace-key applies to an ordinary message; --raw and --dangerously-interact cannot carry one. Nothing was sent."],
    [["--pod", "dev", "x", "--replace-key", "k"], "--replace-key applies to a single seat, not --to/--pod/--rig. Nothing was sent."],
  ])("eb1z.2: %j is refused before any send", async (args, message) => {
    sendBodies = []; lastBroadcastBody = null;
    const { logs, exitCode } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", ...args]); });
    expect(exitCode).toBe(1);
    expect(logs).toContain(message);
    expect(sendBodies).toEqual([]);
    expect(lastBroadcastBody).toBeNull();
  });
  it("eb1z.2: the answer names what was replaced and what was not, and why", async () => {
    const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "keyed-session", "build 42", "--replace-key", "build-status"]); });
    expect(logs).toContain("Replaced: seat-msg-1 (replace key build-status); it is closed and will not be delivered.");
    expect(logs).toContain("Not replaced: seat-msg-2; some of it already left for the seat.");
    expect(logs).toContain("Not replaced: seat-msg-3; a delivery attempt holds it (it may already have been sent).");
  });
  it("eb1z.2: --json passes the daemon's supersession through unchanged", async () => {
    const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "keyed-session", "build 42", "--replace-key", "build-status", "--json"]); });
    expect(JSON.parse(must(logs[0]))).toMatchObject({ supersession: KEYED_SUPERSESSION });
  });
  it("eb1z.2: a supersession with nothing in the key's scope says nothing was replaced", async () => {
    const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "keyed-empty-session", "build 42", "--replace-key", "build-status"]); });
    expect(logs).toContain("Replace key build-status: no earlier open message of yours to keyed-empty-session carried it, so nothing was replaced.");
    expect(logs.filter((line) => line.startsWith("Replaced:") || line.startsWith("Not replaced:"))).toEqual([]);
  });
  it("eb1z.2: a key that reached nothing says so", async () => {
    const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "gated-session", "build 42", "--replace-key", "build-status"]); });
    expect(logs).toContain("Replace key build-status: the daemon did not report a supersession, so nothing is known to have been replaced.");
  });

  it.each(["", "  \t\n"])("refuses an empty or whitespace-only direct message before transport", async (message) => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", message]);
    });
    const output = logs.join("\n");
    expect(exitCode).toBe(1);
    expect(lastSent()).toBeNull();
    expect(output).toMatch(/empty or whitespace-only/i);
    expect(output).toMatch(/backtick|\$\(\)/i);
    expect(output).toMatch(/--body-file|stdin/i);
  });

  it("refuses an empty resolved context before send transport", async () => {
    const posts: unknown[] = [];
    const client = asDaemonClient({
      get: () => Promise.resolve({ status: 200, data: { ref: "packs/empty", text: " \n\t", bytes: 3, missingFiles: [] } }),
      post: (_path: string, body: unknown) => { posts.push(body); return Promise.resolve({ status: 200, data: {} }); },
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd({ ...runningDeps(port), clientFactory: () => client }).parseAsync([
        "node", "rig", "send", "dev-impl@my-rig", "--context", "packs/empty",
      ]);
    });
    expect(exitCode).toBe(1);
    expect(posts).toEqual([]);
    expect(logs.join("\n")).toMatch(/empty or whitespace-only/i);
  });

  // P18 DELIVER-AND-LABEL (deletion atom): an env-less send — no --from (deprecated + ignored) AND no
  // resolvable OPENRIG_SESSION_NAME/RIGGED_SESSION_NAME — now DELIVERS, carrying an HONEST `<unknown sender>`
  // label rather than refusing. The reset's north star: deleting a refusal must not manufacture a laundering
  // path, so an unattributable send is DISPATCHED with a truthful marker and a NULL actorSession — never a
  // forged actor. This REVERSES A1's seat-boundary refusal; the daemon half already delivers-and-labels the
  // header-absent write (no downstream 401), so the marker reaches the pane instead of being refused.
  it("P18: an env-less send DELIVERS with an honest `<unknown sender>` label — dispatched, actorSession null", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", ""); // override the block seat-stub → unresolvable
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(exitCode).toBeFalsy(); // DELIVERED, not refused
    expect(lastSent()).not.toBeNull(); // dispatch reached the wire
    // Honest label on the rendered envelope; NO forged actor identity on the record.
    expect(must(lastSent(), "send body")["text"]).toContain("From: <unknown sender>");
    expect(must(lastSent(), "send body")["actorSession"]).toBeNull();
  });

  // workspaces-o9o.34: on the far host of an ssh relay, a SHELL's send carries the shell's own label and host (set by the relay), never this
  // host's operator name, and states its origin so the daemon names that host.
  describe("o9o.34: a shell's send relayed over ssh", () => {
    const relay = (label: string | undefined, host = "laptop-1") => {
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "far-operator");
      vi.stubEnv("OPENRIG_ORIGIN_HOST_ID", host);
      vi.stubEnv("OPENRIG_ORIGIN_SHELL_LABEL", label ?? "");
    };
    const body = () => must(lastSent(), "send body");

    it("labels the envelope with the relayed shell's label and states the origin", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      relay("near-operator");
      const { exitCode } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]); });
      expect(exitCode).toBeFalsy();
      expect(String(body()["text"]).split("\n")[0]).toBe("From: near-operator");
      expect(body()["origin"]).toEqual({ host: "laptop-1", sender: "unknown" });
      expect(String(body()["text"])).not.toContain("far-operator");
      expect(body()["actorSession"]).toBeNull();
    });

    it("a relayed shell with no label is the no-sender marker, never this host's operator", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      relay(undefined);
      await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]); });
      expect(String(body()["text"])).not.toContain("far-operator");
      expect(String(body()["text"]).split("\n")[0]).toBe("From: <unknown sender>");
      expect(body()["origin"]).toEqual({ host: "laptop-1", sender: "unknown" });
    });

    it("a seat identity wins: the relay env is ignored", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "sender@my-rig");
      relay("near-operator");
      await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]); });
      expect(String(body()["text"]).split("\n")[0]).toBe("From: sender@my-rig");
      expect(body()).not.toHaveProperty("origin");
    });

    it("a raw send states no origin", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      relay("near-operator");
      await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--raw"]); });
      expect(body()["text"]).toBe("hello");
      expect(body()).not.toHaveProperty("origin");
    });

    it("a malformed origin host id is ignored: the local rule stands", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      relay("near-operator", "bad host; x");
      await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]); });
      expect(String(body()["text"]).split("\n")[0]).toBe("From: far-operator");
      expect(body()).not.toHaveProperty("origin");
    });
  });

  // OF-196: seats read `From: <unknown sender>` as a possible injection and loop on each other. A send from the operator's own shell has no seat
  // identity; its label is the configured operator seat. Only the label: the actor stays null.
  it("OF-196: an env-less send carries workspace.operator_seat_name as its From:, with a null actor", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "operator-jim@kernel");
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(exitCode).toBeFalsy();
    const text = String(must(lastSent(), "send body")["text"]);
    expect(text).toContain("From: operator-jim@kernel");
    expect(text).not.toContain("<unknown sender>");
    expect(must(lastSent(), "send body")["actorSession"]).toBeNull();
  });

  it("OF-196: a padded operator seat name renders trimmed, so the reply hint names a seat", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "  operator-jim@kernel \n");
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    const text = String(must(lastSent(), "send body")["text"]);
    expect(text).toContain("From: operator-jim@kernel\nTo:");
    expect(text).toContain('↩ Reply: rig send operator-jim@kernel \'...\'');
  });

  it("OF-196: a seat's own identity wins over the operator seat name", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "operator-jim@kernel");
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(String(must(lastSent(), "send body")["text"])).toContain("From: sender@my-rig");
  });

  it("OF-196: with no operator seat name set an env-less send still reads <unknown sender>", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "");
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(String(must(lastSent(), "send body")["text"])).toContain("From: <unknown sender>");
  });

  it("hc-w41: a plain send waits out an answer that takes longer than the client's 5 s read default (hc's started-window), not 'UNCONFIRMED'", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "slow-hc-session", "hello"]);
    });
    expect(exitCode).toBeFalsy();
    expect(logs.join("\n")).not.toContain("UNCONFIRMED");
    expect(logs.join("\n")).toContain("Sent to slow-hc-session");
  }, 20_000);

  it("hc-w45/46: a fan-out to a list waits for its WAVES of eight: 3 seats are one wave, 30 s bound + 15 s margin (3 no-run seats took 15.6 s serially)", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { total: 3, sent: 3, failed: 0, results: [] } }));
    const deps = runningDeps(port, () => asDaemonClient({ post: postFn }));
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "--to", "a@r,b@r,c@r", "hello", "--json"]);
    });
    expect(postFn.mock.calls[0]?.[0]).toBe("/api/transport/broadcast");
    expect(postFn.mock.calls[0]?.[2]).toMatchObject({ timeoutMs: 30_000 + 15_000 });
  });

  it("hc-w45/46: a fan-out the client cannot count (--rig) is budgeted as 32 seats: four waves, 135 s", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { total: 1, sent: 1, failed: 0, results: [] } }));
    const deps = runningDeps(port, () => asDaemonClient({ post: postFn }));
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "--rig", "my-rig", "hello", "--json"]);
    });
    expect(postFn.mock.calls[0]?.[2]).toMatchObject({ timeoutMs: 4 * 30_000 + 15_000 });
  });

  it("P18: a resolvable seat SENDS with its attributed identity — actorSession derived from the seat env, never forged", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "driver@my-rig");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello world"]);
    });
    expect(exitCode).toBeFalsy(); // sent (not refused)
    expect(lastSent()).not.toBeNull(); // dispatch reached the wire
    expect(must(lastSent(), "send body")["actorSession"]).toBe("driver@my-rig");
  });

  // P18 CANONICITY GUARD (rework of the A1 negative control). Two intents, split so the one that still
  // holds cannot ride on the one that no longer does:
  //   SURVIVES — NO SCATTERED FALLBACKS: the `<unknown sender>` literal is DEFINED only at its legitimate
  //     twin sites; a THIRD definition ANYWHERE in src is exactly the drift a lockstep comment cannot catch.
  //   DIES — "exactly ONCE because A1 deleted the CLI fallbacks": P18 (deletion atom) REVERSES A1. An
  //     env-less send now DELIVERS carrying the honest `<unknown sender>` marker (the daemon half delivers-
  //     and-labels the header-absent write), so the CLI RE-GAINS a SINGLE origin — sender-identity.ts,
  //     IMPORTED by send.ts + broadcast.ts (never re-declared). The literal now lives at EXACTLY TWO
  //     byte-identical twin sites: the CLI envelope origin and the daemon's pane-envelope.ts.
  // Asserted as EXACT SET MEMBERSHIP with BOTH twins NAMED — NOT a count/upper bound. A 3rd file fails BY
  // NAME (the offender is printed), and a MISSING twin fails too. cwd-INDEPENDENT: repoRoot is derived from
  // THIS file's own location (walk up to the packages root), never process.cwd() — so the guard is correct
  // whether vitest runs from packages/cli or the repo root.
  it("P18 canonicity: '<unknown sender>' is DEFINED at EXACTLY the two named twin sites — a third fails BY NAME", () => {
    const findRepoRoot = (start: string): string => {
      let dir = start;
      for (let i = 0; i < 25; i++) {
        if (
          fs.existsSync(path.join(dir, "packages", "cli", "src")) &&
          fs.existsSync(path.join(dir, "packages", "daemon", "src"))
        ) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      throw new Error(`repo root (with packages/cli/src + packages/daemon/src) not found upward from ${start}`);
    };
    const repoRoot = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const packagesDir = path.join(repoRoot, "packages");
    const LITERAL = '"<unknown sender>"'; // the double-quoted string-literal token (a definition, not prose)

    // The two legitimate twin definition sites, NAMED (byte-identical envelope twins):
    const EXPECTED_TWINS = [
      "packages/cli/src/sender-identity.ts",       // the SOLE CLI origin — send.ts + broadcast.ts IMPORT it
      "packages/daemon/src/lib/pane-envelope.ts",  // the daemon origin — wrapPaneEnvelope + non-refusable nudge
    ].sort();

    const srcFiles: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") continue;
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && full.includes(`${path.sep}src${path.sep}`)) {
          srcFiles.push(full);
        }
      }
    };
    for (const pkg of fs.readdirSync(packagesDir)) {
      const srcDir = path.join(packagesDir, pkg, "src");
      if (fs.existsSync(srcDir)) walk(srcDir);
    }

    const hits: string[] = [];
    for (const file of srcFiles) {
      const rel = path.relative(repoRoot, file).split(path.sep).join("/"); // normalized, forward-slash
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        const trimmed = line.trim();
        // Skip comment lines (line comments, JSDoc/block-comment bodies) — prose mentions don't count.
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
        if (line.includes(LITERAL)) hits.push(`${rel}:${String(i + 1)}`);
      });
    }

    // (1) EXACT SET of files that DEFINE the literal — a 3rd file (or a missing twin) fails BY NAME.
    const filesWithDef = [...new Set(hits.map((h) => h.slice(0, h.lastIndexOf(":"))))].sort();
    expect(
      filesWithDef,
      `expected '<unknown sender>' DEFINED at EXACTLY: ${EXPECTED_TWINS.join(", ")} — found definitions: ${hits.join(", ") || "(none)"}`,
    ).toEqual(EXPECTED_TWINS);

    // (2) exactly ONE definition PER TWIN (not two literals hiding in one named file).
    for (const twin of EXPECTED_TWINS) {
      const perTwin = hits.filter((h) => h.startsWith(`${twin}:`));
      expect(perTwin.length, `expected exactly ONE definition in ${twin}, found ${String(perTwin.length)}: ${perTwin.join(", ")}`).toBe(1);
    }
  });

  it("send with 409 mid-work prints error and exits non-zero", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "busy-session", "hello"]);
    });
    expect(logs.join("\n")).toContain("mid-task");
    expect(exitCode).toBe(1);
  });

  it("43k2.54 r2: a 409 mid_work refusal reads as refused, never as an unconfirmed delivery", async () => {
    const { stdout, stderr, exitCode } = await captureChannels(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "busy-session", "hello"]);
    });
    // Refused: the daemon's own refusal text on stderr, nothing on stdout. An unconfirmed verdict would print on stdout and
    // say the text may have landed, which is false for a refusal: nothing was pasted.
    expect({ stdout, stderr, exitCode }).toEqual({
      stdout: [],
      stderr: ["Target pane appears mid-task. Use force: true to send anyway."],
      exitCode: 1,
    });
    const all = [...stdout, ...stderr].join("\n");
    expect(all).not.toContain("Delivery UNCONFIRMED");
    expect(all).not.toContain("may have landed");
  });

  it("43k2.54: a fan-out recipient whose outcome is unknown is never counted sent: its line carries 'may have landed', exit 1", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--rig", "my-rig", "unknown-outcome"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("seat-b@my-rig: FAILED — The delivery failed after the attempt began; input may have landed.");
    expect(output).not.toContain("seat-b@my-rig: sent");
    expect(exitCode).toBe(1);
  });

  // 43k2.54 F1: a 202 whose body says ok false is never success: no "Sent to", the unconfirmed verdict, exit 1.
  it("an accepted send whose outcome is unknown (HTTP 202, ok false) prints the unconfirmed verdict, not 'Sent to', and exits 1", async () => {
    const { stdout, stderr, exitCode } = await captureChannels(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "unknown-outcome", "hello"]);
    });
    const output = [...stdout, ...stderr].join("\n");
    expect(output).not.toContain("Sent to");
    expect(stdout).toEqual(["Delivery UNCONFIRMED — the daemon accepted the send but cannot confirm it landed (delivery_outcome_unknown: The delivery failed after the attempt began; input may have landed.); inspect 'rig capture unknown-outcome' before any resend."]);
    expect(exitCode).toBe(1);
  });

  it("--json: the same 202 ok-false answer is printed as the daemon gave it and exits 1", async () => {
    const { stdout, exitCode } = await captureChannels(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "unknown-outcome", "hello", "--json"]);
    });
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ ok: false, reason: "delivery_outcome_unknown" });
    expect(exitCode).toBe(1);
  });

  // OPR.0.4.3.28 correction — an unknown-telemetry send PROCEEDS and PRINTS the advisory on
  // human output (not only in --json).
  it("prints the Advisory on an unknown-proceed send (human output)", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "unknown-advisory", "hello"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Sent to unknown-advisory");
    expect(output).toContain("Advisory:");
    expect(output).toContain("daemon-ingest link DOWN");
    expect(exitCode).toBeUndefined();
  });

  it("carries the advisory as `warning` in --json output", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "unknown-advisory", "hello", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { warning: string };
    expect(parsed.warning).toContain("daemon-ingest link DOWN");
  });

  // OPR.99.0.6.3 — honest delivery-outcome vocabulary; legacy Verified: line preserved.
  it("verify confirmed prints Delivery: delivered AND the legacy Verified: yes", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "verified-session", "hello", "--verify"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Sent to verified-session");
    expect(output).toContain("Verified: yes");
    expect(output).toContain("Delivery: delivered");
  });

  it("verify redraw-race prints Delivery: rendered-unconfirmed (landed, with capture guidance) AND legacy Verified: no", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "racy-session", "hello", "--verify"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Sent to racy-session");
    expect(output).toContain("Verified: no");
    expect(output).toContain("Delivery: rendered-unconfirmed");
    expect(output).toContain("landed");
    expect(output).toContain("rig capture racy-session");
    // The middle is NOT dressed as failure: exit stays clean.
    expect(exitCode).toBeUndefined();
  });

  it("verify genuine transport failure stays an error path, distinct from the middle (discriminator)", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dead-session", "hello", "--verify"]);
    });
    const output = logs.join("\n");
    // HTTP 502 -> error branch; no success lines, exit non-zero.
    expect(output).not.toContain("Sent to dead-session");
    expect(output).not.toContain("Delivery: rendered-unconfirmed");
    expect(output).toContain("not submitted");
    expect(exitCode).toBe(2);
  });

  it("verify --json passes the additive outcome field through", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "racy-session", "hello", "--verify", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { verified: boolean; outcome: string };
    expect(parsed.verified).toBe(false);
    expect(parsed.outcome).toBe("rendered-unconfirmed");
  });

  it("send --json prints raw JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { ok: boolean; sessionName: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.sessionName).toBe("dev-impl@my-rig");
  });

  it("send --wait-for-idle posts waitForIdleMs and extends request timeout", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    }));
    const deps = runningDeps(port, () => asDaemonClient({ post: postFn }));
    const { logs } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "30", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { ok: boolean };
    expect(parsed.ok).toBe(true);
    expect(postFn).toHaveBeenCalledWith(
      "/api/transport/send",
      expect.objectContaining({
        session: "dev-impl@my-rig",
        text: expect.stringContaining("hello") as string,
        waitForIdleMs: 30000,
      }),
      { timeoutMs: 75000 }, // the 30 s idle wait, then a delivery: 30 s bound + 15 s margin
    );
    const sentText = postFn.mock.calls[0]?.[1] as { text: string } | undefined;
    expect(sentText?.text).toContain("To: dev-impl@my-rig");
    expect(sentText?.text).toContain("---\nhello\n---");
    expect(sentText?.text).toContain('↩ Reply: rig send');
  });

  // Seat Messaging S1: `--id` names the message. A repeat must be the same bytes, or the daemon refuses it as a different message.
  it("send --id names the message: the id goes to the daemon, and two runs post the same bytes (no Sent stamp)", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig" } }));
    const deps = runningDeps(port, () => asDaemonClient({ post: postFn }));
    vi.useFakeTimers({ now: new Date("2031-05-06T07:08:00Z"), toFake: ["Date"] });
    try {
      await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--id", "job-1", "--json"]); });
      vi.setSystemTime(new Date("2031-05-06T09:09:00Z"));
      await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--id", "job-1", "--json"]); });
    } finally { vi.useRealTimers(); }
    const bodies = postFn.mock.calls.map((c) => c[1] as { deliveryId: string; text: string });
    expect(bodies.map((b) => b.deliveryId)).toEqual(["job-1", "job-1"]);
    const [first, second] = bodies;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) throw new Error("expected two send bodies");
    expect(first.text).toBe(second.text);
    expect(first.text).not.toContain("Sent:");
  });

  it("send without --id keeps its Sent stamp and a fresh id per run", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig" } }));
    const deps = runningDeps(port, () => asDaemonClient({ post: postFn }));
    for (let i = 0; i < 2; i++) await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--json"]); });
    const bodies = postFn.mock.calls.map((c) => c[1] as { deliveryId: string; text: string });
    const [first, second] = bodies;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) throw new Error("expected two send bodies");
    expect(first.text).toContain("Sent:");
    expect(first.deliveryId).not.toBe(second.deliveryId);
  });

  it("send --id reaches a fan-out, and the ssh relay's remote argv", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { total: 0, sent: 0, failed: 0, results: [] } }));
    await captureLogs(async () => { await makeCmd(runningDeps(port, () => asDaemonClient({ post: postFn }))).parseAsync(["node", "rig", "send", "--to", "a@r,b@r", "hello", "--id", "fan-1", "--json"]); });
    expect((postFn.mock.calls[0]?.[1] as { deliveryId?: string } | undefined)?.deliveryId).toBe("fan-1");
    let captured: readonly string[] = [];
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => { captured = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "remote ok", stderr: "", remoteExitCode: 0 }); },
    };
    await captureLogs(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--host", "vm-test", "--id", "job-2"]); });
    expect(captured[captured.indexOf("--id") + 1]).toBe("job-2");
  });

  describe("S4h: a send to an http host", () => {
    const FAR = "http://sparky:7433";
    const httpRegistry = { hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "sparky", transport: "http" as const, url: FAR }] } }) };
    interface Post { base: string; path: string; body: Record<string, unknown> }
    /** The local daemon answers `local`, which may throw; the far daemon's `/api/transport/send` records and answers ok. */
    function wired(local: () => { status: number; data: Record<string, unknown> }, farData: Record<string, unknown> = { ok: true, sessionName: "dev@rig" }) {
      const posts: Post[] = [];
      const factory = (base: string) => asDaemonClient({
        post: (path: string, body: Record<string, unknown>) => {
          posts.push({ base, path, body });
          return Promise.resolve(base === FAR ? { status: 200, data: farData } : local());
        },
        get: () => Promise.resolve({ status: 200, data: {} }),
      });
      return { posts, deps: { ...runningDeps(port, factory), ...httpRegistry } as SendDeps, far: () => posts.filter((p) => p.base === FAR), near: () => posts.filter((p) => p.path === "/api/messages/send-far") };
    }
    const send = async (deps: SendDeps, ...args: string[]) => {
      const out = await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev@rig", "hello", "--host", "sparky", ...args]); });
      return { stdout: out.stdout.join("\n"), stderr: out.stderr.join("\n"), exitCode: out.exitCode };
    };

    function unsentStall(): DaemonTimeoutError {
      const error = new DaemonTimeoutError("stalled", "ERR_CREDENTIAL_OWNER_UNVERIFIED");
      error.provablyNotSent = true;
      return error;
    }

    it("backs off between attempts when a cross-host send is provably unsent", async () => {
      vi.useFakeTimers();
      const w = wired(() => { throw unsentStall(); });
      try {
        const pending = send(w.deps);
        await vi.advanceTimersByTimeAsync(0);
        expect(w.near()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(99);
        expect(w.near()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(w.near()).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(249);
        expect(w.near()).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        const out = await pending;
        expect(w.near()).toHaveLength(3);
        expect(out.exitCode).toBe(75);
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries an exhausted cross-host stall without falling through to a direct send", async () => {
      const w = wired(() => { throw unsentStall(); });
      const out = await send(w.deps);
      expect(w.near()).toHaveLength(3);
      expect(w.far()).toEqual([]);
      expect(out.exitCode).toBe(75);
      expect(out.stderr).toContain("NOT SENT");
      expect(out.stderr).toContain("queue");
    });

    it("delivers cross-host when the third attempted send clears the stall", async () => {
      let attempts = 0;
      const w = wired(() => {
        attempts += 1;
        if (attempts < 3) throw unsentStall();
        return { status: 200, data: { outcome: "accepted", messageId: "m1", host: "sparky" } };
      });
      const out = await send(w.deps);
      expect(w.near()).toHaveLength(3);
      expect(w.far()).toEqual([]);
      expect(out.stdout).toContain("Accepted for dev@rig");
      expect(out.exitCode).toBeFalsy();
    });

    it("does not retry or report not sent for an unknown cross-host write", async () => {
      const error = unsentStall();
      error.writeOutcome = "unknown";
      const w = wired(() => { throw error; });
      const out = await send(w.deps);
      expect(w.near()).toHaveLength(1);
      expect(w.far()).toEqual([]);
      expect(out.exitCode).toBe(1);
      expect(out.stderr).toContain("may hold the message");
      expect(out.stderr).not.toContain("was not sent");
    });

    it("posts to this host's daemon, never the far one, and says held, not delivered", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "held", messageId: "m1", host: "sparky" } }));
      const out = await send(w.deps);
      expect(w.far()).toEqual([]);
      expect(w.near()[0]?.body).toMatchObject({ host: "sparky", session: "dev@rig" });
      expect(out.stdout).toContain("Held by sparky (m1)");
      expect(out.stdout).not.toMatch(/^Sent to/m);
      expect(out.exitCode).toBeFalsy();
    });

    it("reports an unverifiable cross-host outcome without claiming it is still carried", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "unverifiable", messageId: "m1", host: "sparky" } }));
      const out = await send(w.deps);
      expect(w.far()).toEqual([]);
      expect(out.stdout).toContain("may have arrived");
      expect(out.stdout).not.toContain("this host carries it");
      expect(out.exitCode).toBe(1);
      const json = await send(w.deps, "--json");
      expect(JSON.parse(json.stdout)).toMatchObject({ result: { ok: false, data: { outcome: "unverifiable" } } });
      expect(json.exitCode).toBe(1);
    });

    // workspaces-45hp: urgency rides every http route a cross-host send can take: this host's daemon, and the far daemon directly.
    it("45hp: --urgent carries urgent: true to this host's daemon; without it there is none", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "held", messageId: "m1", host: "sparky" } }));
      await send(w.deps, "--urgent");
      await send(w.deps);
      expect(w.near().map((p) => p.body["urgent"])).toEqual([true, undefined]);
      expect(w.far()).toEqual([]);
    });
    // workspaces-eb1z.2: the key is scoped to this host; it never crosses, by --host or by the agent@rig@host sugar.
    it("eb1z.2: --replace-key with --host is refused, and nothing is posted anywhere", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "held", messageId: "m1", host: "sparky" } }));
      const out = await send(w.deps, "--replace-key", "build-status");
      expect(out.exitCode).toBe(1);
      expect(out.stderr).toContain("--replace-key is scoped to this host and does not cross hosts; this send goes to sparky. Nothing was sent.");
      expect(w.posts).toEqual([]);
    });
    it("eb1z.2: --replace-key with an agent@rig@host target is refused the same way", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "held", messageId: "m1", host: "sparky" } }));
      const out = await captureChannels(async () => { await makeCmd(w.deps).parseAsync(["node", "rig", "send", "dev@rig@sparky", "hello", "--replace-key", "build-status"]); });
      expect(out.exitCode).toBe(1);
      expect(out.stderr.join("\n")).toContain("does not cross hosts; this send goes to sparky. Nothing was sent.");
      expect(w.posts).toEqual([]);
    });
    it("q9sc: warns on each urgent send when the far urgency is unconfirmed, but not for routine sends", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "held", messageId: "m1", host: "sparky" } }));
      expect((await send(w.deps, "--urgent")).stderr).toContain("urgency unconfirmed: the far daemon may have queued this as routine");
      expect((await send(w.deps, "--urgent")).stderr).toContain("urgency unconfirmed: the far daemon may have queued this as routine");
      expect((await send(w.deps)).stderr).not.toContain("urgency unconfirmed");
    });
    it("q9sc: a confirmed urgent acknowledgement suppresses the warning", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "held", messageId: "m1", host: "sparky", urgency: "urgent" } }));
      expect((await send(w.deps, "--urgent")).stderr).not.toContain("urgency unconfirmed");
    });
    it("q9sc: an unconfirmed urgent send puts the warning in the JSON envelope", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "accepted", messageId: "m1", host: "sparky" } }));
      const out = await send(w.deps, "--urgent", "--json");
      expect((JSON.parse(out.stdout) as { urgency_warning: string }).urgency_warning).toContain("urgency unconfirmed");
      expect(out.stderr).toBe("");
    });
    it.each([false, true])("q9sc: direct urgent send warns without an acknowledgement (json=%s)", async (json) => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "old" } }));
      const out = await send(w.deps, "--urgent", ...(json ? ["--json"] : []));
      expect(json ? (JSON.parse(out.stdout) as { urgency_warning: string }).urgency_warning : out.stderr).toContain("urgency unconfirmed");
    });
    it("q9sc: a direct urgent acknowledgement suppresses the warning", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "old" } }), { ok: true, messageId: "wanted", urgency: "urgent" });
      expect((await send(w.deps, "--urgent", "--id", "wanted")).stderr).not.toContain("urgency unconfirmed");
    });
    it.each([false, true])("q9sc F1: a different message id is not an acknowledgement (json=%s)", async (json) => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy" } }), { ok: true, messageId: "other", urgency: "urgent" });
      const out = await send(w.deps, "--urgent", "--id", "wanted", ...(json ? ["--json"] : []));
      expect(w.far()[0]?.body["deliveryId"]).toBe("wanted");
      expect(json ? (JSON.parse(out.stdout) as { urgency_warning: string }).urgency_warning : out.stderr).toContain("urgency unconfirmed");
    });
    it.each([[[] as string[]], [["--verify"]]])("45hp: --urgent %j on the far daemon's own route carries urgent: true", async (extra) => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "sparky has no accept route" } }));
      await send(w.deps, "--urgent", ...extra);
      // workspaces-pna8: with --verify the far daemon also answers the effect check's capture, which carries no message.
      expect(w.far().filter((p) => p.path !== "/api/transport/capture").map((p) => [p.path, p.body["urgent"]])).toEqual([["/api/transport/send", true]]);
    });
    it("45hp (control): the far daemon's own route carries no urgency for a routine send", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "sparky has no accept route" } }));
      await send(w.deps);
      const firstFar = w.far()[0];
      expect(firstFar).toBeDefined();
      if (!firstFar) throw new Error("expected first far post");
      expect(firstFar.body).not.toHaveProperty("urgent");
    });

    it("says accepted while the row is on its way, and carries --id", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "accepted", messageId: "job-1", host: "sparky" } }));
      const out = await send(w.deps, "--id", "job-1");
      expect(w.near()[0]?.body["deliveryId"]).toBe("job-1");
      expect(out.stdout).toContain("Accepted for dev@rig (job-1)");
      expect(w.far()).toEqual([]);
    });

    it("does not fall back to a direct send when far capability is unknown", async () => {
      const w = wired(() => ({ status: 503, data: { error: "Cannot determine sparky capability; check its bearer." } }));
      const out = await send(w.deps);
      expect(w.far()).toEqual([]);
      expect(out.stderr).toContain("Cannot determine sparky capability");
    });

    it("far_legacy runs today's path and tells the sender it is at most once", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "sparky has no accept route" } }));
      const out = await send(w.deps);
      expect(w.far().map((p) => p.path)).toEqual(["/api/transport/send"]);
      expect(out.stdout).toContain("at most once");
      expect(out.stdout).toContain("sparky has no accept route");
      expect(out.stdout).toContain("Sent to dev@rig");
    });

    it("far_legacy under --json says so on the one JSON line", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "old" } }));
      const out = await send(w.deps, "--json");
      expect(JSON.parse(out.stdout.trim())).toMatchObject({ guarantee: "at_most_once", guaranteeReason: "old" });
    });

    it("marks a pre-pump receiver on stderr while preserving the direct send", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "old receiver", binding: "far_unbound" } }));
      const out = await send(w.deps);
      expect(w.far().map((p) => p.path)).toEqual(["/api/transport/send"]);
      expect(out.stdout).toContain("Sent to dev@rig");
      expect(out.stderr).toContain("far_unbound");
    });

    it("marks a pre-pump receiver explicitly in JSON", async () => {
      const w = wired(() => ({ status: 200, data: { outcome: "far_legacy", reason: "old receiver", binding: "far_unbound" } }));
      const out = await send(w.deps, "--json");
      expect(w.far().map((p) => p.path)).toEqual(["/api/transport/send"]);
      expect(JSON.parse(out.stdout.trim())).toMatchObject({ binding: "far_unbound" });
    });

    it("never falls back to direct send when local ownership is unverified", async () => {
      const w = wired(() => { throw new PeerUidUnverifiedError("http://127.0.0.1:1"); });
      const errors: string[] = [];
      const code = await runProgram(makeCmd(w.deps), ["node", "rig", "send", "dev@rig", "hello", "--host", "sparky"], {
        out: () => { /* noop */ }, err: (line) => errors.push(line), exit: () => { /* noop */ },
      });
      expect(w.near()).toHaveLength(1);
      expect(w.far()).toEqual([]);
      expect(code).not.toBe(0);
      expect(errors.join(" ")).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    });

    it("a local daemon with no such route (an older build) runs today's path, with no advisory", async () => {
      const w = wired(() => { throw new DaemonResponseError(404, "404 Not Found"); });
      const out = await send(w.deps);
      expect(w.far().length).toBe(1);
      expect(out.stdout).not.toContain("at most once");
    });

    it("a local daemon that refuses the connection runs today's path: it never needed one", async () => {
      const w = wired(() => { throw new DaemonConnectionError("Cannot connect", "ECONNREFUSED"); });
      await send(w.deps);
      expect(w.far().length).toBe(1);
    });

    it.each([
      ["a timeout", () => new DaemonTimeoutError("slow")],
      ["a lost connection", () => new DaemonConnectionError("reset", "ECONNRESET")],
      ["a refusal with an unknown write outcome", () => { const err = new DaemonConnectionError("refused", "ECONNREFUSED"); err.writeOutcome = "unknown"; return err; }],
      ["a lost body", () => new DaemonResponseError(200, "")],
    ])("%s may have left a row here, so nothing goes direct", async (_name, error) => {
      const w = wired(() => { throw error(); });
      const out = await send(w.deps);
      expect(w.far()).toEqual([]);
      expect(w.near()).toHaveLength(1);
      expect(out.exitCode).toBe(1);
      expect(out.stderr).toContain("may hold the message");
    });

    it("a local refusal is the sender's, and nothing goes direct", async () => {
      const w = wired(() => ({ status: 409, data: { reason: "delivery_identity_conflict", error: "Delivery ID names different content/identity." } }));
      const out = await send(w.deps, "--id", "x");
      expect(w.far()).toEqual([]);
      expect(out.exitCode).toBe(1);
      expect(out.stderr).toContain("different content");
    });

    it("a local refusal under --json is the one JSON line, and exits 1", async () => {
      const w = wired(() => ({ status: 409, data: { reason: "message_already_ended" } }));
      const out = await send(w.deps, "--json");
      expect(JSON.parse(out.stdout.trim())).toMatchObject({ result: { ok: false, status: 409, data: { reason: "message_already_ended" } } });
      expect(w.far()).toEqual([]);
      expect(out.exitCode).toBe(1);
    });

    it("a JSON 404 from a local daemon with no such route runs today's path", async () => {
      const w = wired(() => ({ status: 404, data: { error: "not found" } }));
      await send(w.deps);
      expect(w.far().length).toBe(1);
    });

    it.each([[["--verify"]], [["--raw"]], [["--force"]], [["--wait-for-idle", "1"]]])("%j keeps today's path", async (flags) => {
      const w = wired(() => { throw new Error("no local post"); });
      await send(w.deps, ...flags);
      expect(w.near()).toEqual([]);
      // workspaces-pna8: --verify adds the effect check's capture on the far daemon; the message itself is posted once.
      expect(w.far().filter((p) => p.path === "/api/transport/send").length).toBe(1);
    });
  });

  it("send without wait-for-idle waits 45 s, not the client's 5 s read default (hc holds a send ~5 s; hc-w41)", async () => {
    const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({
      status: 200,
      data: { ok: true, sessionName: "dev-impl@my-rig" },
    }));
    const deps = runningDeps(port, () => asDaemonClient({ post: postFn }));
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
    });
    expect(postFn.mock.calls[0]?.[2]).toMatchObject({ timeoutMs: 45_000 });
  });

  // Slice-03 Atom 6b — --context delivery flag.
  it("send --context resolves a ref to its whole content and sends it (single-seat local)", async () => {
    const posts: { path: string; body: Record<string, unknown> }[] = [];
    const gets: string[] = [];
    const client = asDaemonClient({
      get: (path: string) => { gets.push(path); return Promise.resolve({ status: 200, data: { ref: "packs/brief", text: "BRIEF-CONTENT", bytes: 13, missingFiles: [] } }); },
      post: (path: string, body: unknown) => { posts.push({ path, body: body as Record<string, unknown> }); return Promise.resolve({ status: 200, data: { ok: true, sessionName: "dev@rig" } }); },
    });
    const { exitCode } = await captureChannels(async () => {
      await makeCmd(runningDeps(port, () => client)).parseAsync(["node", "rig", "send", "dev@rig", "--context", "packs/brief", "--raw"]);
    });
    expect(exitCode).toBeUndefined();
    expect(gets.some((g) => g.includes("/api/context-packs/library/by-ref/pieces?ref=") && g.includes(encodeURIComponent("packs/brief")))).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body["session"]).toBe("dev@rig");
    expect(posts[0]?.body["text"]).toBe("BRIEF-CONTENT"); // --raw → no From/To envelope
  });

  it("send --context ABORTS (no send) when the pack has a missing/unreadable member", async () => {
    const posts: unknown[] = [];
    const client = asDaemonClient({
      get: () => Promise.resolve({ status: 200, data: { ref: "packs/broken", text: "X", bytes: 1, missingFiles: [{ path: "gone.md" }] } }),
      post: (_p: string, b: unknown) => { posts.push(b); return Promise.resolve({ status: 200, data: {} }); },
    });
    const { stderr, exitCode } = await captureChannels(async () => {
      await makeCmd(runningDeps(port, () => client)).parseAsync(["node", "rig", "send", "dev@rig", "--context", "packs/broken", "--raw"]);
    });
    expect(exitCode).toBe(1);
    expect(posts).toEqual([]); // no partial context ever sent
    expect(stderr.join("\n")).toMatch(/gone\.md/);
  });

  it("send rejects invalid wait-for-idle values before contacting daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "0"]);
    });
    expect(logs.join("\n")).toContain("positive number");
    expect(exitCode).toBe(1);
    expect(lastSent()).toBeNull();
  });

  it("send rejects wait-for-idle with force before contacting daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--wait-for-idle", "30", "--force"]);
    });
    expect(logs.join("\n")).toContain("cannot be combined");
    expect(exitCode).toBe(1);
    expect(lastSent()).toBeNull();
  });

  // OPR.0.4.1.10 — --raw sends exact text with NO messaging envelope (still guarded server-side).
  it("send --raw posts the exact text without the From/To envelope", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "/compact", "--raw"]);
    });
    expect(lastSent()?.["text"]).toBe("/compact");
    expect(String(lastSent()?.["text"])).not.toContain("To: dev-impl@my-rig");
    expect(String(lastSent()?.["text"])).not.toContain("↩ Reply");
  });

  it("default send (no --raw) wraps the From/To messaging envelope", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
    });
    expect(String(lastSent()?.["text"])).toContain("To: dev-impl@my-rig");
    expect(String(lastSent()?.["text"])).toContain("---\nhello\n---");
  });

  // P21 I4 (specimen-5 security fix, REVERSES ba41fea2): --from is DEPRECATED + IGNORED. The rendered
  // From: and the actorSession DERIVE from the transport identity ($OPENRIG_SESSION_NAME, stamped as
  // X-OpenRig-Session), NEVER a caller-supplied --from string (the forgeable "From: pm-lead" surface the
  // live incident acted upon). A forged --from must not appear anywhere in the outbound envelope.
  it("send --from <origin> is IGNORED — From:/actor derive from the ambient transport identity, not --from", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "seat@my-rig");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
    try {
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--from", "orch-lead@rig-a"]);
      });
      expect(String(lastSent()?.["text"])).toContain("From: seat@my-rig");
      expect(String(lastSent()?.["text"])).not.toContain("orch-lead@rig-a"); // the forged origin never renders
      expect(lastSent()?.["actorSession"]).toBe("seat@my-rig");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("send --dangerously-interact --reason posts the override fields with raw (exact) text", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact", "--reason", "unblock stuck prompt"]);
    });
    expect(lastSent()?.["dangerouslyInteract"]).toBe(true);
    expect(lastSent()?.["reason"]).toBe("unblock stuck prompt");
    expect(lastSent()?.["text"]).toBe("1"); // implies --raw: no envelope
    expect("actorSession" in (lastSendBody ?? {})).toBe(true);
  });

  it("sends a bare carriage return as an explicit prompt interaction", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "\r", "--dangerously-interact", "--reason", "select prompt"]);
    });
    expect(lastSent()?.["text"]).toBe("\r");
    expect(lastSent()?.["dangerouslyInteract"]).toBe(true);
  });

  it("refuses a bare carriage return without the explicit interaction override", async () => {
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "\r"]);
    });
    expect(exitCode).toBe(1);
    expect(lastSent()).toBeNull();
  });

  it("send --dangerously-interact without --reason is rejected before contacting the daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact"]);
    });
    expect(logs.join("\n")).toContain("requires --reason");
    expect(exitCode).toBe(1);
    expect(lastSent()).toBeNull();
  });

  it("send --dangerously-interact + --wait-for-idle is rejected before contacting the daemon", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--dangerously-interact", "--reason", "x", "--wait-for-idle", "30"]);
    });
    expect(logs.join("\n")).toContain("cannot be combined with --wait-for-idle");
    expect(exitCode).toBe(1);
    expect(lastSent()).toBeNull();
  });

  // OPR.0.4.1.10 — cross-host argv must forward the new flags so the remote rig applies the same guard.
  it("send --host forwards --raw/--dangerously-interact/--reason in the reconstructed remote argv", async () => {
    const captured: { argv?: readonly string[] } = {};
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => { captured.argv = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "remote ok", stderr: "", remoteExitCode: 0 }); },
    };
    await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "1", "--host", "vm-test", "--raw", "--dangerously-interact", "--reason", "why now"]);
    });
    const argv = [...must(captured.argv, "captured argv")];
    expect(argv).toContain("--raw");
    expect(argv).toContain("--dangerously-interact");
    const ri = argv.indexOf("--reason");
    expect(ri).toBeGreaterThan(-1);
    expect(argv[ri + 1]).toBe("why now");
  });

  // Slice-03 Atom 6b QA fix — the agent@rig@host SUGAR host folds in AFTER the
  // early --context guard, so --context must be re-rejected after the fold: it
  // must NEVER reach the cross-host argv (which would ship literal null with no
  // message, or silently drop the context with one). Both forms pinned.
  it("send --context rejects the agent@rig@host sugar cross-host form (NO message) — never reaches remote argv", async () => {
    let captured: readonly string[] | null = null;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => { captured = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }); },
    };
    const { stderr, exitCode } = await captureChannels(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "--context", "packs/x"]);
    });
    expect(exitCode).toBe(1);
    expect(captured).toBeNull(); // never reached cross-host → no null shipped
    expect(stderr.join("\n")).toMatch(/--host|agent@rig@host/);
  });

  // workspaces-45hp: over ssh the remote `rig send` is a single-seat local send there, so --urgent rides in its options, before the `--`.
  it.each([[["dev-impl@my-rig@vm-test"]], [["--host", "vm-test", "dev-impl@my-rig"]]])("45hp: send %j --urgent puts --urgent in the remote argv, before the end of options", async (target) => {
    const capture: { argv: readonly string[] | null } = { argv: null };
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => { capture.argv = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }); },
    };
    const { exitCode } = await captureChannels(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", ...target, "stop now", "--urgent"]);
    });
    expect(exitCode).toBeFalsy();
    const argv: readonly string[] = capture.argv ?? [];
    expect(argv.indexOf("--urgent")).toBeGreaterThan(-1);
    expect(argv.indexOf("--urgent")).toBeLessThan(argv.indexOf("--"));
    expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["dev-impl@my-rig", "stop now"]);
  });
  it.each(["missing", "wrong", "matching"])("q9sc F2: ssh urgency confirmation %s", async (ack) => {
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => {
        expect(argv).toContain("--json");
        expect(argv[argv.indexOf("--id") + 1]).toBe("expected");
        const data = ack === "missing" ? { messageId: "expected" } : { messageId: ack === "wrong" ? "other" : "expected", urgency: "urgent" };
        return Promise.resolve({ ok: true, failedStep: "none", stdout: JSON.stringify(data), stderr: "", remoteExitCode: 0 });
      },
    };
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const out = await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "hello", "--urgent", "--id", "expected"]); });
      expect(out.stderr.join("\n").includes("urgency unconfirmed")).toBe(ack !== "matching");
    } finally { write.mockRestore(); }
  });
  it.each(["malformed", "wrong", "matching"])("q9sc F2: ssh JSON and generated id, %s", async (ack) => {
    let hasExplicitId = false;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => {
        hasExplicitId = argv.includes("--id");
        const stdout = ack === "malformed" ? "old remote output" : JSON.stringify({ ...(ack === "wrong" ? {} : { messageId: "remote-generated" }), urgency: "urgent" });
        return Promise.resolve({ ok: true, failedStep: "none", stdout, stderr: "", remoteExitCode: 0 });
      },
    };
    const out = await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "hello", "--urgent", "--json"]); });
    expect(hasExplicitId).toBe(false);
    const envelope = JSON.parse(out.stdout.join("\n")) as { urgency_warning?: string };
    expect(Boolean(envelope.urgency_warning)).toBe(ack !== "matching");
    expect(out.stderr).toEqual([]);
  });
  it.each([false, true])("q9sc F2: relay round-trip through remote CLI (daemon confirms=%s)", async (confirms) => {
    let posted: Record<string, unknown> | undefined;
    const sent = () => posted;
    const remoteFactory = () => asDaemonClient({
      post: (_path: string, body: Record<string, unknown>) => {
        posted = body;
        return Promise.resolve({ status: 200, data: { messageId: body["deliveryId"], ...(confirms ? { urgency: "urgent" } : {}) } });
      },
    });
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: async (_host, argv) => {
        const remote = await captureChannels(async () => { await makeCmd(runningDeps(port, remoteFactory)).parseAsync(["node", ...argv]); });
        expect(remote.exitCode).toBeFalsy();
        return { ok: true, failedStep: "none", stdout: remote.stdout.join("\n"), stderr: remote.stderr.join("\n"), remoteExitCode: 0 };
      },
    };
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const out = await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "hello", "--urgent"]); });
      expect(sent()?.["urgent"]).toBe(true);
      expect(typeof posted?.["deliveryId"]).toBe("string");
      expect(out.stdout.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(write).not.toHaveBeenCalled();
      expect(out.stderr.join("\n").includes("urgency unconfirmed")).toBe(!confirms);
    } finally { write.mockRestore(); }
  });
  it.each([
    [{ messageId: "m1", urgency: "urgent", warning: "careful" }, "Advisory: careful"],
    [{ messageId: "m1", urgency: "urgent", outcome: "retained", reason: "handed_to_pump", warning: "pending" }, "Accepted for dev-impl@my-rig (m1). pending"],
    [{ messageId: "m1", urgency: "urgent", outcome: "retained", reason: "typing_guard", warning: "wait" }, "Retained, not delivered to dev-impl@my-rig. wait"],
  ])("q9sc: urgent SSH human rendering preserves remote outcome %#", async (data, expected) => {
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: () => Promise.resolve({ ok: true, failedStep: "none", stdout: JSON.stringify(data), stderr: "", remoteExitCode: 0 }),
    };
    const out = await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "hello", "--urgent"]); });
    expect(out.stdout.join("\n")).toContain(expected);
    expect(out.stderr).toEqual([]);
  });
  it("q9sc: urgent SSH renders verification from an older response", async () => {
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: () => Promise.resolve({ ok: true, failedStep: "none", stdout: JSON.stringify({ messageId: "m1", verified: true }), stderr: "", remoteExitCode: 0 }),
    };
    const out = await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "hello", "--urgent", "--verify"]); });
    expect(out.stdout.join("\n")).toContain("Verified: yes");
    expect(out.stderr.join("\n")).toContain("urgency unconfirmed");
  });
  it("45hp (control): an ssh send without --urgent puts no --urgent in the remote argv", async () => {
    let captured: readonly string[] | null = null;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => { captured = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }); },
    };
    await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "later"]); });
    expect(captured).not.toBeNull();
    expect(captured).not.toContain("--urgent");
  });

  it("send --context rejects the sugar cross-host form (WITH message) — context not silently dropped", async () => {
    let captured: readonly string[] | null = null;
    const deps: SendDeps = {
      ...runningDeps(port),
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
      crossHostRun: (_host, argv) => { captured = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }); },
    };
    const { exitCode } = await captureChannels(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig@vm-test", "msg", "--context", "packs/x"]);
    });
    expect(exitCode).toBe(1);
    expect(captured).toBeNull(); // rejected before cross-host → context never dropped
  });

  // OPR.0.4.3.30 — `rig send` fan-out targeting (--to / --pod / --rig).
  it.each(["exhausted", "recovered", "unknown"] as const)("fan-out handles a %s stall safely", async (scenario) => {
    const error = new DaemonTimeoutError("stalled", "ERR_CREDENTIAL_OWNER_UNVERIFIED");
    error.provablyNotSent = true;
    if (scenario === "unknown") error.writeOutcome = "unknown";
    let attempts = 0;
    const post = vi.fn((route: string) => {
      expect(route).toBe("/api/transport/broadcast");
      attempts += 1;
      if (scenario !== "recovered" || attempts < 3) return Promise.reject(error);
      return Promise.resolve({ status: 200, data: { total: 2, sent: 2, failed: 0, results: [
        { ok: true, sessionName: "a@r" }, { ok: true, sessionName: "b@r" },
      ] } });
    });
    const deps = runningDeps(port, () => asDaemonClient({ post }));
    const out = await captureChannels(async () => { await makeCmd(deps).parseAsync(["node", "rig", "send", "--to", "a@r,b@r", "hello"]); });
    expect(post).toHaveBeenCalledTimes(scenario === "unknown" ? 1 : 3);
    if (scenario === "recovered") {
      expect(out.exitCode).toBeFalsy();
      expect(out.stdout.join("\n")).toContain("a@r: sent");
    } else {
      expect(out.exitCode).toBe(scenario === "exhausted" ? 75 : 1);
      expect(out.stderr.join("\n")).toContain(scenario === "exhausted" ? "NOT SENT" : "UNCONFIRMED");
    }
  });

  it("send --to a,b fans out to /broadcast with a sessions list and prints per-recipient summary", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hello team"]);
    });
    expect(lastSent()).toBeNull(); // NOT the single-seat path
    expect(lastBody()?.["sessions"]).toEqual(["dev-impl@my-rig", "dev-qa@my-rig"]);
    expect(lastBody()?.["text"]).toBe("hello team"); // bare — daemon wraps per recipient
    const output = logs.join("\n");
    expect(output).toContain("dev-impl@my-rig: sent");
    expect(output).toContain("dev-qa@my-rig: sent");
    expect(output).toContain("2/2 delivered");
    expect(exitCode).toBeUndefined();
  });

  it("send fan-out refuses whitespace-only content before broadcast transport", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", " \t"]);
    });
    expect(exitCode).toBe(1);
    expect(lastBody()).toBeNull();
    expect(logs.join("\n")).toMatch(/empty or whitespace-only/i);
  });

  it("send --to accepts repetition (--to a --to b) and sets the daemon-side envelopeSender", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "--to", "dev-qa@my-rig", "hi"]);
    });
    expect(lastBody()?.["sessions"]).toEqual(["dev-impl@my-rig", "dev-qa@my-rig"]);
    // Non-raw fan-out: the daemon wraps per recipient, so the CLI passes a sender + BARE text.
    expect(typeof lastBody()?.["envelopeSender"]).toBe("string");
    expect(String(lastBody()?.["text"])).not.toContain("To:");
  });

  it("send --pod posts a pod target to /broadcast", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--pod", "dev", "pod message"]);
    });
    expect(lastBody()?.["pod"]).toBe("dev");
    expect(lastBody()?.["text"]).toBe("pod message");
    expect(logs.join("\n")).toContain("2/2 delivered");
  });

  it("send --rig posts a rig target to /broadcast", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--rig", "my-rig", "rig message"]);
    });
    expect(lastBody()?.["rig"]).toBe("my-rig");
    expect(logs.join("\n")).toContain("2/2 delivered");
  });

  it("fan-out with one recipient failing prints which failed, the summary, and exits nonzero", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "seat-a@my-rig,seat-b@my-rig", "partial"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("seat-a@my-rig: sent");
    expect(output).toContain("seat-b@my-rig: FAILED — target needs input");
    expect(output).toContain("1/2 delivered");
    expect(exitCode).toBe(1);
  });

  // ── S3 (OPR.0.5.4.6) — delivery honesty: "sent" must mean CONSUMED, never
  // merely typed. RED-first proof assets at proof-item altitude (the lock may
  // refine wording; the OUTCOMES asserted here are the locked contract):
  // staged-vs-consumed is discriminated by PANE EFFECT (the walk pattern
  // generalized), the staged report names its evidence, and the remedy is the
  // single submit path — never a blind re-send.
  describe("a gated seat's answer", () => {
    it("a message the pump took reads Accepted, with its id, and never Retained", async () => {
      const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "gated-session", "hello"]); });
      const text = logs.join("\n");
      expect(text).toContain("Accepted for gated-session (seat-msg-7).");
      expect(text).toContain("Accepted, not yet received");
      expect(text).not.toContain("Retained");
    });

    it("a message the typing guard holds still reads Retained", async () => {
      const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "send", "held-session", "hello"]); });
      expect(logs.join("\n")).toContain("Retained, not delivered to held-session.");
    });
  });

  describe("S3 — delivery honesty (OPR.0.5.4.6): staged-vs-consumed by pane effect", () => {
    it.each(["initial capture", "guarded submit", "recheck capture"].flatMap((site) => [false, true].flatMap((fanout) => [false, true].map((json) => ({ site, fanout, json })))))("hwzc: keeps $site refusal guidance (fanout=$fanout json=$json)", async ({ site, fanout, json }) => {
      const hint = `Resolve ${site} access.`;
      let captures = 0;
      let sends = 0;
      const client = asDaemonClient({
        post: (route: string, body?: unknown) => {
          const payload = (body ?? {}) as Record<string, unknown>;
          if (route.endsWith("/broadcast")) { sends++; return Promise.resolve({ status: 200, data: { results: [{ sessionName: "seat-a", ok: true }], sent: 1, total: 1 } }); }
          if (route.endsWith("/capture")) {
            captures++;
            if ((site === "initial capture" && captures === 1) || (site === "recheck capture" && captures === 2)) return Promise.resolve({ status: 403, data: { error: "outside_tailnet", what_to_do: hint } });
            return Promise.resolve({ status: 200, data: { content: "❯ hello there" } });
          }
          if (payload["submitOnly"]) return Promise.resolve(site === "guarded submit" ? { status: 403, data: { error: "outside_tailnet", what_to_do: hint } } : { status: 200, data: {} });
          sends++;
          return Promise.resolve({ status: 200, data: { verified: true } });
        },
      });
      const args = fanout ? ["--to", "seat-a,seat-b", "hello there"] : ["seat-a", "hello there"];
      const result = await captureLogs(() => makeCmd(runningDeps(port, () => client)).parseAsync(["node", "rig", "send", ...args, "--verify", "--raw", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
      expect(result.logs.join("\n"), `${site} fanout=${String(fanout)} json=${String(json)}`).toContain(hint);
      if (json) {
        const firstLog = result.logs[0];
        expect(firstLog).toBeDefined();
        if (firstLog === undefined) throw new Error("expected JSON output log");
        const output = JSON.parse(firstLog) as { effectCheck?: { whatToDo?: string }; effectChecks?: { effect: { whatToDo?: string } }[] };
        expect(fanout ? output.effectChecks?.[0]?.effect.whatToDo : output.effectCheck?.whatToDo).toBe(hint);
      }
      expect(sends).toBe(1);
    });
    it("PROOF-1: a send whose text sits AT the prompt is reported STAGED — by pane effect, not the transport's verified:true", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      // RED at current bytes: the transport's false "delivered" is echoed as
      // "Verified: yes" and no staged report exists.
      expect(output).toMatch(/staged/i);
      expect(output).toMatch(/not (yet )?consumed|not submitted|still at the prompt/i);
    });

    it("PROOF-1b: a `»` Codex 0.153 prompt is staged evidence through the shared glyph set", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "codex153-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).toMatch(/staged/i);
    });

    it("PROOF-2: a genuinely consumed send verifies positively and is NEVER reported staged", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "consumed-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).not.toMatch(/staged/i);
      expect(output).toContain("Verified: yes");
    });

    it("PROOF-3: the staged remedy is the single submit path — exactly one plain-text send, no blind re-send suggested or performed", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      // exactly ONE plain-text delivery of these bytes ever hits the wire
      // (the non-raw send envelopes the payload, so match by containment; the
      // submit-path request carries NO text at all)
      const plainSends = sendBodies.filter((b) => !b["submitOnly"] && typeof b["text"] === "string" && b["text"].includes("hello there"));
      expect(plainSends).toHaveLength(1);
      const submits = sendBodies.filter((b) => b["submitOnly"]);
      expect(submits.length).toBeLessThanOrEqual(1); // one guarded Enter, never more
      for (const s of submits) expect(s["text"] ?? "").toBeFalsy(); // the submit path types nothing
      // the report points at the submit path, never a re-send
      expect(output).toMatch(/submit|Enter/i);
      expect(output).not.toMatch(/re-?send|send again/i);
    });

    // ── Wave-1 fix round 1 (r2 BLOCKING row 91b29490) ──
    it("F3: a stale pasted-text placeholder in SCROLLBACK is NOT staged evidence — no staged report, no guarded submit fired", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "stale-scroll-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).not.toMatch(/staged/i);
      // and the submit path must never fire on history
      expect(sendBodies.filter((b) => b["submitOnly"])).toHaveLength(0);
      expect(output).toContain("Verified: yes"); // the transport verdict stands
    });

    it("F2: --json with --verify carries the effect classification in the envelope (staged case)", async () => {
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify", "--json"]);
      });
      const envelope = JSON.parse(logs.find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
      const effect = envelope["effectCheck"] as Record<string, unknown> | undefined;
      expect(effect).toBeDefined();
      if (!effect) throw new Error("expected effectCheck in envelope");
      expect(effect["state"]).toBe("staged");
      expect(exitCode).toBe(1); // staged-not-cleared is not a silent success in JSON either
    });

    it("F2: fan-out with --verify reports per-recipient effect — staged named, consumed never claimed staged", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "staged-session,consumed-session", "hello there", "--verify"]);
      });
      // Strip the seat NAMES before matching, so "staged-session: sent" can
      // never satisfy the staged-effect assertion by its name alone (the
      // pre-fix strawman this test's first RED run caught).
      const scrub = (l: string) => l.replace(/staged-session|consumed-session/g, "SEAT");
      const lines = logs.join("\n").split("\n");
      const stagedEffectLines = lines.filter((l) => l.includes("staged-session") && /staged/i.test(scrub(l)));
      expect(stagedEffectLines.length).toBeGreaterThan(0); // RED pre-fix: no effect line exists
      const consumedEffectClaims = lines.filter((l) => l.includes("consumed-session") && /staged/i.test(scrub(l)));
      expect(consumedEffectClaims).toHaveLength(0);
    });

    // ── Wave-1 fix round 2 (r2 BLOCKING row b5ad5131; desk refinement: ONE
    // verdict per recipient, identity BEFORE placeholder attribution) ──
    it("R2-F1 human: a staged-unresolved recipient gets NO sent line and is NOT counted delivered — one verdict only", async () => {
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "staged-session,consumed-session", "hello there", "--verify"]);
      });
      const lines = logs.join("\n").split("\n");
      // the false lines must be ABSENT (desk-binding): no unqualified sent, no delivered count including it
      expect(lines.some((l) => /^staged-session: sent\b/.test(l))).toBe(false);
      expect(lines.join("\n")).toContain("1/2 delivered");
      expect(lines.join("\n")).not.toContain("2/2 delivered");
      // and exactly one verdict line for the staged recipient
      expect(lines.filter((l) => l.startsWith("staged-session:"))).toHaveLength(1);
      expect(exitCode).toBe(1);
    });

    it("R2-F1 json: the same recipient can never be simultaneously delivered and staged-not-consumed in the envelope", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "staged-session,consumed-session", "hello there", "--verify", "--json"]);
      });
      const envelope = JSON.parse(logs.find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
      const results = (envelope["results"] as Record<string, unknown>[] | undefined) ?? [];
      const stagedRow = results.find((r) => r["sessionName"] === "staged-session");
      expect(stagedRow).toBeDefined();
      if (!stagedRow) throw new Error("expected staged-session row in results");
      // ONE verdict: the staged-unresolved row is not a delivery claim
      expect(stagedRow["ok"]).toBe(false);
      expect(stagedRow["outcome"]).toBe("staged-not-consumed");
      expect(stagedRow["verified"]).not.toBe(true);
      // Round-3 (r2 row 00fb3a68): the AGGREGATE is derived from the classified
      // encoded outcomes — a staged-unresolved recipient is never counted sent.
      expect(envelope["sent"]).toBe(1); // RED at 57b69e405: raw transport sent:2
      expect(envelope["failed"]).toBe(1);
    });

    it("R2-F1 json single-send: a staged-unresolved envelope carries no delivered claim beside the staged effect", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "staged-session", "hello there", "--verify", "--json"]);
      });
      const envelope = JSON.parse(logs.find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
      expect((envelope["effectCheck"] as Record<string, unknown>)["state"]).toBe("staged");
      expect(envelope["verified"]).not.toBe(true);
      expect(envelope["outcome"]).toBe("staged-not-consumed");
    });

    it("R2-F2: an unrelated size-mismatched placeholder is UNVERIFIABLE — never staged-as-this-send, never a guarded submit", async () => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "unrelated-paste-session", "hello there", "--verify"]);
      });
      const output = logs.join("\n");
      expect(output).not.toMatch(/staged, not consumed/i); // no staged-as-this-send claim
      expect(sendBodies.filter((b) => b["submitOnly"])).toHaveLength(0); // the submit path never fires on foreign content
      expect(output).toMatch(/unverifiable|not .{0,20}this send|does not match this send/i);
      expect(output).toContain("Verified: yes"); // the transport verdict stands, honestly qualified
    });
  });

  // S2 (OPR.0.5.4.3): the fan-out renderer must SURFACE an additive warning —
  // an env-less operator sees the notice, never "sent" lines alone.
  it("fan-out renderer surfaces the unknown-sender notice from the response warning", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "warn-notice"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("dev-impl@my-rig: sent");
    expect(output).toContain("Advisory:");
    expect(output).toMatch(/no way of knowing who sent/i);
    expect(output).toMatch(/sign/i);
  });

  it("fan-out --raw sends bare exact text with NO envelopeSender (no per-recipient wrap)", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "/compact", "--raw"]);
    });
    expect(lastBody()?.["text"]).toBe("/compact");
    expect("envelopeSender" in (lastBroadcastBody ?? {})).toBe(false);
  });

  it("fan-out --dangerously-interact --reason plumbs the danger fields (bare text, no envelope)", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "1", "--dangerously-interact", "--reason", "drive stuck prompts"]);
    });
    expect(lastBody()?.["dangerouslyInteract"]).toBe(true);
    expect(lastBody()?.["reason"]).toBe("drive stuck prompts");
    expect(lastBody()?.["text"]).toBe("1");
    expect("envelopeSender" in (lastBroadcastBody ?? {})).toBe(false);
  });

  it("rejects combining a bare seat with a fan-out flag", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--pod", "dev"]);
    });
    expect(logs.join("\n")).toContain("cannot be combined with --to/--pod/--rig");
    expect(exitCode).toBe(1);
    expect(lastBody()).toBeNull();
    expect(lastSent()).toBeNull();
  });

  it("rejects more than one fan-out mode at once", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--pod", "dev", "--rig", "my-rig", "hello"]);
    });
    expect(logs.join("\n")).toContain("exactly ONE target");
    expect(exitCode).toBe(1);
    expect(lastBody()).toBeNull();
  });

  it("rejects --wait-for-idle with a multi/pod/rig target", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "--rig", "my-rig", "hello", "--wait-for-idle", "30"]);
    });
    expect(logs.join("\n")).toContain("not supported with a multi/pod/rig target");
    expect(exitCode).toBe(1);
    expect(lastBody()).toBeNull();
  });

  it("single-seat send is UNCHANGED — still posts to /send, byte-identical envelope, no /broadcast", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
    });
    expect(lastBody()).toBeNull();
    expect(lastSent()?.["session"]).toBe("dev-impl@my-rig");
    expect(String(lastSent()?.["text"])).toContain("To: dev-impl@my-rig");
  });

  it("send --help includes rediscovery examples + the new guard flags", () => {
    const cmd = sendCommand(runningDeps(port));
    const helpText = cmd.helpInformation();
    expect(helpText).toContain("--verify");
    expect(helpText).toContain("--force");
    expect(helpText).toContain("--wait-for-idle");
    expect(helpText).toContain("--raw");
    expect(helpText).toContain("--dangerously-interact");
    expect(helpText).toContain("pane only");
    expect(helpText).toContain("dev-impl@my-rig");
  });

  // OPR.0.4.3.28 B1 code-review fix — the help text must reflect the corrected
  // proceed-with-advisory behavior, NOT the obsolete fail-closed-on-unknown contract
  // (which would keep steering operators toward the deprecated --dangerously-interact bridge).
  // The narrative contract lives in addHelpText("after"), which helpInformation() omits —
  // capture the FULL `--help` render via configureOutput + exitOverride.
  it("send --help documents proceed-with-advisory on unknown telemetry, not fail-closed", () => {
    const cmd = sendCommand(runningDeps(port));
    let helpText = "";
    cmd.configureOutput({ writeOut: (s) => { helpText += s; }, writeErr: (s) => { helpText += s; } });
    cmd.exitOverride();
    try { cmd.parse(["node", "send", "--help"]); } catch { /* exitOverride throws on --help */ }
    expect(helpText.toLowerCase()).not.toContain("fails closed");
    expect(helpText).toContain("advisory");
    expect(helpText).toMatch(/PROCEEDS with an\s+advisory/); // \s+ tolerates the help line-wrap
    // The positive-picker refusal contract is still documented.
    expect(helpText.toLowerCase()).toContain("refused");
  });

  // OF-246 — Pi seats wrote `rig send <seat> "...`code`..."` and the shell ran the backticks (4 times on
  // 2026-11-05; the same class as the 2026-10-29 incident where a double-quoted body ran `rig down`). The help
  // is where an agent learns the form, so it must teach the safe one first and say the unsafe one out loud.
  it("send --help teaches the quoted-heredoc --file - form first, single quotes after, and warns against double-quoting backticks", () => {
    const cmd = sendCommand(runningDeps(port));
    let helpText = "";
    cmd.configureOutput({ writeOut: (s) => { helpText += s; }, writeErr: (s) => { helpText += s; } });
    cmd.exitOverride();
    try { cmd.parse(["node", "send", "--help"]); } catch { /* exitOverride throws on --help */ }
    const examples = helpText.slice(helpText.indexOf("Examples:"), helpText.indexOf("WARNING:"));
    expect(examples.length).toBeGreaterThan("Examples:".length);
    const lines = examples.split("\n").filter((l) => l.trim().startsWith("rig send"));
    // First example is the heredoc form.
    expect(lines[0]).toContain("rig send dev-impl@my-rig --file - <<'EOF'");
    // Heredoc example precedes every positional-body example.
    const firstPositional = examples.indexOf("rig send dev-impl@my-rig 'Context update");
    expect(firstPositional).toBeGreaterThan(examples.indexOf("<<'EOF'"));
    // No example puts a body in double quotes: that is the form that taught the bad habit.
    expect(lines.filter((l) => l.includes('"'))).toEqual([]);
    // The explicit warning line, after the examples.
    expect(helpText).toContain("WARNING: never double-quote a body that contains backticks or $(...).");
    expect(helpText.indexOf("WARNING:")).toBeGreaterThan(helpText.indexOf("Examples:"));
  });

  // -------------------------------------------------------------------------
  // --file: message text from a file/stdin so the SHELL never interprets it. Live incidents: a
  // double-quoted `$(env)` wrote credential values into a note; a quoted `devicectl terminate`
  // re-ran. These tests pin that the text reaches the daemon payload byte for byte.
  // -------------------------------------------------------------------------
  describe("--file / stdin message text", () => {
    const HOSTILE = "report\n$(echo PWNED)\n`echo PWNED`\n---\nnot an option\n";
    let tmpDir: string;
    beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rig-send-file-")); });
    afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

    function writeTmp(name: string, content: string | Buffer): string {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, content);
      return p;
    }

    it("MEASURE: a positional trailing newline is sent verbatim (the CLI never strips) — --file matches by preserving", async () => {
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "body\n", "--raw"]);
      });
      expect(lastSent()?.["text"]).toBe("body\n");
    });

    it("reads a real file (no seam): hostile text passes byte for byte, trailing newline kept, no shell involved", async () => {
      const file = writeTmp("report.md", HOSTILE);
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--raw"]);
      });
      expect(lastSent()?.["text"]).toBe(HOSTILE);
    });

    it("the default envelope wraps the file text unmodified; a leading --- body is not an option and renders literally", async () => {
      const file = writeTmp("dashes.md", "---\nbody starts with dashes");
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file]);
      });
      expect(String(lastSent()?.["text"])).toContain("\n---\n---\nbody starts with dashes\n---\n↩ Reply");
    });

    it("--file - reads stdin: hostile text passes literally, trailing newline kept", async () => {
      const deps: SendDeps = { ...runningDeps(port), readStdin: () => Promise.resolve(HOSTILE) };
      await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", "-", "--raw"]);
      });
      expect(lastSent()?.["text"]).toBe(HOSTILE);
    });

    it("preserves non-ASCII UTF-8 and CRLF exactly", async () => {
      const text = "naïve — ✓ 日本語\r\nsecond line\r\n";
      const file = writeTmp("u.txt", Buffer.from(text, "utf8"));
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--raw"]);
      });
      expect(lastSent()?.["text"]).toBe(text);
    });

    it("preserves a leading UTF-8 BOM (bytes in, bytes out)", async () => {
      const text = "\uFEFFhello";
      const file = writeTmp("bom.txt", Buffer.from(text, "utf8"));
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--raw"]);
      });
      expect(lastSent()?.["text"]).toBe(text);
    });

    it("rejects a file that is not valid UTF-8 and sends nothing", async () => {
      const file = writeTmp("bad.bin", Buffer.from([0x68, 0x69, 0xff, 0xfe]));
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file]);
      });
      expect(exitCode).toBe(1);
      expect(logs.join("\n")).toContain("Cannot read message");
      expect(lastSent()).toBeNull();
    });

    it("positional text AND --file is an error naming both, nothing sent (single seat)", async () => {
      const file = writeTmp("a.md", "from file");
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "positional", "--file", file]);
      });
      expect(exitCode).toBe(1);
      expect(logs.join("\n")).toContain("EITHER as a positional argument OR with --file");
      expect(lastSent()).toBeNull();
    });

    it("positional message AND --file is an error on fan-out too, nothing broadcast", async () => {
      const file = writeTmp("a.md", "from file");
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "a,b", "positional", "--file", file]);
      });
      expect(exitCode).toBe(1);
      expect(logs.join("\n")).toContain("EITHER as a positional argument OR with --file");
      expect(lastBody()).toBeNull();
    });

    it("an empty file is an error and nothing is sent", async () => {
      const file = writeTmp("empty.md", "");
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file]);
      });
      expect(exitCode).toBe(1);
      expect(logs.join("\n")).toContain("is empty or whitespace-only; nothing was sent");
      expect(lastSent()).toBeNull();
    });

    it("a whitespace-only file and empty stdin are errors and nothing is sent", async () => {
      const file = writeTmp("ws.md", " \n\t\n");
      const first = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file]);
      });
      expect(first.exitCode).toBe(1);
      const deps: SendDeps = { ...runningDeps(port), readStdin: () => Promise.resolve("") };
      const second = await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", "-"]);
      });
      expect(second.exitCode).toBe(1);
      expect(second.logs.join("\n")).toContain("(stdin)");
      expect(lastSent()).toBeNull();
    });

    it("a missing file is an error naming the path and nothing is sent", async () => {
      const missing = path.join(tmpDir, "nope.md");
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", missing]);
      });
      expect(exitCode).toBe(1);
      expect(logs.join("\n")).toContain(`Cannot read message from --file ${missing}`);
      expect(lastSent()).toBeNull();
    });

    it("an empty fan-out file broadcasts nothing", async () => {
      const file = writeTmp("empty.md", "");
      const { exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "a,b", "--file", file]);
      });
      expect(exitCode).toBe(1);
      expect(lastBody()).toBeNull();
    });

    it("--to a,b with --file broadcasts the exact file text to both recipients", async () => {
      const file = writeTmp("fan.md", HOSTILE);
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "--to", "a@my-rig,b@my-rig", "--file", file, "--raw"]);
      });
      expect(lastBody()?.["text"]).toBe(HOSTILE);
      expect(lastBody()?.["sessions"]).toEqual(["a@my-rig", "b@my-rig"]);
    });

    it("--pod and --rig with --file (stdin) broadcast the exact file text", async () => {
      const deps: SendDeps = { ...runningDeps(port), readStdin: () => Promise.resolve(HOSTILE) };
      await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "--pod", "dev", "--file", "-", "--raw"]);
      });
      expect(lastBody()?.["text"]).toBe(HOSTILE);
      expect(lastBody()?.["pod"]).toBe("dev");
      lastBroadcastBody = null;
      await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "--rig", "my-rig", "--file", "-", "--raw"]);
      });
      expect(lastBody()?.["text"]).toBe(HOSTILE);
      expect(lastBody()?.["rig"]).toBe("my-rig");
    });

    it("--dangerously-interact takes its keystrokes from --file as well (same text path, still requires --reason)", async () => {
      const file = writeTmp("keys.txt", "1");
      await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--dangerously-interact", "--reason", "unblock"]);
      });
      expect(lastSent()?.["text"]).toBe("1");
      expect(lastSent()?.["dangerouslyInteract"]).toBe(true);
      const { exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--dangerously-interact"]);
      });
      expect(exitCode).toBe(1);
    });

    it("--host forwards the file text as the remote text argument (ssh argv)", async () => {
      const captured: { argv?: readonly string[] } = {};
      const deps: SendDeps = {
        ...runningDeps(port),
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
        crossHostRun: (_host, argv) => { captured.argv = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }); },
      };
      const file = writeTmp("remote.md", HOSTILE);
      await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--host", "vm-test", "--raw"]);
      });
      expect(must(captured.argv, "captured argv").at(-1)).toBe(HOSTILE);
    });

    // sf6c: ssh relays re-run `rig send` remotely, where the text was a bare positional: a body starting
    // with `-` was parsed as a remote OPTION (`---` -> unknown option, `--raw` -> a flag, delivering
    // nothing). The remote argv now ends `-- <session> <text>`. Round-trip: parse the captured argv with
    // the real send command as the REMOTE would, and assert the text is delivered as text.
    it.each([
      ["---\nx", "leading dashes"],
      ["--raw", "text that is itself an option"],
      ["- a", "markdown bullet"],
    ])("--host over ssh delivers text %j (%s) as TEXT: argv puts `--` before the positionals and the remote parse sends it", async (text) => {
      const captured: { argv?: readonly string[] } = {};
      const deps: SendDeps = {
        ...runningDeps(port),
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "vm-test", transport: "ssh", target: "vm.local" }] } }),
        crossHostRun: (_host, argv) => { captured.argv = argv; return Promise.resolve({ ok: true, failedStep: "none", stdout: "", stderr: "", remoteExitCode: 0 }); },
      };
      const file = writeTmp("dash.md", text);
      await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--host", "vm-test", "--verify"]);
      });
      const argv = [...must(captured.argv, "captured argv")];
      expect(argv.slice(0, 3)).toEqual(["rig", "send", "--verify"]);
      expect(argv.slice(-3)).toEqual(["--", "dev-impl@my-rig", text]);
      expect(argv.indexOf("--")).toBe(argv.length - 3);
      // remote side: parse exactly what ssh would run
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", ...argv]);
      });
      expect(logs.join("\n")).not.toContain("unknown option");
      expect(exitCode).toBeUndefined();
      expect(String(lastSent()?.["text"])).toContain(`\n---\n${text}\n---\n`);
    });

    it("a whitespace-only file with --context is refused before the context is fetched (the early check is the only guard here)", async () => {
      const file = writeTmp("ws.md", " \n\t\n");
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "send", "dev-impl@my-rig", "--file", file, "--context", "packs/x"]);
      });
      expect(exitCode).toBe(1);
      expect(logs.join("\n")).toContain("is empty or whitespace-only; nothing was sent");
      expect(lastSent()).toBeNull();
    });

    it("--help teaches --file - with a quoted heredoc", () => {
      const cmd = sendCommand(runningDeps(port));
      let helpText = "";
      cmd.configureOutput({ writeOut: (t) => { helpText += t; }, writeErr: (t) => { helpText += t; } });
      cmd.exitOverride();
      try { cmd.parse(["node", "send", "--help"]); } catch { /* exitOverride throws on --help */ }
      expect(helpText).toContain("--file <path>");
      expect(helpText).toContain("--file - <<'EOF'");
    });
  });

  // -------------------------------------------------------------------------
  // qitem-c113bd41 — local-send honesty: the ACTUAL transport is
  // authoritative. Preflight (getDaemonStatus) may inform target fallback but
  // never refuses a send by itself: a busy/wedged daemon (probe timeout or
  // running/unhealthy) must still receive the POST/broadcast; a REAL down
  // fails honestly from the actual connection error, naming the target —
  // never the bare preflight restart line. Guard matrix: single + fan-out;
  // stopped + running/unhealthy; OPENRIG_URL/RIGGED_URL custom ports +
  // precedence; honest failure; cross-host untouched (pinned in the
  // cross-host suites).
  // -------------------------------------------------------------------------

  describe("qitem-c113bd41 — transport-authoritative local send (RED vs preflight refusal)", () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    /** lifecycleDeps whose PROBE always fails (instant, injected sleep) and
     *  which carries NO daemon state — the env-URL/stopped shape. */
    function probeFailNoStateDeps(clientFactory: StatusDeps["clientFactory"]): StatusDeps {
      return {
        lifecycleDeps: {
          ...mockLifecycleDeps(),
          exists: vi.fn(() => false),
          readFile: vi.fn(() => null),
          fetch: vi.fn(() => { return Promise.reject(new Error("probe timed out")); }),
          sleep: async () => { /* noop */ },
        },
        clientFactory,
      };
    }

    /** ff13bcdf finding 2 — stub every daemon host/port alias empty so the
     *  configured-target discriminators read the config FILE, not whatever
     *  the surrounding managed seat happens to export. Paired with the
     *  block's afterEach(vi.unstubAllEnvs) for restore. */
    function scrubDaemonHostPortAliases(): void {
      vi.stubEnv("OPENRIG_HOST", "");
      vi.stubEnv("OPENRIG_PORT", "");
      vi.stubEnv("RIGGED_HOST", "");
      vi.stubEnv("RIGGED_PORT", "");
    }

    /** ff13bcdf finding 1 — deps whose lifecycle probe is COUNTABLE. The
     *  probe throws so any accidental call is also visibly useless work.  */
    function probeCountingDeps(clientFactory: StatusDeps["clientFactory"]): {
      deps: StatusDeps; probeCalls: () => number; probeUrls: () => string[];
    } {
      const fetchSpy = vi.fn<(url: string) => Promise<{ ok: boolean }>>(() => { return Promise.reject(new Error("probe should not be needed")); });
      return {
        deps: {
          lifecycleDeps: {
            ...mockLifecycleDeps(),
            exists: vi.fn(() => false),
            readFile: vi.fn(() => null),
            fetch: fetchSpy,
            sleep: async () => { /* noop */ },
          },
          clientFactory,
        },
        probeCalls: () => fetchSpy.mock.calls.length,
        // 51-09 incr-3 (R8 supersession): the URLs let R8 discriminate the ONE allowed
        // fetch as the self-id /healthz GET by path, not merely by count.
        probeUrls: () => fetchSpy.mock.calls.map((c) => String(c[0])),
      };
    }

    function recordingRealClient(): { factory: StatusDeps["clientFactory"]; seen: () => string | null } {
      let seenUrl: string | null = null;
      return {
        factory: (baseUrl: string) => { seenUrl = baseUrl; return new DaemonClient(baseUrl); },
        seen: () => seenUrl,
      };
    }

    it("R1 RED: single-seat + OPENRIG_URL custom port + probe-stopped -> actual POST lands, exact env target passed to clientFactory", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "");
      lastSendBody = null;
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${String(port)}`);
      expect(String(lastSent()?.["text"])).toContain("To: dev-impl@my-rig");
    });

    it("R2 RED: fan-out --to + OPENRIG_URL + probe-stopped -> actual /broadcast lands with per-recipient results", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "");
      lastBroadcastBody = null;
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team"]);
      });
      expect(lastBody()).not.toBeNull();
      expect(logs.join("\n")).toContain("dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${String(port)}`);
    });

    it("R3 RED: legacy RIGGED_URL custom port honored when OPENRIG_URL unset (probe-stopped)", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", `http://127.0.0.1:${String(port)}`);
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${String(port)}`);
    });

    it("R4 RED: precedence — OPENRIG_URL wins over RIGGED_URL on the transport-authoritative path", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "http://127.0.0.1:59999");
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(rc.seen()).toBe(`http://127.0.0.1:${String(port)}`);
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
    });

    it("R5 RED: RUNNING-but-UNHEALTHY (event-loop-starved healthz body) must still send (single-seat + fan-out)", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "");
      const unhealthyProbeDeps = (clientFactory: StatusDeps["clientFactory"]): StatusDeps => ({
        lifecycleDeps: {
          ...mockLifecycleDeps(),
          fetch: vi.fn(() => Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ eventLoop: { healthy: false, lagMeanMs: 9000, lagP99Ms: 9000, utilization: 1, lastTickAgeMs: 9000 } }),
          })),
          sleep: async () => { /* noop */ },
        },
        clientFactory,
      });
      const rc = recordingRealClient();
      const { logs } = await captureLogs(async () => {
        await makeCmd(unhealthyProbeDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      const rc2 = recordingRealClient();
      lastBroadcastBody = null;
      await captureLogs(async () => {
        await makeCmd(unhealthyProbeDeps(rc2.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi"]);
      });
      expect(lastBody()).not.toBeNull();
    });

    const rcHolder = { seenUrl: null as string | null, factory: ((baseUrl: string) => { rcHolder.seenUrl = baseUrl; return new DaemonClient(baseUrl); }) as StatusDeps["clientFactory"], seen: () => rcHolder.seenUrl };

    it("R6 RED: NO env + live-pid state file (custom port) + healthz probe failing -> POST attempted against the state-derived target", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", "");
      const deps: StatusDeps = {
        lifecycleDeps: {
          ...mockLifecycleDeps(),
          exists: vi.fn((p: string) => p === STATE_FILE),
          readFile: vi.fn((p: string) => p === STATE_FILE
            ? JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-01T00:00:00Z" })
            : null),
          fetch: vi.fn(() => { return Promise.reject(new Error("healthz timed out")); }),
          sleep: async () => { /* noop */ },
          isProcessAlive: vi.fn(() => true),
        },
        clientFactory: rcHolder.factory,
      };
      const { logs } = await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rcHolder.seen()).toBe(`http://127.0.0.1:${String(port)}`);
    });

    // workspaces-o9o.181: this row used to pin a POST to the built-in 127.0.0.1:7433 from a NON-DEFAULT home with no state and no
    // config. That fallback is how a probe with a temporary OPENRIG_HOME reached the live daemon, so it is inverted: the client the
    // command builds is the no-daemon address (the real client refuses it before sending; client.test.ts pins that).
    it("R6b: NO env + NO daemon state + a non-default home with no config -> the target is the no-daemon address, never 127.0.0.1:7433", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", "");
      // ff13bcdf finding 2 — ConfigStore maps these aliases to
      // daemon.host/daemon.port with env winning over file (config-store.ts
      // :343,349). A managed seat carries ambient OPENRIG_PORT, so without
      // this scrub the test measures the AMBIENT ENVIRONMENT, not the
      // contract. Restored by the block's afterEach(vi.unstubAllEnvs).
      scrubDaemonHostPortAliases();
      // Config isolation without touching disk: a nonexistent home means no
      // daemon config, so the configured target resolves to the default.
      vi.stubEnv("OPENRIG_HOME", "/nonexistent/send-r6b-home");
      let seenUrl: string | null = null;
      const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig" } }));
      const stubFactory: StatusDeps["clientFactory"] = (baseUrl: string) => { seenUrl = baseUrl; return asDaemonClient({ post: postFn }); };
      const { logs } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(stubFactory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      void logs;
      expect(seenUrl).toBe(NO_HOME_DAEMON_URL);
      expect(seenUrl).not.toContain("127.0.0.1:7433");
    });

    it("R6c RED: NO env + NO state + probe-stopped + ConfigStore CUSTOM daemon host/port -> POST attempted against the CONFIGURED-FILE target exactly (no hardcoded default)", async () => {
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("RIGGED_URL", "");
      // ff13bcdf finding 2 — without this scrub an ambient OPENRIG_PORT
      // (e.g. 7433 in a managed seat) overrides the config FILE's 7599 via
      // ConfigStore env-over-file precedence, and this test silently asserts
      // 127.0.0.9:7433 — the exact leak R2 observed.
      scrubDaemonHostPortAliases();
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "send-r6c-home-"));
      try {
        fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { host: "127.0.0.9", port: 7599 } }));
        vi.stubEnv("OPENRIG_HOME", home);
        let seenUrl: string | null = null;
        const postFn = vi.fn<(...args: Parameters<DaemonClient["post"]>) => Promise<{ status: number; data: unknown }>>(() => Promise.resolve({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig" } }));
        const stubFactory: StatusDeps["clientFactory"] = (baseUrl: string) => { seenUrl = baseUrl; return asDaemonClient({ post: postFn }); };
        const { logs } = await captureLogs(async () => {
          await makeCmd(probeFailNoStateDeps(stubFactory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
        });
        expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
        // The configured file target, byte-exact — a literal-default fallback
        // (http://127.0.0.1:7433) is a contract violation here.
        expect(seenUrl).toBe("http://127.0.0.9:7599");
        expect(postFn).toHaveBeenCalledTimes(1);
      } finally {
        // Exception-safe: a failing assertion must not leave temp state.
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it("R7 RED: REAL down fails honestly — actual connection error names the target; the bare preflight restart line never appears", async () => {
      const down = await closedLoopbackUrl(); // workspaces-o9o.169: a REAL refused port, not one the fetch guard intercepts
      vi.stubEnv("OPENRIG_URL", down);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      const out = logs.join("\n");
      expect(exitCode).toBe(1);
      // The ACTUAL transport failure must be surfaced — the DaemonClient's
      // own connection-error prefix, naming the configured target — not a
      // preflight-derived guess. (Also covers 1b45cf21's explicit/custom
      // target-preservation pin: the resolved target survives verbatim into
      // the fact line rather than being flattened into a generic message.)
      expect(out).toContain(`Cannot connect to the OpenRig daemon at ${down}:`);
      expect(out).not.toContain("Daemon not running. Start it with: rig daemon start");
      // 1b45cf21 — a real transport failure must also carry the repo's
      // fact/consequence/action remediation. The fact line above is the
      // actual cause; these are the consequence and the action.
      expect(out).toContain("The message was not sent.");
      expect(out).toContain("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.");
      expect(out).toContain("If the target is wrong, check OPENRIG_URL / RIGGED_URL or daemon.host + daemon.port.");
      expect(out).toContain("If the daemon is confirmed stopped, run 'rig daemon start'.");
      // ABSENCE PIN: remediation must never assert daemon STATE derived from
      // the failed send or an advisory probe. A connection failure proves the
      // target was unreachable — not why.
      expect(out).not.toContain("Daemon not running");
      expect(out).not.toContain("unhealthy");
    });

    // HISTORY (ff13bcdf finding 3): this test entered the suite as a GREEN
    // characterization — the fan-out catch already behaved correctly, R7 just
    // never asserted it, so it pinned existing behavior with no manufactured
    // failure.
    // NOW (1b45cf21): it is a deliberate RED. This lane requires fan-out to
    // carry the same fact/consequence/action remediation as single-seat, which
    // does not exist yet, so the remediation assertions below fail by design
    // until the helper lands. Retitled accordingly — a test labelled
    // "characterization" while it is an intentional RED is exactly the kind of
    // stale label this slice keeps finding elsewhere.
    it("R7b RED: fan-out REAL down fails honestly too — target-specific connection error, exit 1, no restart line, and the same remediation as single-seat", async () => {
      const down = await closedLoopbackUrl(); // workspaces-o9o.169: a REAL refused port, not one the fetch guard intercepts
      vi.stubEnv("OPENRIG_URL", down);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { logs, exitCode } = await captureLogs(async () => {
        // NOTE: with --to the FIRST positional IS the message (a bare seat
        // name alongside --to is rejected) — getting this wrong yields a
        // false RED rather than exercising the fan-out catch.
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "hello"]);
      });
      const out = logs.join("\n");
      expect(exitCode).toBe(1);
      expect(out).toContain(`Cannot connect to the OpenRig daemon at ${down}:`);
      expect(out).not.toContain("Daemon not running. Start it with: rig daemon start");
      // 1b45cf21 — SYMMETRY PIN. Fan-out must carry byte-identical
      // remediation to single-seat; divergence between the two paths is the
      // regression this asserts against.
      expect(out).toContain("The message was not sent.");
      expect(out).toContain("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.");
      expect(out).toContain("If the target is wrong, check OPENRIG_URL / RIGGED_URL or daemon.host + daemon.port.");
      expect(out).toContain("If the daemon is confirmed stopped, run 'rig daemon start'.");
      expect(out).not.toContain("Daemon not running");
      expect(out).not.toContain("unhealthy");
    });

    // send-json-error-envelope-gap follow-up: on the --json path a real
    // transport failure must hand the agent a PARSEABLE record, not empty
    // stdout + human prose on stderr. Mirrors printDaemonNotRunning's
    // {error:{fact,consequence,action}} envelope. Channel-separated so the
    // discriminator is unambiguous: stdout carries exactly one JSON record and
    // stderr is empty (and the human path is the mirror image).
    it("R7c RED: single-seat --json transport failure emits exactly one parseable stdout JSON envelope, empty stderr, exit 1", async () => {
      const down = await closedLoopbackUrl(); // workspaces-o9o.169: a REAL refused port, not one the fetch guard intercepts
      vi.stubEnv("OPENRIG_URL", down);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello", "--json"]);
      });
      expect(exitCode).toBe(1);
      // exactly one stdout record, parseable, exact structured envelope shape
      // (no top-level ok, no discrete target field — just error:{f,c,a}).
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(must(stdout[0], "the stdout record"))).toEqual({
        error: {
          fact: expect.stringContaining(`Cannot connect to the OpenRig daemon at ${down}:`) as string,
          consequence: "The message was not sent.",
          action: expect.stringContaining("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.") as string,
        },
      });
      // the --json path must NOT leak human prose onto stderr
      expect(stderr).toEqual([]);
    });

    it("R7d RED: fan-out --json transport failure emits exactly one parseable stdout JSON envelope, empty stderr, exit 1", async () => {
      const down = await closedLoopbackUrl(); // workspaces-o9o.169: a REAL refused port, not one the fetch guard intercepts
      vi.stubEnv("OPENRIG_URL", down);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        // with --to the FIRST positional IS the message (bare seat + --to is rejected)
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "hello", "--json"]);
      });
      expect(exitCode).toBe(1);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(must(stdout[0], "the stdout record"))).toEqual({
        error: {
          fact: expect.stringContaining(`Cannot connect to the OpenRig daemon at ${down}:`) as string,
          consequence: "The message was not sent.",
          action: expect.stringContaining("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.") as string,
        },
      });
      expect(stderr).toEqual([]);
    });

    it("R7e: single-seat HUMAN transport failure keeps stdout empty (mirror of R7c) — the 3 remediation lines are stderr-only, exit 1", async () => {
      const down = await closedLoopbackUrl(); // workspaces-o9o.169: a REAL refused port, not one the fetch guard intercepts
      vi.stubEnv("OPENRIG_URL", down);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(exitCode).toBe(1);
      expect(stdout).toEqual([]); // human path must never write to stdout
      const err = stderr.join("\n");
      expect(err).toContain(`Cannot connect to the OpenRig daemon at ${down}:`);
      expect(err).toContain("The message was not sent.");
      expect(err).toContain("Inspect the configured target with 'rig status'; a failed health probe does not prove the daemon is stopped.");
    });

    it("R7f: fan-out HUMAN transport failure keeps stdout empty (mirror of R7d) — stderr-only remediation, exit 1", async () => {
      const down = await closedLoopbackUrl(); // workspaces-o9o.169: a REAL refused port, not one the fetch guard intercepts
      vi.stubEnv("OPENRIG_URL", down);
      vi.stubEnv("RIGGED_URL", "");
      const rc = recordingRealClient();
      const { stdout, stderr, exitCode } = await captureChannels(async () => {
        await makeCmd(probeFailNoStateDeps(rc.factory)).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig", "hello"]);
      });
      expect(exitCode).toBe(1);
      expect(stdout).toEqual([]);
      const err = stderr.join("\n");
      expect(err).toContain(`Cannot connect to the OpenRig daemon at ${down}:`);
      expect(err).toContain("The message was not sent.");
    });

    // ff13bcdf finding 1 — the load-bearing latency discriminator. An
    // explicit URL alias ALREADY determines the target, so the advisory
    // probe is pure cost on the incident path (818ms failing / ~2.05s
    // timeout-shaped). A latency claim without a call-count assertion is
    // unfalsifiable, so these assert the probe count directly.
    // RED on this parent: getDaemonStatus takes the openrigUrl branch and
    // burns STATUS_PROBE_MAX_ATTEMPTS (5) fetches before the resolver reads
    // the same alias. The POST assertions pass today; ONLY the count fails.
    it("R8: explicit OPENRIG_URL (single-seat) -> exact target POSTed + EXACTLY ONE self-id /healthz GET, no status-probe burn", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "");
      lastSendBody = null;
      const rc = recordingRealClient();
      const { deps, probeCalls, probeUrls } = probeCountingDeps(rc.factory);
      const { logs } = await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "dev-impl@my-rig", "hello"]);
      });
      expect(logs.join("\n")).toContain("Sent to dev-impl@my-rig");
      expect(rc.seen()).toBe(`http://127.0.0.1:${String(port)}`);
      expect(lastSent()).not.toBeNull();
      // SUPERSEDED 2026-08-06 (merge-desk sanction + the arch/planner 1-GET trade-off ruling,
      // 51-09 incr-3): ff13bcdf's zero-probe guarantee targeted the EXPENSIVE 5-attempt
      // STATUS-PROBE BURN, not a single bounded self-id read. A single-seat send now renders
      // the From: origin triple CLI-side, which needs the daemon self-id via ONE best-effort
      // loopback /healthz GET (rider-b one-source; C1 fail-open; CEILING = 1, NO retry —
      // fetchSelfHostId is a single fetchDaemonProbe that fails open to undefined). This pin
      // discriminates MECHANICALLY, so it STILL catches the burn it was born for AND catches a
      // SECOND self-id GET or a retry sneaking in:
      expect(probeCalls()).toBe(1); // ceiling: exactly ONE attempt — never the 5-attempt burn, never a retry
      expect(String(probeUrls()[0] ?? "")).toContain("/healthz"); // the one allowed call IS the self-id GET (path, not just count)
    });

    it("R8b RED: explicit OPENRIG_URL (fan-out) -> exact target broadcast and ZERO lifecycle probe calls", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "");
      lastBroadcastBody = null;
      const rc = recordingRealClient();
      const { deps, probeCalls } = probeCountingDeps(rc.factory);
      await captureLogs(async () => {
        await makeCmd(deps).parseAsync(["node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team"]);
      });
      expect(lastBody()).not.toBeNull();
      expect(rc.seen()).toBe(`http://127.0.0.1:${String(port)}`);
      expect(probeCalls()).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // ba41fea2 — fan-out provenance. `--from` is a GLOBAL option and reaches the
  // action's opts, but runFanOutSend's local params type omits it, so the
  // fan-out path resolves AMBIENT identity and writes that into both
  // actorSession (audit attribution) and envelopeSender (what each recipient
  // sees). An explicit operator instruction is silently dropped — the sibling
  // paths (single-seat, cross-host ssh, cross-host http) all honor it.
  //
  // NOTE ON CLEANUP: these tests deliberately sit OUTSIDE the
  // qitem-c113bd41 describe block above, so its afterEach(vi.unstubAllEnvs)
  // does NOT cover them. Each test restores its own env in a local
  // try/finally — an un-restored vi.stubEnv would leak into every later test
  // in this file (the same ambient-env class ff13bcdf finding 2 fixed).
  // -------------------------------------------------------------------------
  describe("P21 I4 — fan-out IGNORES --from; identity derives from the transport (reverses ba41fea2)", () => {
    it("--from is IGNORED in fan-out — BOTH envelopeSender and actorSession name the ambient transport identity, never the forged --from origin", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "");
      // Ambient identity is STUBBED, never inherited from the surrounding
      // managed seat — otherwise the discriminator would silently compare
      // against whatever the runner happens to export.
      vi.stubEnv("OPENRIG_SESSION_NAME", "ambient-relay@my-rig");
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      try {
        lastBroadcastBody = null;
        await captureLogs(async () => {
          await makeCmd().parseAsync([
            "node", "rig", "send", "--from", "origin@my-rig",
            "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team",
          ]);
        });
        expect(lastBody()).not.toBeNull();
        // P21 I4: --from ("origin@my-rig") is the forgeable surface — it is IGNORED. Both attribution
        // fields resolve to the ambient transport identity; the daemon then re-derives them from the
        // X-OpenRig-Session header regardless, so a forged --from can never name the From:.
        expect(lastBody()?.["actorSession"]).toBe("ambient-relay@my-rig");
        expect(lastBody()?.["envelopeSender"]).toBe("ambient-relay@my-rig");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("F2 GREEN-characterization: with NO --from, fan-out still falls back to ambient identity (the flag is additive, not a behavior change)", async () => {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
      vi.stubEnv("RIGGED_URL", "");
      vi.stubEnv("OPENRIG_SESSION_NAME", "ambient-relay@my-rig");
      vi.stubEnv("RIGGED_SESSION_NAME", "");
      try {
        lastBroadcastBody = null;
        await captureLogs(async () => {
          await makeCmd().parseAsync([
            "node", "rig", "send", "--to", "dev-impl@my-rig,dev-qa@my-rig", "hi team",
          ]);
        });
        expect(lastBody()).not.toBeNull();
        expect(lastBody()?.["actorSession"]).toBe("ambient-relay@my-rig");
        expect(lastBody()?.["envelopeSender"]).toBe("ambient-relay@my-rig");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

});
