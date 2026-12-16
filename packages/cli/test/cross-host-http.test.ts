import { fakeTransportProtection } from "./helpers/wire-daemon-client.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";
// OPR.0.4.6.MH4 C4 — the http transport branch + §4 target-sugar/precedence
// matrix for the four cross-host coordination verbs. Everything runs through
// the shipped depsOverride injection (mock clientFactory + hostRegistryLoader
// + crossHostRun) — no daemon, no tmux, no network, no real ~/.openrig.
//
// The LOCAL zero-regression half lives in the existing suites (send.test.ts,
// capture.test.ts, transcript.test.ts, broadcast.test.ts run the local paths
// against a real local server) and in cross-host-commands.test.ts (the ssh
// argv byte-identity) — both untouched by this slice and both must stay
// green; this file covers the NET-NEW http branch, the sugar, and the
// precedence contract.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { captureCommand, type CaptureDeps } from "../src/commands/capture.js";
import { transcriptCommand, type TranscriptDeps } from "../src/commands/transcript.js";
import { broadcastCommand, type BroadcastDeps } from "../src/commands/broadcast.js";
import { resolveCrossHostTarget } from "../src/cross-host-target.js";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError, SENDER_IDENTITY_HEADER } from "../src/client.js";
import type { CrossHostResult } from "../src/cross-host-executor.js";
import type { HostRegistryLoadResult } from "../src/host-registry.js";
import { setOffCommands, rigWords, closesCleanly } from "../../daemon/test/helpers/shell-argv.js";

interface CapturedOutput {
  stdoutLines: string[];
  stderrLines: string[];
}

let captured: CapturedOutput;
let originalLog: typeof console.log;
let originalError: typeof console.error;

beforeEach(() => {
  captured = { stdoutLines: [], stderrLines: [] };
  originalLog = console.log;
  originalError = console.error;
  console.log = (...args: unknown[]) => { captured.stdoutLines.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { captured.stderrLines.push(args.map(String).join(" ")); };
  process.exitCode = undefined;
  delete process.env["OPENRIG_HOST_SELECTED"];
  // P18: establish a RESOLVED seat so the cross-host dispatch paths render the real sender (an env-less
  // send would deliver-and-label with the `<unknown sender>` marker rather than refuse).
  vi.stubEnv("OPENRIG_SESSION_NAME", "relay@my-rig");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
});

afterEach(() => {
  console.log = originalLog;
  console.error = originalError;
  // Assertions read the LIVE process.exitCode inside test bodies (the run-1
  // preflight lesson: a copy taken here is invisible to in-body assertions
  // and made the exit-code checks vacuous). This hook only resets state.
  process.exitCode = undefined;
  delete process.env["OPENRIG_HOST_SELECTED"];
  vi.unstubAllEnvs();
});

// A registry with BOTH transports + a second http host for precedence cases.
const REGISTRY: HostRegistryLoadResult = {
  ok: true,
  registry: {
    hosts: [
      { id: "vps-b", transport: "http", url: "http://vps-b:7433" },
      { id: "vps-c", transport: "http", url: "http://vps-c:7433" },
      { id: "anon-b", transport: "http", url: "http://anon-b:7433" },
      { id: "vm-ssh", transport: "ssh", target: "vm-ssh.local" },
    ],
  },
};
// workspaces-06u5: no bearer is sent. A token stays in the environment so the rows also pin that it is never read.
process.env["MH4_TEST_BEARER"] = "test-token";

interface RecordedCall {
  url: string;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  options?: { timeoutMs?: number; headers?: Record<string, string> } | undefined;
}

interface MockClientHarness {
  calls: RecordedCall[];
  clientFactory: (url: string) => DaemonClient;
}

// A capture answer with a pane and no prompt line: the effect check reads it as not staged, so the transport verdict is what shows.
const IDLE_PANE = { status: 200, data: { content: "agent idle" } };
function mockClient(respond: (call: RecordedCall) => { status: number; data: unknown } | Error): MockClientHarness {
  const calls: RecordedCall[] = [];
  const clientFactory = (url: string) => asDaemonClient({
    post: (path: string, body?: unknown, options?: RecordedCall["options"]) => {
      // These pin today's path, which a plain send takes when this host's daemon has no such route. S4h's own path is in send.test.ts.
      if (path === "/api/messages/send-far") return Promise.reject(new DaemonResponseError(404, "404 Not Found"));
      const call: RecordedCall = { url, method: "POST", path, body, options };
      calls.push(call);
      const res = respond(call);
      if (res instanceof Error) return Promise.reject(res);
      return Promise.resolve(res);
    },
    get: (path: string, options?: RecordedCall["options"]) => {
      const call: RecordedCall = { url, method: "GET", path, options };
      calls.push(call);
      const res = respond(call);
      if (res instanceof Error) return Promise.reject(res);
      return Promise.resolve(res);
    },
  });
  return { calls, clientFactory };
}

const sshRunnerNeverCalled = vi.fn((): Promise<CrossHostResult> => Promise.reject(new Error("ssh runner must not be invoked for an http host")));

function httpDeps(harness: MockClientHarness, overrides: Partial<SendDeps & CaptureDeps & TranscriptDeps & BroadcastDeps> = {}): SendDeps & CaptureDeps & TranscriptDeps & BroadcastDeps {
  return {
    lifecycleDeps: asLifecycleDeps({ exists: () => false }),
    clientFactory: harness.clientFactory,
    hostRegistryLoader: () => REGISTRY,
    crossHostRun: sshRunnerNeverCalled,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// §4 sugar/precedence — the pure helper contract
// ---------------------------------------------------------------------------

describe("resolveCrossHostTarget (§4 sugar + precedence)", () => {
  const loader = () => REGISTRY;

  it("plain 2-part target: untouched, no sugar, no hint, registry never loaded", () => {
    const spy = vi.fn(loader);
    const r = resolveCrossHostTarget("dev-impl@my-rig", undefined, spy);
    expect(r).toEqual({ ok: true, target: "dev-impl@my-rig", sugarHost: undefined, hint: undefined });
    expect(spy).not.toHaveBeenCalled();
  });

  it("3-part with REGISTERED suffix: host-qualified — target stripped, host extracted", () => {
    const r = resolveCrossHostTarget("dev-impl@my-rig@vps-b", undefined, loader);
    expect(r).toEqual({ ok: true, target: "dev-impl@my-rig", sugarHost: "vps-b", hint: undefined });
  });

  it("3-part with UNREGISTERED suffix: passes through UNCHANGED with the loud hint", () => {
    const r = resolveCrossHostTarget("dev-impl@my-rig@nope", undefined, loader);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.target).toBe("dev-impl@my-rig@nope");
      expect(r.sugarHost).toBeUndefined();
      expect(r.hint).toContain("no registered host 'nope'");
      expect(r.hint).toContain("rig host ls");
    }
  });

  it("registry load failure: passthrough + hint (a plain-target failure mode is never added)", () => {
    const r = resolveCrossHostTarget("a@b@vps-b", undefined, () => ({ ok: false, error: "no file" }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.target).toBe("a@b@vps-b");
      expect(r.sugarHost).toBeUndefined();
      expect(r.hint).toContain("vps-b");
    }
  });

  it("--host X + sugar @Y, X≠Y: structured conflict", () => {
    const r = resolveCrossHostTarget("dev-impl@my-rig@vps-b", "vps-c", loader);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("ambiguous host");
      expect(r.error).toContain("vps-c");
      expect(r.error).toContain("@vps-b");
    }
  });

  it("--host X + sugar @X (same host twice): fine", () => {
    const r = resolveCrossHostTarget("dev-impl@my-rig@vps-b", "vps-b", loader);
    expect(r).toEqual({ ok: true, target: "dev-impl@my-rig", sugarHost: "vps-b", hint: undefined });
  });

  it("adopted/raw 4-part-ish names keep working: only the LAST @ segment is a host candidate", () => {
    const r = resolveCrossHostTarget("weird@name@extra@vps-b", undefined, loader);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.target).toBe("weird@name@extra");
      expect(r.sugarHost).toBe("vps-b");
    }
  });
});

// ---------------------------------------------------------------------------
// send — the http branch
// ---------------------------------------------------------------------------

describe("send --host (http branch)", () => {
  it("http host: POSTs the LOCAL body shape (wrapped envelope) to /api/transport/send; ssh runner never invoked; BR-1: session stays 2-part", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });

    expect(sshRunnerNeverCalled).not.toHaveBeenCalled();
    expect(h.calls.length).toBe(1);
    const call = must(h.calls[0], "first recorded call");
    expect(call.url).toBe("http://vps-b:7433");
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/api/transport/send");
    const body = call.body as Record<string, unknown>;
    expect(body["session"]).toBe("dev-impl@my-rig"); // BR-1: never member@rig@host
    expect(String(body["text"])).toContain("To: dev-impl@my-rig");
    expect(String(body["text"])).toContain("hello");
    expect(call.options?.headers?.["Authorization"]).toBeUndefined();
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("Sent to dev-impl@my-rig");
    expect(process.exitCode).toBeUndefined();
  });

  it("OF-196: an env-less http cross-host send carries workspace.operator_seat_name as its From:, with a null actor", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "operator-jim@kernel");
    const h = mockClient(() => ({ status: 200, data: { ok: true } }));
    await sendCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const body = must(h.calls[0], "first recorded call").body as Record<string, unknown>;
    expect(String(body["text"])).toContain("From: operator-jim@kernel");
    expect(String(body["text"])).not.toContain("<unknown sender>");
    expect(body["actorSession"]).toBeNull();
  });

  it("OF-196: a seat's own identity beats the operator seat name on the http cross-host path, and the operator name is not in the text", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "operator-jim@kernel");  // OPENRIG_SESSION_NAME is relay@my-rig (beforeEach)
    const h = mockClient(() => ({ status: 200, data: { ok: true } }));
    await sendCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const body = must(h.calls[0], "first recorded call").body as Record<string, unknown>;
    expect(String(body["text"])).toContain("From: relay@my-rig");
    expect(String(body["text"])).not.toContain("operator-jim@kernel");
    expect(body["actorSession"]).toBe("relay@my-rig");
  });

  // workspaces-o9o.16: the direct path states the origin the far daemon's accept takes, so the far end can name this host and say whether a
  // reply works. The origin is this host's own id, read from its own durable store, never the target's.
  describe("states its origin (workspaces-o9o.16)", () => {
    let home = "";
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "o9o16-origin-"));
      vi.stubEnv("OPENRIG_DB", join(home, "origin.sqlite"));
      const db = new Database(process.env["OPENRIG_DB"]);
      db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT, minted_at TEXT, reconciled_at TEXT); INSERT INTO self_host_identity VALUES (1, 'origin-host', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')");
      db.close();
    });
    afterEach(() => { rmSync(home, { recursive: true, force: true }); });
    const withSelf = (h: MockClientHarness) => httpDeps(h);

    it("a shell: origin is this host with sender unknown, and the From line keeps its label", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", "");
      vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "openrig-23");
      const h = mockClient(() => ({ status: 200, data: { ok: true } }));
      await sendCommand(withSelf(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
      const body = must(h.calls.find((c) => c.path === "/api/transport/send"), "send call").body as Record<string, unknown>;
      expect(body["origin"]).toEqual({ host: "origin-host", sender: "unknown" });
      expect(String(body["text"])).toContain("From: openrig-23");
    });

    it("a seat: origin names the seat on this host, the triple its From line carries", async () => {
      const h = mockClient(() => ({ status: 200, data: { ok: true } }));  // OPENRIG_SESSION_NAME is relay@my-rig (beforeEach)
      await sendCommand(withSelf(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
      const body = must(h.calls.find((c) => c.path === "/api/transport/send"), "send call").body as Record<string, unknown>;
      expect(body["origin"]).toEqual({ host: "origin-host", sender: "relay@my-rig@origin-host" });
      expect(String(body["text"])).toContain("From: relay@my-rig@origin-host");
    });

    it("raw text, or no id for this host, states no origin: the far end then shows the text as written", async () => {
      const raw = mockClient(() => ({ status: 200, data: {} }));
      await sendCommand(withSelf(raw)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "/compact", "--raw"], { from: "user" });
      expect(must(raw.calls.find((c) => c.path === "/api/transport/send"), "raw send call").body).not.toHaveProperty("origin");
      vi.stubEnv("OPENRIG_DB", join(home, "absent.sqlite"));
      const noSelf = mockClient(() => ({ status: 200, data: { ok: true } }));
      await sendCommand(httpDeps(noSelf)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
      expect(must(noSelf.calls.find((c) => c.path === "/api/transport/send"), "no-self send call").body).not.toHaveProperty("origin");
    });
  });

  // S3 wave-1 fix round 1 (r2 F2), workspaces-pna8: with --verify the pane-effect check runs on the remote seat through
  // the same route. A remote whose capture answer carries no pane cannot confirm the effect, so (pna8 review F1) the send
  // is no success: no Sent to, no transport verdict as if it were one, exit 1. (send-http-host-effect.test.ts has the
  // staged, cleared, refused and unconfirmed rows.)
  it("http host + --verify: the effect check runs on the remote; an answer with no pane leaves the effect unconfirmed, exit 1", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true, verified: true, outcome: "delivered" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--verify"], { from: "user" });

    const out = captured.stdoutLines.join("\n");
    expect(out).not.toMatch(/^Sent to|^Verified: yes/m);
    expect(out).toContain("Delivered to dev-impl@my-rig by transport, effect unconfirmed — the check could not establish whether the text was submitted (capture on vps-b: no pane in the answer)");
    expect(process.exitCode).toBe(1);
    expect(h.calls.map((c) => [c.url, c.path])).toEqual([["http://vps-b:7433", "/api/transport/send"], ["http://vps-b:7433", "/api/transport/capture"]]);
  });

  it("--raw skips the envelope: exact text passthrough", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "/compact", "--raw"], { from: "user" });
    const body = must(h.calls[0], "first recorded call").body as Record<string, unknown>;
    expect(body["text"]).toBe("/compact");
  });

  it("anonymous (URL-only) http host: POSTs with NO Authorization header; still succeeds", async () => {
    const h = mockClient(() => ({ status: 200, data: { ok: true } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "anon-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(h.calls.length).toBe(1);
    const headers = must(h.calls[0], "first recorded call").options?.headers ?? {};
    expect("Authorization" in headers).toBe(false);
    expect(captured.stdoutLines).toContain("Sent to dev-impl@my-rig");
    expect(process.exitCode).toBeUndefined();
  });

  it("sugar target dev-impl@my-rig@vps-b routes http with the STRIPPED session", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b", "hello"], { from: "user" });
    expect(h.calls.length).toBe(1);
    const call = must(h.calls[0], "first recorded call");
    expect((call.body as Record<string, unknown>)["session"]).toBe("dev-impl@my-rig");
    expect(call.url).toBe("http://vps-b:7433");
  });

  it("--host conflict with a DIFFERENT sugar host: structured error, zero remote calls", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-c", "dev-impl@my-rig@vps-b", "hello"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("ambiguous host");
    expect(process.exitCode).toBe(1);
  });

  it("persisted selection drives the http branch when no --host and no sugar", async () => {
    process.env["OPENRIG_HOST_SELECTED"] = "vps-b";
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig", "hello"], { from: "user" });
    expect(h.calls.length).toBe(1);
    expect(must(h.calls[0], "first recorded call").url).toBe("http://vps-b:7433");
  });

  it("explicit --host beats the persisted selection", async () => {
    process.env["OPENRIG_HOST_SELECTED"] = "vps-b";
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-c", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(must(h.calls[0], "first recorded call").url).toBe("http://vps-c:7433");
  });

  it("sugar beats the persisted selection", async () => {
    process.env["OPENRIG_HOST_SELECTED"] = "vps-c";
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b", "hello"], { from: "user" });
    expect(must(h.calls[0], "first recorded call").url).toBe("http://vps-b:7433");
  });

  it("--verify prints the REMOTE verdict verbatim (remote-authoritative, never locally synthesized)", async () => {
    const h = mockClient((c) => (c.path === "/api/transport/capture" ? IDLE_PANE : { status: 200, data: { verified: true, outcome: "delivered" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--verify"], { from: "user" });
    expect(captured.stdoutLines).toContain("Verified: yes");
    expect(captured.stdoutLines).toContain("Delivery: delivered (message landed; render confirmed)");
    expect((must(h.calls[0], "first recorded call").body as Record<string, unknown>)["verify"]).toBe(true);
  });

  it("--verify with no remote verdict field prints Verified: no (no local invention)", async () => {
    const h = mockClient((c) => (c.path === "/api/transport/capture" ? IDLE_PANE : { status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--verify"], { from: "user" });
    expect(captured.stdoutLines).toContain("Verified: no");
  });

  it("remote advisory (unknown actorSession) surfaces as the non-blocking Advisory line", async () => {
    const h = mockClient(() => ({ status: 200, data: { warning: "actor session unknown on this host" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(captured.stdoutLines.some((l) => l.startsWith("Advisory:"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("G8 auth seam: a 401 surfaces as the structured permission-gate step with the remote's own error text", async () => {
    const h = mockClient(() => ({ status: 401, data: { error: "terminal bearer mismatch" } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("permission-gate");
    expect(err).toContain("terminal bearer mismatch");
    expect(err).toContain("host=vps-b");
    expect(process.exitCode).toBe(1);
  });

  it("network failure surfaces as remote-daemon-unreachable, host named, never a hang", async () => {
    const h = mockClient(() => new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (ECONNREFUSED)", "ECONNREFUSED"));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("remote-daemon-unreachable");
    expect(err).toContain("host=vps-b");
    expect(err).not.toContain("UNCONFIRMED");
    expect(process.exitCode).toBe(1);
  });

  it("--wait-for-idle sizes the http deadline: waitForIdleMs + the shared send budget (30 s bound + 15 s margin)", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--wait-for-idle", "30"], { from: "user" });
    const call = must(h.calls[0], "first recorded call");
    expect(call.options?.timeoutMs).toBe(30_000 + 45_000);
    expect((call.body as Record<string, unknown>)["waitForIdleMs"]).toBe(30_000);
  });

  it("a cross-host send waits 45 s (past the daemon's own 30 s bound), not the 5 s read default or the old 30 s (hc-w45)", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    expect(must(h.calls[0], "first recorded call").options?.timeoutMs).toBe(45_000);
  });

  it("a remote that delivers after more than 5 s reports the send, not a failure", { timeout: 20_000 }, async () => {
    // Reproduces the desktop finding: the remote answered /api/transport/send after the old 5 s client deadline.
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    let sends = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url !== "/api/transport/send") { res.writeHead(404).end("{}"); return; }
        sends++;
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, sessionName: "dev-impl@my-rig" }));
        }, 6_000);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
      // This client is real, so this host's daemon is named too: this server, which has no send-far route. Unnamed, a real daemon on the default port would be asked.
      vi.stubEnv("OPENRIG_URL", url);
      const deps = httpDeps(mockClient(() => ({ status: 200, data: {} })), {
        clientFactory: (u: string) => new DaemonClient(u),
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "slow-b", transport: "http", url }] } }),
      });
      await sendCommand(deps).parseAsync(["--host", "slow-b", "dev-impl@my-rig", "hello"], { from: "user" });
      expect(sends).toBe(1);
      expect(captured.stdoutLines).toContain("Sent to dev-impl@my-rig");
      expect(captured.stderrLines.join("\n")).not.toContain("unreachable");
      expect(process.exitCode).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it.each([
    ["timed out", new DaemonTimeoutError("The OpenRig daemon at http://vps-b:7433 did not respond in time: Request to http://vps-b:7433/api/transport/send timed out after 30000ms")],
    ["had its connection dropped", new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (UND_ERR_SOCKET)", "UND_ERR_SOCKET")],
    ["had its connection reset", new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (ECONNRESET)", "ECONNRESET")],
    ["failed with no cause code", new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed")],
    ["got an unreadable response", new DaemonResponseError(200, "")],
  ])("a send that %s reads as unconfirmed with check-first guidance, never as unreachable", async (_label, failure) => {
    const h = mockClient(() => failure);
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello"], { from: "user" });
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("cross-host (host=vps-b, http://vps-b:7433): http remote-outcome-unknown:");
    expect(err).toContain("Delivery UNCONFIRMED — the remote daemon may have received and delivered the message.");
    expect(err).toContain("Check the target before any resend: 'rig capture dev-impl@my-rig --host vps-b'. A resend without checking risks a duplicate.");
    // OF-288: the check command is set off, so the full stop after it is not pasted with it.
    const checkLine = must(captured.stderrLines.find((l) => l.includes("Check the target before any resend")), "check-first stderr line");
    const commands = setOffCommands(checkLine);
    expect(commands.map(rigWords)).toEqual([["capture", "dev-impl@my-rig", "--host", "vps-b"]]);
    expect(closesCleanly(checkLine, must(commands[0], "first set-off command"))).toBe(true);
    expect(err).not.toContain("remote-daemon-unreachable");
    expect(captured.stdoutLines).not.toContain("Sent to dev-impl@my-rig");
    expect(process.exitCode).toBe(1);
  });

  it("json: an unconfirmed send carries the outcome-unknown step and the check-first action", async () => {
    const h = mockClient(() => new DaemonTimeoutError("The OpenRig daemon at http://vps-b:7433 did not respond in time"));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(must(captured.stdoutLines[0], "stdoutLines[0]")) as { result: Record<string, unknown>; error: { fact: string; consequence: string; action: string } };
    expect(parsed.result).toMatchObject({ ok: false, failedStep: "remote-outcome-unknown", outcomeUnknown: true });
    expect(parsed.error.fact).toContain("did not respond in time");
    expect(parsed.error.consequence).toContain("Delivery UNCONFIRMED");
    expect(parsed.error.action).toContain("rig capture dev-impl@my-rig --host vps-b");
    expect(process.exitCode).toBe(1);
  });

  it.each(["EHOSTDOWN", "ENETDOWN", "EHOSTUNREACH", "EPERM"])("a code the kernel can also report on a live socket (%s) reads as unconfirmed, not unreachable", async (code) => {
    const h = mockClient(() => new DaemonConnectionError(`Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (${code})`, code));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(must(captured.stdoutLines[0], "stdoutLines[0]")) as { result: Record<string, unknown>; error: { action: string } };
    expect(parsed.result).toMatchObject({ ok: false, failedStep: "remote-outcome-unknown", outcomeUnknown: true });
    expect(parsed.error.action).toContain("Check the target before any resend");
    expect(process.exitCode).toBe(1);
  });

  it.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"])("a connection that never reached the remote (%s) still reads as unreachable", async (code) => {
    const h = mockClient(() => new DaemonConnectionError(`Cannot connect to the OpenRig daemon at http://vps-b:7433: fetch failed (${code})`, code));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(must(captured.stdoutLines[0], "stdoutLines[0]")) as { result: { failedStep: string; outcomeUnknown?: boolean }; error?: unknown };
    expect(parsed.result.failedStep).toBe("remote-daemon-unreachable");
    expect(parsed.result.outcomeUnknown).toBeUndefined();
    expect(parsed.error).toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it("fan-out×host guard kept verbatim: --host + --rig rejected before any call", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "my-rig", "hello"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("single-seat sends only");
    expect(process.exitCode).toBe(1);
  });

  it("unknown --host: structured unknown-host with the sugar hint appended when the target was 3-part-shaped", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "ghost", "dev-impl@my-rig@nope", "hello"], { from: "user" });
    expect(h.calls.length).toBe(0);
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("host=ghost");
    expect(err).toContain("no registered host 'nope'");
    expect(process.exitCode).toBe(1);
  });

  it("json envelope: cross_host {host, target, transport:http} + the raw result", async () => {
    const h = mockClient(() => ({ status: 200, data: { verified: true } }));
    const cmd = sendCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "hello", "--json"], { from: "user" });
    const parsed = JSON.parse(must(captured.stdoutLines[0], "stdoutLines[0]")) as { cross_host: unknown; result: { ok: boolean; data: { verified: boolean } } };
    expect(parsed.cross_host).toEqual({ host: "vps-b", target: "http://vps-b:7433", transport: "http" });
    expect(parsed.result.ok).toBe(true);
    expect(parsed.result.data.verified).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// capture — the http branch
// ---------------------------------------------------------------------------

describe("capture --host (http branch)", () => {
  it("http host: POSTs the LOCAL body shape to /api/transport/capture and renders the single result under the banner", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "pane content here" } }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--lines", "50"], { from: "user" });
    expect(sshRunnerNeverCalled).not.toHaveBeenCalled();
    const call = must(h.calls[0], "first recorded call");
    expect(call.path).toBe("/api/transport/capture");
    expect(call.body).toEqual({ lines: 50, session: "dev-impl@my-rig" });
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("pane content here");
  });

  it("anonymous (URL-only) http host: capture POSTs with NO Authorization header; still succeeds", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "pane content here" } }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "anon-b", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(1);
    const headers = must(h.calls[0], "first recorded call").options?.headers ?? {};
    expect("Authorization" in headers).toBe(false);
    expect(captured.stdoutLines).toContain("pane content here");
  });

  it("multi-target (--rig/--pod) rides the http branch with per-target rendering", async () => {
    const h = mockClient(() => ({
      status: 200,
      data: { results: [
        { sessionName: "a@r", ok: true, content: "aaa" },
        { sessionName: "b@r", ok: false, error: "no pane" },
      ] },
    }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "r"], { from: "user" });
    expect((must(h.calls[0], "first recorded call").body as Record<string, unknown>)["rig"]).toBe("r");
    expect(captured.stdoutLines).toContain("--- a@r ---");
    expect(captured.stdoutLines).toContain("aaa");
    expect(captured.stdoutLines.join("\n")).toContain("no pane");
  });

  it("sugar target routes http with the stripped session (BR-1)", async () => {
    const h = mockClient(() => ({ status: 200, data: { content: "x" } }));
    const cmd = captureCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b"], { from: "user" });
    expect((must(h.calls[0], "first recorded call").body as Record<string, unknown>)["session"]).toBe("dev-impl@my-rig");
  });

  it("ssh host still takes the ssh shell-out (branch selection)", async () => {
    const sshCalls: { argv?: readonly string[] } = {};
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = captureCommand(httpDeps(h, {
      crossHostRun: (_hh, argv) => {
        sshCalls.argv = argv;
        return Promise.resolve({ ok: true, failedStep: "none", stdout: "remote pane\n", stderr: "", remoteExitCode: 0 } as CrossHostResult);
      },
    }));
    await cmd.parseAsync(["--host", "vm-ssh", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(0); // http client never touched for an ssh host
    expect(sshCalls.argv).toEqual(["rig", "capture", "dev-impl@my-rig"]); // no --lines: the remote's default stays the default
  });

  it("http host: an explicit --lines N cuts the remote capture to its last N lines, in text and JSON", async () => {
    const pane = Array.from({ length: 26 }, (_, i) => `row${String(i + 1)}`).join("\n") + "\n";
    const h = mockClient(() => ({ status: 200, data: { ok: true, sessionName: "dev-impl@my-rig", content: pane, lines: 5 } }));
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--lines", "5"], { from: "user" });
    expect(must(h.calls[0], "first recorded call").body).toEqual({ lines: 5, session: "dev-impl@my-rig" });
    expect(captured.stdoutLines).toContain("row22\nrow23\nrow24\nrow25\nrow26\n");
    expect(captured.stderrLines).toContain("[rig capture: dev-impl@my-rig: 21 earlier lines not shown; last 5 shown; activity unknown: rig ps --nodes]");

    captured.stdoutLines.length = 0;
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--lines", "5", "--json"], { from: "user" });
    const parsed = JSON.parse(must(captured.stdoutLines[0], "stdoutLines[0]")) as { result: { data: Record<string, unknown> } };
    expect(parsed.result.data).toMatchObject({ lines: 5, requestedLines: 5, omittedLines: 21 });
  });
});

describe("capture --host outcome status", () => {
  it.each([false, true])("preserves HTTP-200 rig capture status with expected unavailable target and json=%s", async (json) => {
    const h = mockClient(() => ({ status: 200, data: { results: [
      { ok: true, sessionName: "one@rig", content: "kept bytes" },
      { ok: false, sessionName: "two@rig", error: "external CLI capture is not available" },
    ] } }));
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--rig", "rig", ...(json ? ["--json"] : [])], { from: "user" });
    expect(captured.stdoutLines.join("\n")).toContain("kept bytes");
    expect(captured.stdoutLines.join("\n")).toContain("external CLI capture is not available");
    expect(process.exitCode).toBeUndefined();
  });
  it("does not turn successful empty capture bytes into an error", async () => {
    const h = mockClient(() => ({ status: 200, data: { results: [{ ok: true, sessionName: "empty@rig", content: "" }] } }));
    await captureCommand(httpDeps(h)).parseAsync(["--host", "vps-b", "--rig", "rig"], { from: "user" });
    expect(captured.stdoutLines.join("\n")).not.toContain("error:");
    expect(process.exitCode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// transcript — net-new cross-host observe (http-only)
// ---------------------------------------------------------------------------

describe("transcript --host (net-new, CLI-direct GET)", () => {
  // Model a remote daemon that answers every transcript route. workspaces-06u5: it would refuse any request that carried an
  // Authorization, so a row that renders the answer also pins that none was sent.
  const transcriptRemote = (call: RecordedCall) => call.options?.headers?.["Authorization"] === undefined
    ? { status: 200, data: { content: "line1\nline2", matches: ["hit one", "hit two"] } }
    : { status: 400, data: { error: "unexpected Authorization" } };

  it("tail: GETs the exact local route path against the remote and renders origin shape verbatim", async () => {
    const h = mockClient(transcriptRemote);
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "dev-impl@my-rig", "--tail", "100"], { from: "user" });
    const call = must(h.calls[0], "first recorded call");
    expect(call.method).toBe("GET");
    expect(call.path).toBe("/api/transcripts/dev-impl%40my-rig/tail?lines=100");
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("line1");
    expect(captured.stdoutLines).toContain("line2");
  });

  it("grep: GETs the grep route and renders matches", async () => {
    const h = mockClient(transcriptRemote);
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig@vps-b", "--grep", "hit"], { from: "user" });
    expect(must(h.calls[0], "first recorded call").path).toBe("/api/transcripts/dev-impl%40my-rig/grep?pattern=hit");
    expect(captured.stdoutLines).toContain("hit one");
    expect(captured.stdoutLines).toContain("hit two");
  });

  it("ssh host: the structured transport-requirement error (http-only verb, never silent)", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vm-ssh", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(0);
    const err = captured.stderrLines.join("\n");
    expect(err).toContain("SSH transport");
    expect(err).toContain("host=vm-ssh");
    expect(process.exitCode).toBe(1);
  });

  it("unknown host: the same unknown-host step class as the other verbs", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "ghost", "dev-impl@my-rig"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("host=ghost");
    expect(process.exitCode).toBe(1);
  });

  it("selection-driven cross-host works for the net-new verb too", async () => {
    process.env["OPENRIG_HOST_SELECTED"] = "vps-b";
    const h = mockClient(() => ({ status: 200, data: { content: "x" } }));
    const cmd = transcriptCommand(httpDeps(h));
    await cmd.parseAsync(["dev-impl@my-rig", "--tail", "10"], { from: "user" });
    expect(h.calls.length).toBe(1);
    expect(must(h.calls[0], "first recorded call").url).toBe("http://vps-b:7433");
  });

  // workspaces-06u5: no bearer is sent, so a refusal is the remote's own (a 403 outside_tailnet, or an old daemon's 401).
  it.each([401, 403])("transcript surfaces a remote refusal as HTTP %s, and sent no Authorization", async (status) => {
    const h = mockClient(() => ({ status, data: { error: status === 403 ? "outside_tailnet" : "unauthorized" } }));
    await transcriptCommand(httpDeps(h)).parseAsync(["--host", "anon-b", "dev-impl@my-rig", "--tail", "5"], { from: "user" });
    expect(h.calls).toHaveLength(1);
    expect(must(h.calls[0], "first recorded call").options?.headers?.["Authorization"]).toBeUndefined();
    expect(captured.stderrLines.join("\n")).toContain(`HTTP ${String(status)}`);
    expect(process.exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// broadcast — net-new cross-host coordinate (http-only; --host + selection, NO sugar)
// ---------------------------------------------------------------------------

describe("broadcast --host (net-new, CLI-direct POST)", () => {
  it("http host: POSTs the LOCAL body verbatim; per-target results print verbatim; clean fan-out exits 0", async () => {
    const h = mockClient(() => ({
      status: 200,
      data: { results: [
        { sessionName: "a@remote-rig", ok: true },
        { sessionName: "b@remote-rig", ok: true },
      ], sent: 2, total: 2, failed: 0 },
    }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "remote-rig", "coordinate"], { from: "user" });
    const call = must(h.calls[0], "first recorded call");
    expect(call.path).toBe("/api/transport/broadcast");
    // P21 fix (203078d7) + P18: the cross-host broadcast CARRIES the enveloped-fan-out marker (it was dropped
    // → the remote rendered raw while the local path wrapped). Its PRESENCE is the signal; its VALUE is the
    // resolved seat, or the honest "<unknown sender>" fall-open when env-less (P18 delivers-and-labels rather
    // than refusing) — and IGNORED by the daemon, which derives the From: from the auto-stamped
    // X-OpenRig-Session. Strict body + any-string marker (robust to either sender value).
    const body = call.body as Record<string, unknown>;
    expect(body).toMatchObject({ text: "coordinate", force: undefined, rig: "remote-rig" });
    expect(typeof body["envelopeSender"]).toBe("string");
    expect(Object.keys(body).sort()).toEqual(["envelopeSender", "force", "rig", "text"]);
    expect(captured.stdoutLines).toContain("[via host=vps-b (http://vps-b:7433)]");
    expect(captured.stdoutLines).toContain("a@remote-rig: sent");
    expect(captured.stdoutLines).toContain("2/2 delivered");
    expect(process.exitCode).toBeUndefined();
  });

  it("partial fan-out: per-target honesty verbatim + NON-ZERO exit (never summarized clean)", async () => {
    const h = mockClient(() => ({
      status: 200,
      data: { results: [
        { sessionName: "a@r", ok: true },
        { sessionName: "b@r", ok: false, error: "seat dead" },
      ], sent: 1, total: 2, failed: 1 },
    }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "--rig", "r", "msg"], { from: "user" });
    expect(captured.stdoutLines.join("\n")).toContain("b@r: FAILED — seat dead");
    expect(captured.stdoutLines).toContain("1/2 delivered");
    expect(process.exitCode).toBe(1);
  });

  it("names its OWN fan-out budget at the call site (not the read-class default)", async () => {
    const h = mockClient(() => ({ status: 200, data: { results: [], sent: 0, total: 0, failed: 0 } }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vps-b", "msg"], { from: "user" });
    // a fan-out the client cannot count (the remote resolves the rig): 32 seats in four waves of eight, each up to the 30 s bound, plus the 15 s margin
    expect(must(h.calls[0], "first recorded call").options?.timeoutMs).toBe(4 * 30_000 + 15_000);
  });

  it("the text positional is NEVER sugar-parsed: a message containing a@b@vps-b broadcasts locally intact when no host is set", async () => {
    // No --host, no selection: the local path runs. lifecycleDeps is a stub,
    // so the local path fails on daemon status — the assertion is that the
    // REMOTE client was never called and the message was not reinterpreted.
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = broadcastCommand(httpDeps(h, { lifecycleDeps: asLifecycleDeps({ exists: () => false, readFile: () => null, fetch: () => Promise.resolve({ ok: false }) }) }));
    await cmd.parseAsync(["ping a@b@vps-b please"], { from: "user" }).catch(() => undefined);
    expect(h.calls.length).toBe(0);
  });

  it("ssh host: structured transport-requirement error (http-only verb)", async () => {
    const h = mockClient(() => ({ status: 200, data: {} }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--host", "vm-ssh", "--rig", "r", "msg"], { from: "user" });
    expect(h.calls.length).toBe(0);
    expect(captured.stderrLines.join("\n")).toContain("SSH transport");
    expect(process.exitCode).toBe(1);
  });

  it("selection-driven cross-host broadcast", async () => {
    process.env["OPENRIG_HOST_SELECTED"] = "vps-b";
    const h = mockClient(() => ({ status: 200, data: { results: [], sent: 0, total: 0, failed: 0 } }));
    const cmd = broadcastCommand(httpDeps(h));
    await cmd.parseAsync(["--rig", "r", "msg"], { from: "user" });
    expect(h.calls.length).toBe(1);
    expect(must(h.calls[0], "first recorded call").url).toBe("http://vps-b:7433");
  });

  // A4 PIN 1 — THE MONEY PIN (the receipt's exact failure). A broadcast relayed over HTTP stamps the
  // ORIGIN triple member@rig@<origin selfHostId> on X-OpenRig-Session, so the remote daemon renders the
  // ORIGIN host (not its own). End-to-end through the REAL broadcast --host path: a real DaemonClient
  // stamps the header using the local durable singleton even when the target reports another id.
  it("PIN 1 (money) — broadcast --host stamps the ORIGIN triple on X-OpenRig-Session (remote renders the origin, not the destination)", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev50@v-rig"); // 2-part seat
    vi.stubEnv("OPENRIG_URL", "http://forwarded-endpoint:7433");
    const home = mkdtempSync(join(tmpdir(), "origin-broadcast-"));
    vi.stubEnv("OPENRIG_DB", join(home, "origin.sqlite"));
    const db = new Database(process.env["OPENRIG_DB"]);
    db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT, minted_at TEXT, reconciled_at TEXT); INSERT INTO self_host_identity VALUES (1, 'origin-host', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')");
    db.close();
    try {
      const wire: { headers: Record<string, string> } = { headers: {} };
      const realClientFactory = (url: string) => new DaemonClient(url, {
        ...fakeTransportProtection,
        fetchImpl: (_u, init) => {
          wire.headers = Object.fromEntries(new Headers(init?.headers).entries());
          return Promise.resolve(new Response(JSON.stringify({ results: [], sent: 0, total: 0, failed: 0 }), { status: 200, headers: { "Content-Type": "application/json" } }));
        },
      });
      // A destination identity must never become the source identity.
      const lifecycleDeps = asLifecycleDeps({
        exists: () => false,
        fetch: (u: string) => Promise.resolve(u.includes("/healthz")
          ? { ok: true, json: () => Promise.resolve({ selfHostId: "destination-host" }) }
          : { ok: false }),
      });
      const deps = httpDeps(mockClient(() => ({ status: 200, data: {} })), { clientFactory: realClientFactory, lifecycleDeps });
      const cmd = broadcastCommand(deps);
      await cmd.parseAsync(["--host", "vps-b", "--rig", "remote-rig", "coordinate"], { from: "user" });
      expect(wire.headers[SENDER_IDENTITY_HEADER.toLowerCase()]).toBe("dev50@v-rig@origin-host"); // ORIGIN triple, not "dev50@v-rig@vps-b"
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  // When local durable origin is unavailable, delivery continues with an explicit uncertainty marker.
  it("PIN 5 (fail-open) — local selfHostId unavailable ⇒ 2-part header, broadcast still ships", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev50@v-rig");
    vi.stubEnv("OPENRIG_URL", "http://local-daemon:7433");
    const wire: { headers: Record<string, string> } = { headers: {} };
    const realClientFactory = (url: string) => new DaemonClient(url, {
      ...fakeTransportProtection,
      fetchImpl: (_u, init) => {
        wire.headers = Object.fromEntries(new Headers(init?.headers).entries());
        return Promise.resolve(new Response(JSON.stringify({ results: [], sent: 0, total: 0, failed: 0 }), { status: 200, headers: { "Content-Type": "application/json" } }));
      },
    });
    const lifecycleDeps = asLifecycleDeps({ exists: () => false, fetch: () => Promise.resolve({ ok: false }) }); // /healthz fails ⇒ no selfHostId
    const deps = httpDeps(mockClient(() => ({ status: 200, data: {} })), { clientFactory: realClientFactory, lifecycleDeps });
    const cmd = broadcastCommand(deps);
    await cmd.parseAsync(["--host", "vps-b", "--rig", "remote-rig", "coordinate"], { from: "user" });
    expect(wire.headers[SENDER_IDENTITY_HEADER.toLowerCase()]).toBe("dev50@v-rig"); // 2-part, fail-open — no new failure mode
    expect(wire.headers["x-openrig-origin-unknown"]).toBe("true");
    expect(captured.stderrLines.join("\n")).toContain("Origin instance unknown");
  });
});
