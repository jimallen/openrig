import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import http from "node:http";
import { Command } from "commander";
import { SEAT_LABEL as HC_SEAT_LABEL } from "@openrig/daemon/hc";
import { whoamiCommand, resolveIdentitySource } from "../src/commands/whoami.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { must } from "./helpers/must.js";

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")), spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(() => true), readFile: vi.fn(() => null), writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true) };
}

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  const logs: string[] = []; const stdout: string[] = []; const stderr: string[] = []; const origLog = console.log; const origErr = console.error; const origExitCode = process.exitCode; process.exitCode = undefined;
  console.log = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stdout.push(line); };
  console.error = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stderr.push(line); };
  try { await fn(); } finally { console.log = origLog; console.error = origErr; } const exitCode = process.exitCode; process.exitCode = origExitCode; return { logs, stdout, stderr, exitCode };
}

function runningDeps(port: number): StatusDeps {
  return { lifecycleDeps: { ...mockLifecycleDeps(), exists: vi.fn((p: string) => p === STATE_FILE), readFile: vi.fn((p: string) => { if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-03T00:00:00Z" }); return null; }), fetch: vi.fn(() => Promise.resolve({ ok: true })) }, clientFactory: (baseUrl) => new DaemonClient(baseUrl) };
}

function stoppedDeps(): StatusDeps {
  return {
    lifecycleDeps: {
      ...mockLifecycleDeps(),
      exists: vi.fn(() => false),
      fetch: vi.fn(() => { return Promise.reject(new Error("refused")); }),
    },
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

const WHOAMI_RESPONSE = {
  resolvedBy: "node_id",
  identity: {
    rigId: "rig-1", rigName: "my-rig", nodeId: "node-1", logicalId: "dev.impl",
    attachmentType: "tmux",
    podId: "pod-dev-123", podNamespace: "dev", podLabel: "Development", memberId: "impl", memberLabel: "Implementer",
    sessionName: "dev-impl@my-rig", runtime: "claude-code", cwd: "/tmp",
    agentRef: "local:agents/impl", profile: "default",
    resolvedSpecName: "impl", resolvedSpecVersion: "1.0",
  },
  peers: [{ logicalId: "dev.qa", sessionName: "dev-qa@my-rig", runtime: "codex", podId: "pod-dev-123", podNamespace: "dev", memberId: "qa" }],
  peersNote: "peers = this rig's roster excluding self (no edge filter); edges = directional relationships; use `rig ps --nodes` for node inventory including self + live state",
  edges: {
    outgoing: [{ kind: "delegates_to", to: { logicalId: "dev.qa", sessionName: "dev-qa@my-rig" } }],
    incoming: [],
  },
  transcript: { enabled: true, path: "/tmp/transcripts/my-rig/dev-impl@my-rig.log", tailCommand: "rig transcript dev-impl@my-rig --tail 100", grepCommand: null },
  commands: { sendExamples: ["rig send dev-qa@my-rig 'message' --verify"], captureExamples: ["rig capture dev-qa@my-rig"] },
};

const UNBOUND_WHOAMI_RESPONSE = {
  ...WHOAMI_RESPONSE,
  identity: {
    ...WHOAMI_RESPONSE.identity,
    sessionName: null,
  },
  transcript: { enabled: false, path: null, tailCommand: null, grepCommand: null },
  commands: { sendExamples: [], captureExamples: [] },
};

// A peer mid-start (session registered, not running) and a live one. `reachable` is the daemon's additive field.
const MIXED_PEERS_WHOAMI_RESPONSE = {
  ...WHOAMI_RESPONSE,
  peers: [
    { logicalId: "dev.live", sessionName: "dev-live@my-rig", runtime: "codex", podId: "pod-dev-123", podNamespace: "dev", memberId: "live", reachable: true },
    { logicalId: "dev.starting", sessionName: "dev-starting@my-rig", runtime: "codex", podId: "pod-dev-123", podNamespace: "dev", memberId: "starting", reachable: false },
  ],
};

describe("Whoami CLI", () => {
  it.each(["info", "ps"].flatMap((failed) => [false, true].map((json) => [failed, json] as const)))("keeps fan-out %s refusal guidance (json=%s)", async (failed, json) => {
    const body = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
    const paths: string[] = [];
    const client = asDaemonClient({ get: (path: string) => {
      paths.push(path);
      return Promise.resolve(path === `/api/${failed}` ? { status: 403, data: body } : { status: 200, data: {} });
    } });
    const command = whoamiCommand({ ...runningDeps(port), clientFactory: () => client,
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "h", transport: "http", url: "http://remote" }] } }) });
    const result = await captureLogs(async () => { await command.parseAsync(["node", "rig", "--all-hosts", ...(json ? ["--json"] : [])]); });
    expect(paths).toContain(`/api/${failed}`);
    expect(result.exitCode).toBe(3);
    if (json) {
      expect((JSON.parse(result.stdout.join("\n")) as { hosts: { error: string }[] }).hosts[0]?.error).toContain(body.what_to_do);
      expect(result.stderr.join("\n")).toContain(body.what_to_do);
    } else expect(result.logs.join("\n")).toContain(body.what_to_do);
  });
  it.each(["info", "ps"].flatMap((failed) => [false, true].map((json) => [failed, json] as const)))("keeps remote %s refusal guidance (json=%s)", async (failed, json) => {
    const body = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
    const paths: string[] = [];
    const client = asDaemonClient({ get: (path: string) => {
      paths.push(path);
      return Promise.resolve(path === `/api/${failed}` ? { status: 403, data: body } : { status: 200, data: {} });
    } });
    const command = whoamiCommand({ ...runningDeps(port), clientFactory: () => client,
      hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "h", transport: "http", url: "http://remote" }] } }) });
    const result = await captureLogs(async () => { await command.parseAsync(["node", "rig", "--host", "h", ...(json ? ["--json"] : [])]); });
    expect(paths).toContain(`/api/${failed}`);
    expect(result.exitCode).toBe(1);
    if (json) {
      expect(JSON.parse(result.stdout.join("\n"))).toMatchObject({ ok: false, what_to_do: body.what_to_do });
      expect(result.stderr.join("\n")).toContain(body.what_to_do);
    } else expect(result.logs.join("\n")).toContain(body.what_to_do);
  });
  it.each([false, true])("keeps local identity refusal guidance (json=%s)", async (json) => {
    const body = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
    const paths: string[] = [];
    const client = asDaemonClient({ get: (path: string) => { paths.push(path); return Promise.resolve({ status: 403, data: body }); } });
    const command = whoamiCommand({ ...runningDeps(port), clientFactory: () => client });
    const result = await captureLogs(async () => { await command.parseAsync(["node", "rig", "--node-id", "node-1", ...(json ? ["--json"] : [])]); });
    expect(paths[0]).toContain("/api/whoami?");
    expect(result.exitCode).toBe(1);
    if (json) {
      expect(JSON.parse(result.stdout.join("\n"))).toMatchObject({ ok: false, ...body });
      expect(result.stderr.join("\n")).toContain(body.what_to_do);
    } else expect(result.logs.join("\n")).toContain(body.what_to_do);
  });
  let server: http.Server;
  let port: number;
  let savedEnv: Record<string, string | undefined>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      if (url.includes("/api/whoami") && url.includes("nodeId=node-1")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(WHOAMI_RESPONSE));
      } else if (url.includes("/api/whoami") && url.includes("nodeId=node-3")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(MIXED_PEERS_WHOAMI_RESPONSE));
      } else if (url.includes("/api/whoami") && url.includes("nodeId=node-2")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(UNBOUND_WHOAMI_RESPONSE));
      } else if (url.includes("/api/whoami") && url.includes("sessionName=dev-impl")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...WHOAMI_RESPONSE, resolvedBy: "session_name" }));
      } else if (url.includes("/api/whoami") && url.includes("sessionName=unknown")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session not found in any managed rig. Check: rig ps --nodes" }));
      } else if (url.includes("/api/whoami") && url.includes("sessionName=ambiguous")) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session 'ambiguous' is ambiguous — found in 2 rigs." }));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    savedEnv = {
      OPENRIG_NODE_ID: process.env["OPENRIG_NODE_ID"],
      OPENRIG_SESSION_NAME: process.env["OPENRIG_SESSION_NAME"],
      HC_TERMINAL_ID: process.env["HC_TERMINAL_ID"],
    };
    delete process.env["OPENRIG_NODE_ID"];
    delete process.env["OPENRIG_SESSION_NAME"];
    delete process.env["HC_TERMINAL_ID"];
  });

  afterEach(() => {
    if (savedEnv["OPENRIG_NODE_ID"] === undefined) delete process.env["OPENRIG_NODE_ID"]; else process.env["OPENRIG_NODE_ID"] = savedEnv["OPENRIG_NODE_ID"];
    if (savedEnv["OPENRIG_SESSION_NAME"] === undefined) delete process.env["OPENRIG_SESSION_NAME"]; else process.env["OPENRIG_SESSION_NAME"] = savedEnv["OPENRIG_SESSION_NAME"];
    if (savedEnv["HC_TERMINAL_ID"] === undefined) delete process.env["HC_TERMINAL_ID"]; else process.env["HC_TERMINAL_ID"] = savedEnv["HC_TERMINAL_ID"];
  });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand(runningDeps(port)));
    return prog;
  }

  it("--node-id flag resolves and prints identity", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("my-rig");
    expect(output).toContain("dev-impl@my-rig");
  });

  it("--session flag resolves and prints identity", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--session", "dev-impl@my-rig"]);
    });
    expect(logs.join("\n")).toContain("my-rig");
  });

  it("OPENRIG_NODE_ID env var resolves when no flags given", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    expect(logs.join("\n")).toContain("my-rig");
  });

  it("OPENRIG_SESSION_NAME env var resolves when no node-id env", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@my-rig";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    expect(logs.join("\n")).toContain("my-rig");
  });

  it("--json prints raw daemon JSON response", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as {
      resolvedBy: string;
      identity: { logicalId: string };
      peers: unknown;
      edges: unknown;
    };
    expect(parsed.resolvedBy).toBe("node_id");
    expect(parsed.identity.logicalId).toBe("dev.impl");
    expect(parsed.peers).toBeDefined();
    expect(parsed.edges).toBeDefined();
  });

  it("no resolution source → exit 1 with guidance", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("Cannot determine identity");
  });

  it("daemon 404 → exit 1 with not-found guidance", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--session", "unknown"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("not found");
  });

  it("daemon 409 → exit 1 with ambiguity message", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--session", "ambiguous"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("ambiguous");
  });

  // hc identity: HC_TERMINAL_ID plus the `openrig.seat` label replace the tmux options and TMUX_PANE.
  describe("hc terminal identity", () => {
    it("HC_TERMINAL_ID resolves the session name from the terminal's openrig.seat label", () => {
      process.env["HC_TERMINAL_ID"] = "t42";
      const labels = vi.fn<(id: string) => Record<string, string>>(() => ({ [HC_SEAT_LABEL]: "dev-impl@my-rig", "herdr.space": "other" }));

      expect(resolveIdentitySource({}, labels)).toEqual({ sessionName: "dev-impl@my-rig" });
      expect(labels).toHaveBeenCalledExactlyOnceWith("t42");
    });

    it("an id padded with whitespace is asked for by its address alone", () => {
      process.env["HC_TERMINAL_ID"] = " t42\n";
      const labels = vi.fn<(id: string) => Record<string, string>>(() => ({ [HC_SEAT_LABEL]: "dev-impl@my-rig" }));
      expect(resolveIdentitySource({}, labels)).toEqual({ sessionName: "dev-impl@my-rig" });
      expect(labels).toHaveBeenCalledExactlyOnceWith("t42");
    });

    it("reads the label key the daemon writes (the daemon's own constant, through the hc surface)", () => {
      expect(HC_SEAT_LABEL).toBe("openrig.seat");
    });

    it("a terminal without the seat label is not an identity", () => {
      process.env["HC_TERMINAL_ID"] = "t42";
      expect(resolveIdentitySource({}, () => ({ "herdr.space": "x" }))).toBeNull();
      expect(resolveIdentitySource({}, () => ({ [HC_SEAT_LABEL]: "  " }))).toBeNull();
    });

    it("an hc that cannot answer falls through to no identity", () => {
      process.env["HC_TERMINAL_ID"] = "t42";
      expect(resolveIdentitySource({}, () => { throw new Error("hc: not found"); })).toBeNull();
    });

    it("no HC_TERMINAL_ID, or an id that could be an option, never asks hc", () => {
      const labels = vi.fn(() => ({ [HC_SEAT_LABEL]: "dev-impl@my-rig" }));
      expect(resolveIdentitySource({}, labels)).toBeNull();
      for (const id of ["", "  ", "--json", "t4 t5"]) {
        process.env["HC_TERMINAL_ID"] = id;
        expect(resolveIdentitySource({}, labels)).toBeNull();
      }
      expect(labels).not.toHaveBeenCalled();
    });

    it("TMUX_PANE alone is no longer an identity source", () => {
      process.env["TMUX_PANE"] = "%42";
      try {
        expect(resolveIdentitySource({}, () => ({}))).toBeNull();
      } finally {
        delete process.env["TMUX_PANE"];
      }
    });

    it("flags and OPENRIG_* env win over the hc label, and hc is not asked", () => {
      process.env["HC_TERMINAL_ID"] = "t42";
      const labels = vi.fn(() => ({ [HC_SEAT_LABEL]: "from-hc@rig" }));
      expect(resolveIdentitySource({ nodeId: "n1" }, labels)).toEqual({ nodeId: "n1" });
      expect(resolveIdentitySource({ session: "s@r" }, labels)).toEqual({ sessionName: "s@r" });
      process.env["OPENRIG_SESSION_NAME"] = "env@rig";
      expect(resolveIdentitySource({}, labels)).toEqual({ sessionName: "env@rig" });
      expect(labels).not.toHaveBeenCalled();
    });

    it("an hc that cannot be run leaves whoami with its existing guidance", async () => {
      // The default reader runs `hc`; with no hc on PATH it throws and the chain ends in the usual refusal.
      process.env["HC_TERMINAL_ID"] = "t42";
      const path = process.env["PATH"];
      process.env["PATH"] = "/nonexistent";
      try {
        const { logs, exitCode } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "whoami"]); });
        expect(exitCode).toBe(1);
        expect(logs.join("\n")).toContain("Cannot determine identity");
      } finally {
        process.env["PATH"] = path;
      }
    });
  });

  it("human output includes rig, pod, session, peers, edges, transcript", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Rig:");
    expect(output).toContain("my-rig");
    expect(output).toContain("Pod:        dev / impl");
    expect(output).toContain("Logical ID:");
    expect(output).toContain("Transport:");
    expect(output).toContain("dev.impl");
    expect(output).toContain("Pod:");
    expect(output).toContain("Session:");
    expect(output).toContain("dev-impl@my-rig");
    expect(output).toContain("Peers:");
    expect(output).toContain("dev.qa");
    expect(output).toContain("Edges:");
    expect(output).toContain("delegates_to");
    expect(output).toContain("Transcript:");
  });

  // OPR.99.0.6.1 — the clarified Peers header (the roster contract, in-band).
  it("human Peers header names the roster contract and points at edges + rig ps --nodes", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    const output = logs.join("\n");
    // Legacy grep target preserved verbatim.
    expect(output).toContain("Peers:");
    // The discriminator: a fresh reader cannot misread peers[] as the
    // edge-subset (pointed to edges below) or as host inventory (pointed to
    // rig ps --nodes for inventory incl. self).
    expect(output).toContain("roster, excluding self");
    expect(output).toContain("directional edges below");
    expect(output).toContain("rig ps --nodes");
    // Peers + edges still render normally under the clarified header.
    expect(output).toContain("dev.qa");
    expect(output).toContain("delegates_to");
  });

  it("--full --json carries the additive peersNote; peers[] name/shape unchanged; no roster field", async () => {
    // OPR.0.4.0.27: the FULL peer shape now lives behind --full (bare --json is
    // the compact recovery projection).
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--full", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as {
      peersNote: string;
      peers: Record<string, unknown>[];
      roster?: unknown;
      podRoster?: unknown;
    };
    expect(parsed.peersNote).toContain("roster excluding self");
    expect(Array.isArray(parsed.peers)).toBe(true);
    expect(Object.keys(must(parsed.peers[0], "parsed.peers[0]")).sort()).toEqual(
      ["logicalId", "memberId", "podId", "podNamespace", "runtime", "sessionName"],
    );
    expect(parsed.roster).toBeUndefined();
    expect(parsed.podRoster).toBeUndefined();
  });

  it("human output shows missing session honestly and omits transcript section for unbound nodes", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-2"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Session:    —");
    expect(output).not.toContain("Transcript:");
  });

  it("daemon down with OPENRIG_NODE_ID env returns partial JSON instead of hard-failing", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const program = new Command();
    program.exitOverride();
    program.addCommand(whoamiCommand(stoppedDeps()));

    const { logs, exitCode } = await captureLogs(async () => {
      await program.parseAsync(["node", "rig", "whoami", "--json"]);
    });

    const parsed = JSON.parse(logs.join("\n")) as {
      partial: boolean;
      daemonReachable: boolean;
      identity: { nodeId: string };
    };
    expect(parsed.partial).toBe(true);
    expect(parsed.daemonReachable).toBe(false);
    expect(parsed.identity.nodeId).toBe("node-1");
    expect(exitCode).toBeUndefined();
  });

  it("daemon down preserves OPENRIG_SESSION_NAME alongside OPENRIG_NODE_ID in partial JSON", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@my-rig";
    const program = new Command();
    program.exitOverride();
    program.addCommand(whoamiCommand(stoppedDeps()));

    const { logs, exitCode } = await captureLogs(async () => {
      await program.parseAsync(["node", "rig", "whoami", "--json"]);
    });

    const parsed = JSON.parse(logs.join("\n")) as {
      partial: boolean;
      identity: { nodeId: string; sessionName: string };
    };
    expect(parsed.partial).toBe(true);
    expect(parsed.identity.nodeId).toBe("node-1");
    expect(parsed.identity.sessionName).toBe("dev-impl@my-rig");
    expect(exitCode).toBeUndefined();
  });

  it("daemon down with OPENRIG_SESSION_NAME env prints partial human output", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@my-rig";
    const program = new Command();
    program.exitOverride();
    program.addCommand(whoamiCommand(stoppedDeps()));

    const { logs, exitCode } = await captureLogs(async () => {
      await program.parseAsync(["node", "rig", "whoami"]);
    });

    const output = logs.join("\n");
    expect(output).toContain("daemon unreachable — topology and peer info unavailable.");
    expect(output).toContain("dev-impl@my-rig");
    expect(exitCode).toBeUndefined();
  });

  // --- OPR.0.4.0.27 compact-default whoami ---

  it("AC-1/AC-3: --json default is the compact recovery allowlist (exact keys), omitting heavy fields", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--json"]);
    });
    interface WhoamiPayload {
      resolvedBy?: string;
      identity: {
        rigName?: string;
        nodeId?: string;
        sessionName?: string;
        cwd?: string;
        agentRef?: string;
        rigId?: string;
      };
      peers: {
        sessionName?: string;
        logicalId?: string;
        reachable?: boolean;
        podId?: string;
        memberId?: string;
      }[];
      peersNote?: string;
      edges: { outgoing: { to: { sessionName?: string } }[] };
      transcript: { path: string };
      contextUsage?: unknown;
      commands?: unknown;
      workspace?: unknown;
      runtimeContext?: unknown;
    }
    const json = JSON.parse(logs.join("")) as WhoamiPayload;
    // identity = EXACTLY the 8 recovery keys.
    expect(Object.keys(json.identity).sort()).toEqual(
      ["logicalId", "memberId", "nodeId", "podId", "podNamespace", "rigName", "runtime", "sessionName"],
    );
    // recovery essentials present.
    expect(json.resolvedBy).toBe("node_id");
    expect(json.identity.rigName).toBe("my-rig");
    expect(json.identity.nodeId).toBe("node-1");
    expect(json.identity.sessionName).toBe("dev-impl@my-rig");
    const firstPeer = must(json.peers[0], "json.peers[0]");
    expect(firstPeer.sessionName).toBe("dev-qa@my-rig");
    expect(json.peersNote).toBeTruthy();
    expect(must(json.edges.outgoing[0], "json.edges.outgoing[0]").to.sessionName).toBe("dev-qa@my-rig");
    expect(json.transcript.path).toContain("dev-impl@my-rig");
    // heavy/verbose fields OMITTED.
    expect(json.contextUsage).toBeUndefined();
    expect(json.commands).toBeUndefined();
    expect(json.workspace).toBeUndefined();
    expect(json.runtimeContext).toBeUndefined();
    expect(json.identity.cwd).toBeUndefined();
    expect(json.identity.agentRef).toBeUndefined();
    expect(json.identity.rigId).toBeUndefined();
    // peers dropped their verbose sub-fields.
    expect(firstPeer.podId).toBeUndefined();
    expect(firstPeer.memberId).toBeUndefined();
  });

  it("compact --json keeps each peer's reachable flag, so a seat that is not running is not read as ready", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-3", "--json"]);
    });
    const json = JSON.parse(logs.join("")) as { peers: { logicalId: string; reachable: boolean }[] };
    expect(json.peers.map((p) => [p.logicalId, p.reachable])).toEqual([["dev.live", true], ["dev.starting", false]]);
  });

  it("human output marks a peer that is not running and leaves a running peer unmarked", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-3"]);
    });
    const lines = logs.join("\n").split("\n");
    const starting = must(lines.find((l) => l.includes("dev.starting")), "dev.starting line");
    const live = must(lines.find((l) => l.includes("dev.live")), "dev.live line");
    expect(starting).toContain("not running");
    expect(live).not.toContain("not running");
  });

  it("human output does not mark a peer when the daemon predates the reachable field", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1"]);
    });
    const qa = must(logs.join("\n").split("\n").find((l) => l.includes("dev.qa") && l.includes("codex")), "dev.qa line");
    expect(qa).not.toContain("not running");
  });

  it("AC-2: --full --json reproduces the complete payload", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--json", "--full"]);
    });
    const json = JSON.parse(logs.join("")) as {
      commands?: unknown;
      identity: { cwd?: string; agentRef?: string; rigId?: string };
      peers: { podId?: string }[];
    };
    expect(json.commands).toBeDefined();
    expect(json.identity.cwd).toBe("/tmp");
    expect(json.identity.agentRef).toBe("local:agents/impl");
    expect(json.identity.rigId).toBe("rig-1");
    expect(must(json.peers[0], "json.peers[0]").podId).toBe("pod-dev-123");
  });

  it("compact human output omits the Context line; --full keeps it", async () => {
    const compact = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1"]);
    });
    expect(compact.logs.join("\n")).not.toContain("Context:");
    expect(compact.logs.join("\n")).toContain("my-rig"); // identity still rendered

    const full = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--full"]);
    });
    expect(full.logs.join("\n")).toContain("Context:");
  });

  it("AC-6: --help teaches --full / --verbose", () => {
    let out = "";
    const cmd = whoamiCommand(runningDeps(port));
    cmd.configureOutput({ writeOut: (s) => { out += s; } });
    cmd.outputHelp();
    const help = out.replace(/\s+/g, " ");
    expect(help).toContain("--full");
    expect(help).toContain("--verbose");
  });
});
