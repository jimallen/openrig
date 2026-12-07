import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

const SAMPLE_RIG = {
  rigId: "rig-1",
  name: "rig-1",
  rigName: "rig-1",
  nodeCount: 1,
  runningCount: 1,
  status: "running",
  uptime: "1m",
  latestSnapshot: null,
};

const SAMPLE_RIG_GOOD = {
  ...SAMPLE_RIG,
  rigId: "rig-good",
  name: "rig-good",
  rigName: "rig-good",
};

const SAMPLE_NODE = {
  rigId: "rig-1",
  rigName: "rig-1",
  logicalId: "dev.impl",
  podId: "pod-1",
  podNamespace: "dev",
  canonicalSessionName: "dev-impl@rig-1",
  sessionStatus: "running",
  lifecycleState: "running",
};

const SAMPLE_NODE_GOOD = {
  ...SAMPLE_NODE,
  rigId: "rig-good",
  rigName: "rig-good",
  logicalId: "dev.ok",
  canonicalSessionName: "dev-ok@rig-good",
};

const SAMPLE_RESOURCES = {
  sampledAt: "2026-12-07T14:00:00Z",
  cpuCount: 8,
  runningSeats: 2,
  loadAverage: [1.0, 0.8, 0.5],
  loadPerCpu: [0.125, 0.1, 0.0625],
  capture: {
    rotatingSeats: 2,
    idleSeats: 0,
    captures: 10,
    failures: 0,
    capturedBytes: 1024,
    captureDurationMs: 12.5,
    activeIntervalMs: 2000,
    lines: 500,
    maxIdleIntervalMs: 6000,
  },
};

function expectedExitFor(status: number): number {
  return status === 503 ? 2 : 1;
}

function refusalAnswer(status: number): Answer {
  const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
  return status === 307
    ? { status, body, headers: { location: "http://127.0.0.1/redirected" } }
    : { status, body };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSingleJsonRefusal(stdout: string, stderr: string, exit: number | null, status: number): Record<string, unknown> {
  expect(exit).toBe(expectedExitFor(status));
  const parsed: unknown = JSON.parse(stdout);
  expect(isRecord(parsed)).toBe(true);
  expect(parsed).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
  expect(stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
  return isRecord(parsed) ? parsed : {};
}

async function writeHostsYaml(home: string, hosts: Array<{ id: string; url: string }>): Promise<void> {
  const lines = ["hosts:"];
  for (const h of hosts) {
    lines.push(`  - id: ${h.id}`);
    lines.push("    transport: http");
    lines.push(`    url: ${h.url}`);
  }
  await writeFile(join(home, "hosts.yaml"), `${lines.join("\n")}\n`, "utf8");
}

describe("ob79.2 F1: rig ps --json guided refusal contract", () => {
  it("ps, ps --nodes, ps --resources emit one JSON refusal document on stdout + hint on stderr for guided 200/307/403/503 and keep unguided 200 & human mode unchanged", async () => {
    const cases: Array<{ args: string[]; target: string; responses?: Record<string, Answer> }> = [
      { args: ["ps"], target: "GET /api/ps?includeArchived=true" },
      { args: ["ps", "--nodes", "-A"], target: "GET /api/ps" },
      {
        args: ["ps", "--nodes", "-A"],
        target: "GET /api/rigs/rig-1/nodes",
        responses: { "GET /api/ps": { status: 200, body: [SAMPLE_RIG] } },
      },
      { args: ["ps", "--resources"], target: "GET /api/ps/resources" },
    ];

    for (const c of cases) {
      for (const status of [200, 307, 403, 503]) {
        const daemon = await guidedRefusalDaemon({ responses: { ...c.responses, [c.target]: refusalAnswer(status) } });
        try {
          const result = await daemon.run(c.args);
          expect(daemon.requests).toContain(c.target);
          expect(daemon.requests.at(-1)).toBe(c.target);
          assertSingleJsonRefusal(result.stdout, result.stderr, result.exit, status);
        } finally {
          await daemon.close();
        }
      }
    }

    // Unguided 200 controls keep bare-array / bare-object JSON back-compat (OB79-INV-2).
    const okDaemon = await guidedRefusalDaemon({
      responses: {
        "GET /api/ps?includeArchived=true": { status: 200, body: [SAMPLE_RIG] },
        "GET /api/ps": { status: 200, body: [SAMPLE_RIG] },
        "GET /api/rigs/rig-1/nodes": { status: 200, body: [SAMPLE_NODE] },
        "GET /api/ps/resources": { status: 200, body: SAMPLE_RESOURCES },
      },
    });
    try {
      const psOk = await okDaemon.run(["ps"]);
      expect(psOk.exit).toBe(0);
      expect(Array.isArray(JSON.parse(psOk.stdout))).toBe(true);
      expect(psOk.stderr).not.toContain("what to do:");

      const nodesOk = await okDaemon.run(["ps", "--nodes", "-A"]);
      expect(nodesOk.exit).toBe(0);
      expect(Array.isArray(JSON.parse(nodesOk.stdout))).toBe(true);
      expect(nodesOk.stderr).not.toContain("what to do:");

      const resOk = await okDaemon.run(["ps", "--resources"]);
      expect(resOk.exit).toBe(0);
      expect(JSON.parse(resOk.stdout)).toMatchObject({ cpuCount: 8, runningSeats: 2 });
      expect(resOk.stderr).not.toContain("what to do:");
    } finally {
      await okDaemon.close();
    }

    // Human mode (--json omitted) never prints a JSON refusal document to stdout (OB79-INV-2).
    for (const c of [
      { args: ["ps"], target: "GET /api/ps?includeArchived=true" },
      { args: ["ps", "--nodes", "-A"], target: "GET /api/ps" },
      { args: ["ps", "--resources"], target: "GET /api/ps/resources" },
    ]) {
      const humanDaemon = await guidedRefusalDaemon({ responses: { [c.target]: refusalAnswer(403) } });
      try {
        const result = await humanDaemon.run(c.args, undefined, { json: false });
        expect(result.exit).toBe(2);
        expect(result.stdout.trim()).toBe("");
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await humanDaemon.close();
      }
    }
  }, 60_000);

  it.each([
    { name: "ps --summary", args: ["ps", "--summary"], target: "GET /api/ps?includeArchived=true" },
    { name: "ps --limit 5", args: ["ps", "--limit", "5"], target: "GET /api/ps?includeArchived=true" },
    { name: "ps --fields rigId,name", args: ["ps", "--fields", "rigId,name"], target: "GET /api/ps?includeArchived=true" },
    { name: "ps --nodes -A --summary", args: ["ps", "--nodes", "-A", "--summary"], target: "GET /api/ps" },
    { name: "ps --nodes -A --limit 5", args: ["ps", "--nodes", "-A", "--limit", "5"], target: "GET /api/ps" },
  ].flatMap((row) => [200, 201, 307, 403, 503].map((status) => ({ ...row, status }))))(
    "local $name emits one JSON refusal document on guided HTTP $status before shaping/formatting",
    async ({ args, target, status }) => {
      const daemon = await guidedRefusalDaemon({ responses: { [target]: refusalAnswer(status) } });
      try {
        const result = await daemon.run(args);
        expect(daemon.requests).toContain(target);
        assertSingleJsonRefusal(result.stdout, result.stderr, result.exit, status);
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it.each([200, 307, 403, 503])(
    "ps --nodes -A --json preserves already-fetched entries in the refusal document when a later rig returns guided HTTP %s",
    async (status) => {
      const daemon = await guidedRefusalDaemon({
        responses: {
          "GET /api/ps": { status: 200, body: [SAMPLE_RIG_GOOD, SAMPLE_RIG] },
          "GET /api/rigs/rig-good/nodes": { status: 200, body: [SAMPLE_NODE_GOOD] },
          "GET /api/rigs/rig-1/nodes": refusalAnswer(status),
        },
      });
      try {
        const result = await daemon.run(["ps", "--nodes", "-A"]);
        const doc = assertSingleJsonRefusal(result.stdout, result.stderr, result.exit, status);
        expect(doc["entries"]).toEqual([expect.objectContaining({ logicalId: "dev.ok" })]);
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it.each([
    { name: "--host ps", args: ["ps", "--host", "far"], target: "GET /api/ps" },
    { name: "--host ps --nodes -A (rig list)", args: ["ps", "--host", "far", "--nodes", "-A"], target: "GET /api/ps" },
    {
      name: "--host ps --nodes -A (rig nodes)",
      args: ["ps", "--host", "far", "--nodes", "-A"],
      target: "GET /api/rigs/rig-1/nodes",
      responses: { "GET /api/ps": { status: 200, body: [SAMPLE_RIG] } },
    },
    { name: "--host ps --resources", args: ["ps", "--host", "far", "--resources"], target: "GET /api/ps/resources" },
  ].flatMap((row) => [200, 307, 403, 503].map((status) => ({ ...row, status }))))(
    "remote $name --json emits one JSON refusal document on guided HTTP $status",
    async ({ args, target, responses, status }) => {
      const remote = await guidedRefusalDaemon({ responses: { ...responses, [target]: refusalAnswer(status) } });
      const local = await guidedRefusalDaemon();
      try {
        await writeHostsYaml(local.home, [{ id: "far", url: remote.url }]);
        const result = await local.run(args);
        expect(remote.requests).toContain(target);
        assertSingleJsonRefusal(result.stdout, result.stderr, result.exit, status);
      } finally {
        await remote.close();
        await local.close();
      }
    },
    20_000,
  );

  it.each([
    { name: "--host ps (human)", args: ["ps", "--host", "far"], target: "GET /api/ps", expectedExit: 1 },
    { name: "--host ps --resources (human)", args: ["ps", "--host", "far", "--resources"], target: "GET /api/ps/resources", expectedExit: 1 },
  ])(
    "remote $name keeps human-mode refusal on stderr with empty stdout",
    async ({ args, target, expectedExit }) => {
      const remote = await guidedRefusalDaemon({ responses: { [target]: refusalAnswer(403) } });
      const local = await guidedRefusalDaemon();
      try {
        await writeHostsYaml(local.home, [{ id: "far", url: remote.url }]);
        const result = await local.run(args, undefined, { json: false });
        expect(result.exit).toBe(expectedExit);
        expect(result.stdout.trim()).toBe("");
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await remote.close();
        await local.close();
      }
    },
    20_000,
  );

  const fanOutRows: Array<{
    mode: "rigs" | "nodes";
    args: string[];
    failTarget: string;
    failPrefix?: Record<string, Answer>;
    okResponses: Record<string, Answer>;
  }> = [
    { mode: "rigs", args: ["ps", "--all-hosts"], failTarget: "GET /api/ps", okResponses: { "GET /api/ps": { status: 200, body: [SAMPLE_RIG_GOOD] } } },
    {
      mode: "nodes",
      args: ["ps", "--all-hosts", "--nodes", "-A"],
      failTarget: "GET /api/rigs/rig-1/nodes",
      failPrefix: { "GET /api/ps": { status: 200, body: [SAMPLE_RIG] } },
      okResponses: {
        "GET /api/ps": { status: 200, body: [SAMPLE_RIG_GOOD] },
        "GET /api/rigs/rig-good/nodes": { status: 200, body: [SAMPLE_NODE_GOOD] },
      },
    },
  ];

  it.each(fanOutRows.flatMap((row) => [200, 307, 403, 503].map((status) => ({ ...row, status }))))(
    "OB79-INV-4: --all-hosts --json ($mode) preserves healthy host items and surfaces guided HTTP $status refusal with what_to_do",
    async ({ mode, args, failTarget, failPrefix, okResponses, status }) => {
      const okHost = await guidedRefusalDaemon({ responses: okResponses });
      const badHost = await guidedRefusalDaemon({ responses: { ...failPrefix, [failTarget]: refusalAnswer(status) } });
      const local = await guidedRefusalDaemon();
      try {
        await writeHostsYaml(local.home, [
          { id: "ok-host", url: okHost.url },
          { id: "bad-host", url: badHost.url },
        ]);
        const result = await local.run(args);
        expect(result.exit).toBe(3);
        const parsed: unknown = JSON.parse(result.stdout);
        expect(isRecord(parsed)).toBe(true);
        const items: unknown[] = isRecord(parsed) && Array.isArray(parsed["items"]) ? parsed["items"] : [];
        const hosts: unknown[] = isRecord(parsed) && Array.isArray(parsed["hosts"]) ? parsed["hosts"] : [];
        expect(items.length).toBe(1);
        expect(items[0]).toMatchObject(
          mode === "nodes" ? { hostId: "ok-host", canonicalSessionName: "dev-ok@rig-good" } : { hostId: "ok-host", rigId: "rig-good" },
        );
        const okEntry = hosts.find((h) => isRecord(h) && h["hostId"] === "ok-host");
        const badEntry = hosts.find((h) => isRecord(h) && h["hostId"] === "bad-host");
        expect(okEntry).toMatchObject({ hostId: "ok-host", status: "ok" });
        expect(isRecord(badEntry)).toBe(true);
        if (isRecord(badEntry)) {
          expect(badEntry["status"]).not.toBe("ok");
          expect(String(badEntry["error"])).toContain(GUIDED_REFUSAL.what_to_do);
        }
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await okHost.close();
        await badHost.close();
        await local.close();
      }
    },
    20_000,
  );
});
