// OPR.0.4.3.05 — `rig fork` verb tests. Proves the CLI composes the daemon
// fork composer, surfaces honest errors, reports the successor + kept image,
// and never prints a native resume id (kept daemon-local by the route).

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { Command } from "commander";
import { forkCommand } from "../src/commands/fork.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { must } from "./helpers/must.js";
import http from "node:http";
import { execFileSync } from "node:child_process";

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve(({ ok: true }))),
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

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const stdout: string[] = [], stderr: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stdout.push(line); };
  console.error = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); stderr.push(line); };
  try { await fn(); } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExitCode;
  return { logs, stdout, stderr, exitCode };
}

const OK = {
  ok: true,
  result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.forked", nodeId: "n2", status: "launched", sessionName: "forked@dst" }, warnings: [] },
};
const OK_KEEP = { ...OK, image: { id: "agent-image:kept:1", name: "kept", version: "1", pinned: true } };
const NO_TOKEN = { error: "resume_token_unavailable", message: "Could not discover a resume token ... No token was fabricated and no fresh seat was cold-started." };
const CONFLICT = { ok: false, code: "member_conflict", message: 'Member "dev.forked" already exists in rig "dst". Pick a different member id, or remove the existing seat first.' };

describe("rig fork", () => {
  let server: http.Server;
  let port: number;
  let capturedBody: Record<string, unknown> | null = null;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.includes("/agent-images/fork")) {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => { body += c; });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { member?: string; keepImage?: boolean };
          const requestedMember = parsed.member;
          capturedBody = parsed;
          if (requestedMember === "refused") {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" }));
          } else if (parsed.member === "notoken") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify(NO_TOKEN));
          } else if (parsed.member === "dupe") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify(CONFLICT));
          } else if (requestedMember === "ambiguous") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "image_ambiguous", message: "image_ambiguous: /fixture/user and /fixture/workspace" }));
          } else if (requestedMember === "launchfail") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, code: "fork_launch_failed", message: "Fork created seat dev.launchfail, but launch failed: fixture failure. The seat remains for inspection.", result: { node: { logicalId: "dev.launchfail", status: "failed", error: "fixture failure" } } }));
          } else if (requestedMember === "returned" || requestedMember === "thrown") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: requestedMember === "thrown" ? "fork_failed" : undefined,
              message: requestedMember === "thrown" ? "launch threw" : "launch failed", retainedSeat: `dev.${requestedMember}`,
              image: { id: "agent-image:kept:1", name: "kept", version: "1", pinned: true } }));
          } else if (parsed.keepImage) {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(OK_KEEP));
          } else {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(OK));
          }
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function runningDeps(): StatusDeps {
    return {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => p === STATE_FILE
          ? JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-07T00:00:00Z" })
          : null),
        fetch: vi.fn(() => Promise.resolve(({ ok: true }))),
      },
      clientFactory: (url) => new DaemonClient(url),
    };
  }

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(forkCommand(runningDeps()));
    return prog;
  }

  it.each([false, true])("fork preserves daemon refusal guidance (json=%s)", async json => {
    const { logs, stdout, stderr, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", "refused", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    if (json) { expect(JSON.parse(stdout.join("\n"))).toMatchObject({ ok: false, what_to_do: "Connect to the trusted tailnet first" }); expect(stderr.join("\n")).toContain("Connect to the trusted tailnet first"); }
    else expect(logs.join("\n")).toContain("Connect to the trusted tailnet first");
    expect(exitCode).toBe(1);
  });

  it("default fork posts the composer body and reports the one-shot successor", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", "forked"]);
    });
    expect(exitCode).toBeUndefined();
    expect(capturedBody).toMatchObject({ sourceSession: "dev-impl@src", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(must(capturedBody, "capturedBody")["keepImage"]).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("[OK] dev.forked");
    expect(out).toContain("forked@dst");
    expect(out).toContain("One-shot fork");
  });

  it("--task is sent as the composer body's task (workspaces-gy8r)", async () => {
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", "forked", "--task", "workspaces-gy8r"]);
    });
    expect(capturedBody).toMatchObject({ task: "workspaces-gy8r" });
  });

  it("--keep-image sends keepImage and reports the pinned image", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", "kept-fork", "--keep-image", "--image-name", "kept"]);
    });
    expect(capturedBody).toMatchObject({ keepImage: true, imageName: "kept" });
    const out = logs.join("\n");
    expect(out).toContain("Kept image: kept v1 (pinned, protected from prune)");
  });

  it("--json emits the raw response", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", "forked", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n")) as { ok: boolean; result: { node: { logicalId: string } } };
    expect(parsed.ok).toBe(true);
    expect(parsed.result.node.logicalId).toBe("dev.forked");
  });

  it("no-resume-token → exit 1 with the honest (no-fabrication) message", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", "notoken"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toMatch(/fabricated/i);
  });

  it("member_conflict → exit 1 with the honest conflict message", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", "dupe"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("already exists");
  });

  it.each(["ambiguous", "launchfail"])("reports %s failures in text and JSON", async (member) => {
    const args = ["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", member];
    const text = await captureLogs(async () => { await makeCmd().parseAsync(args); });
    const json = await captureLogs(async () => { await makeCmd().parseAsync([...args, "--json"]); });
    expect(text.exitCode).toBe(1);
    expect(json.exitCode).toBe(1);
    expect(text.logs.join("\n")).toContain(member === "ambiguous" ? "image_ambiguous" : "seat remains for inspection");
    if (member === "ambiguous") {
      expect(text.logs.join("\n")).toContain("/fixture/user");
      expect(text.logs.join("\n")).toContain("/fixture/workspace");
    }
    const parsed: unknown = JSON.parse(json.logs.join("\n"));
    expect(parsed).toMatchObject({ ok: false });
  });

  it.each(["returned", "thrown"])("reports the retained seat and image after a %s launch failure", async (member) => {
    const args = ["node", "rig", "fork", "dev-impl@src", "--rig", "dst-rig", "--pod", "dev", "--member", member];
    const text = await captureLogs(async () => { await makeCmd().parseAsync(args); });
    expect(text.exitCode).toBe(1);
    const output = text.logs.join("\n");
    expect(output).toContain(`dev.${member}`);
    expect(output).toContain("kept v1");
    expect(output).toContain("rig remove");
    const command = text.logs.find((line) => line.trimStart().startsWith("rig remove "))?.trim();
    expect(command).toBeDefined();
    if (!command) throw new Error("cleanup command was not printed");
    const argv = execFileSync("/bin/sh", ["-c", `rig() { printf '%s\\n' "$@"; }\n${command}`], { encoding: "utf8" }).trim().split("\n");
    expect(argv).toEqual(["remove", "dst-rig", `dev.${member}`]);
  });

  it("requires --rig, --pod, --member", async () => {
    let threw = false;
    await captureLogs(async () => {
      try {
        await makeCmd().parseAsync(["node", "rig", "fork", "dev-impl@src"]);
      } catch { threw = true; }
    });
    expect(threw).toBe(true); // commander exitOverride throws on missing required options
  });
});
