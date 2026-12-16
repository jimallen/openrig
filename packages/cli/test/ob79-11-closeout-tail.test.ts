import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { createMcpServer } from "../src/mcp-server.js";
import { setupCommand, type SetupDeps } from "../src/commands/setup.js";
import { HC_TESTED_VERSION } from "../src/tmux-health.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

const GUIDED_OK = { ok: true, ...GUIDED_REFUSAL } as const;

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function expectHumanRefusal(
  result: { stdout: string; stderr: string; exit: number | null },
  label: string,
  allowStdout = false,
): void {
  expect(result.exit, `${label}: exit 1`).toBe(1);
  expect(result.stderr, `${label}: stderr hint`).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  expect(result.stdout, `${label}: no JSON refusal ok:false`).not.toContain('"ok":false');
  expect(result.stdout, `${label}: no pretty JSON refusal ok: false`).not.toContain('"ok": false');
  if (!allowStdout) {
    expect(result.stdout.trim(), `${label}: empty stdout`).toBe("");
  }
}

async function writeLocalDaemonState(home: string, daemonUrl: string): Promise<void> {
  const port = Number(new URL(daemonUrl).port);
  const statePath = join(home, "daemon.json");
  await writeFile(statePath, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port, db: join(home, "openrig.db") }));
  await chmod(statePath, 0o600);
}

describe("workspaces-ob79.11: 1A∩1B overlap files human /healthz + guided-2xx parity", () => {
  it.each([200, 307, 403, 503])("compact human mode prints guided /healthz HTTP %s refusal and stops", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": {
          status,
          ...(status === 307 ? { headers: { location: "/healthz-target" } } : {}),
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
        },
        "GET /healthz-target": { status: 200, body: { ok: true } },
        "POST /api/compaction/trigger": { status: 200, body: { ok: true } },
      },
    });
    try {
      const result = await daemon.run(["compact", "dev@ob79"], undefined, { json: false });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expectHumanRefusal(result, `compact healthz ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("compact human mode refuses guided HTTP 200 on trigger/state/cancel", async () => {
    for (const [label, args, target] of [
      ["compact trigger", ["compact", "dev@ob79"], "POST /api/compaction/trigger"],
      ["compact state", ["compact", "dev@ob79", "--state"], "GET /api/compaction/state?session=dev%40ob79"],
      ["compact cancel", ["compact", "dev@ob79", "--cancel"], "POST /api/compaction/cancel"],
    ] as const) {
      const daemon = await guidedRefusalDaemon({
        responses: {
          [target]: { status: 200, body: { ...GUIDED_OK, stage: "prepared" } },
        },
      });
      try {
        const result = await daemon.run([...args], undefined, { json: false });
        expect(daemon.requests).toContain(target);
        expectHumanRefusal(result, `${label} guided 200`);
      } finally {
        await daemon.close();
      }
    }
  }, 20_000);

  it.each([200, 307, 403, 503])("context list human mode prints guided /healthz HTTP %s refusal and stops", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": {
          status,
          ...(status === 307 ? { headers: { location: "/healthz-target" } } : {}),
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
        },
        "GET /healthz-target": { status: 200, body: { ok: true } },
        "GET /api/context-packs/library": { status: 200, body: [] },
      },
    });
    try {
      const result = await daemon.run(["context", "list"], undefined, { json: false });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expectHumanRefusal(result, `context list healthz ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 307, 403, 503])("start --all human mode prints guided /healthz HTTP %s refusal and stops", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": {
          status,
          ...(status === 307 ? { headers: { location: "/healthz-target" } } : {}),
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
        },
        "GET /healthz-target": { status: 200, body: { ok: true } },
        "GET /api/kernel/status": { status: 200, body: { kernel_state: "ready" } },
      },
    });
    try {
      const result = await daemon.run(["start", "--all"], undefined, { json: false });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expectHumanRefusal(result, `start healthz ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 403])("send single-seat human mode prints guided /healthz HTTP %s refusal and stops", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
        "POST /api/transport/send": { status: 200, body: { ok: true, outcome: "delivered" } },
      },
    });
    try {
      await writeLocalDaemonState(daemon.home, daemon.url);
      const result = await daemon.run(["send", "dev@ob79", "hello"], undefined, {
        json: false,
        env: { OPENRIG_URL: "" },
      });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expectHumanRefusal(result, `send single healthz ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it.each([200, 403])("send fan-out human mode prints guided /healthz HTTP %s refusal and stops", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status, body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL },
        "POST /api/transport/broadcast": { status: 200, body: { ok: true, results: [] } },
      },
    });
    try {
      await writeLocalDaemonState(daemon.home, daemon.url);
      const result = await daemon.run(["send", "--to", "a@ob79,b@ob79", "hello"], undefined, {
        json: false,
        env: { OPENRIG_URL: "" },
      });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expectHumanRefusal(result, `send fanout healthz ${String(status)}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("send single-seat and fan-out human mode refuse guided HTTP 200 API responses", async () => {
    const singleDaemon = await guidedRefusalDaemon({
      responses: {
        "POST /api/transport/send": { status: 200, body: { ...GUIDED_OK, outcome: "retained", messageId: "m-1", reason: "handed_to_pump" } },
      },
    });
    try {
      const result = await singleDaemon.run(["send", "dev@ob79", "hello"], undefined, { json: false });
      expect(singleDaemon.requests).toContain("POST /api/transport/send");
      expectHumanRefusal(result, "send single guided 200");
    } finally {
      await singleDaemon.close();
    }

    const fanDaemon = await guidedRefusalDaemon({
      responses: {
        "POST /api/transport/broadcast": { status: 200, body: { ...GUIDED_OK, results: [{ sessionName: "a@ob79", ok: true }] } },
      },
    });
    try {
      const result = await fanDaemon.run(["send", "--to", "a@ob79,b@ob79", "hello"], undefined, { json: false });
      expect(fanDaemon.requests).toContain("POST /api/transport/broadcast");
      expectHumanRefusal(result, "send fanout guided 200");
    } finally {
      await fanDaemon.close();
    }
  }, 20_000);
});

describe("workspaces-ob79.11: setup human verification refusal & mcp-server mapResult parity", () => {
  it.each([200, 307, 403, 503])("setup human mode prints guided refusal + what to do and exits 1 on /healthz HTTP %s", async (status) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": {
          status,
          body: status === 200 ? GUIDED_OK : GUIDED_REFUSAL,
          ...(status === 307 ? { headers: { location: "/redirected-setup" } } : {}),
        },
        "GET /redirected-setup": { status: 200, body: { ok: true } },
      },
    });
    try {
      vi.stubEnv("OPENRIG_URL", daemon.url);
      vi.stubEnv("OPENRIG_HOME", daemon.home);
      const out: string[] = [];
      const err: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => out.push(a.map(String).join(" ")));
      vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => err.push(a.map(String).join(" ")));
      const deps: SetupDeps = {
        platform: "linux",
        exec: (cmd: string) => {
          if (cmd === "hc --version") return `hc ${HC_TESTED_VERSION}`;
          if (cmd === "claude --version") return "claude 1.0.0";
          if (cmd === "codex --version") return "codex 1.0.0";
          if (cmd === "claude auth status") return JSON.stringify({ loggedIn: true });
          if (cmd === "codex login status") return "Logged in";
          return "";
        },
        exists: () => true,
        readFile: () => "{}",
        writeFile: () => { /* noop */ },
        mkdirp: () => { /* noop */ },
        readSeatProcesses: () => [],
      };
      const program = new Command();
      program.exitOverride();
      program.addCommand(setupCommand(deps));
      await program.parseAsync(["node", "rig", "setup"]);
      expect(daemon.requests).not.toContain("GET /redirected-setup");
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  });

  it.each([
    { label: "guided HTTP 200 without error field", status: 200, body: { ok: true, what_to_do: GUIDED_REFUSAL.what_to_do } },
    { label: "guided HTTP 307 + Location", status: 307, body: { what_to_do: GUIDED_REFUSAL.what_to_do }, headers: { location: "/redirected-mcp" } },
  ])("mcp-server mapResult flags $label as isError=true", async ({ status, body, headers }) => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/ps": { status, body, ...(headers ? { headers } : {}) },
        "GET /redirected-mcp": { status: 200, body: [] },
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpServer = createMcpServer(new DaemonClient(daemon.url));
    const mcpClient = new Client({ name: "ob79-11-test", version: "1.0.0" });
    try {
      await mcpServer.connect(serverTransport);
      await mcpClient.connect(clientTransport);
      const res = await mcpClient.callTool({ name: "rig_ps", arguments: {} });
      expect(daemon.requests).toEqual(["GET /api/ps"]);
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain(GUIDED_REFUSAL.what_to_do);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
      await daemon.close();
    }
  }, 20_000);
});
