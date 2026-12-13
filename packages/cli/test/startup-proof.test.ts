import { must } from "./helpers/must.js";
import { fakeCredentialProtection } from "../../daemon/test/helpers/xow7-protection.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { startupProofCommand, resolveStartupProofEndpoint, submitStartupProof } from "../src/commands/startup-proof.js";

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; errors: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExit;
  return { logs, errors, exitCode };
}

const ENDPOINT_JSON = JSON.stringify({ baseUrl: "http://127.0.0.1:17433", token: "tok-file" });

describe("rig startup-proof", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("keeps URL userinfo out of failed startup proof text", async () => {
    const raw = "https://alice:synthetic-secret@host.invalid:7433";
    const result = await submitStartupProof({ challengeId: "challenge-1", answer: "answer-1" }, {
      env: { OPENRIG_URL: raw, OPENRIG_NODE_ID: "node-1", OPENRIG_RUNTIME: "codex" },
      fetchImpl: () => Promise.reject(new Error(`failed at ${raw}/api/activity/hooks`)),
      protection: fakeCredentialProtection,
    }).then(() => null, (error: unknown) => error as Error);
    expect(result?.message).toContain("host.invalid:7433");
    expect(result?.message).not.toContain("synthetic-secret");
  });

  // workspaces-06u5 (decision D3): the activity hook token is deleted. The endpoint file still names where the proof goes; a token an
  // older daemon wrote into it is ignored, and the proof carries no Authorization.
  it("resolves the endpoint from the activity endpoint file, and ignores a token an older daemon left in it", () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-startup-proof-"));
    try {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "activity-endpoint.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:17433", token: "tok-file" }), { mode: 0o600 });
      expect(resolveStartupProofEndpoint({ env: { OPENRIG_HOME: root } })).toEqual({ baseUrl: "http://127.0.0.1:17433" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // workspaces-o9o.151: the file's baseUrl decides where the proof goes, so it is taken only from a plain file of ours with no
  // group/other bits (the daemon's credential rule). Since workspaces-06u5 the rows read the endpoint (its port), not a token.
  it.each([
    ["others can read it", (p: string) => { writeFileSync(p, ENDPOINT_JSON); chmodSync(p, 0o644); }],
    ["the group can read it", (p: string) => { writeFileSync(p, ENDPOINT_JSON); chmodSync(p, 0o640); }],
    ["it is a symlink to a 0600 file", (p: string) => { writeFileSync(p + ".real", ENDPOINT_JSON, { mode: 0o600 }); symlinkSync(p + ".real", p); }],
  ])("ignores the activity endpoint file when %s", (_name, make) => {
    const root = mkdtempSync(join(tmpdir(), "openrig-startup-proof-"));
    try {
      make(join(root, "activity-endpoint.json"));
      expect(JSON.stringify(resolveStartupProofEndpoint({ env: { OPENRIG_HOME: root } }))).not.toContain("17433");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("posts startup_proof to the activity hook with no Authorization, a leftover hook token ignored (workspaces-06u5, D3)", async () => {
    const fetchImpl = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(() => Promise.resolve(new Response(JSON.stringify({
      ok: true,
      oriented: "verified",
      nodeId: "node-1",
      challengeId: "challenge-1",
    }), { status: 200, headers: { "content-type": "application/json" } })));

    const result = await submitStartupProof(
      { challengeId: "challenge-1", answer: "answer-1" },
      {
        fetchImpl, protection: fakeCredentialProtection,
        env: {
          OPENRIG_URL: "http://127.0.0.1:7433",
          OPENRIG_ACTIVITY_HOOK_TOKEN: "tok-env",
          OPENRIG_SESSION_NAME: "dev-qa@test-rig",
          OPENRIG_NODE_ID: "node-1",
          OPENRIG_RUNTIME: "codex",
        },
      },
    );

    expect(result).toMatchObject({ ok: true, oriented: "verified", nodeId: "node-1" });
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:7433/api/activity/hooks", expect.objectContaining({
      method: "POST",
    }));
    const init = must(must(fetchImpl.mock.calls[0], "fetch call")[1], "request options");
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    if (typeof init.body !== "string") throw new Error("Expected JSON request body");
    const body: unknown = JSON.parse(init.body);
    expect(body).toMatchObject({
      eventFamily: "startup_proof",
      sessionName: "dev-qa@test-rig",
      nodeId: "node-1",
      runtime: "codex",
      challengeId: "challenge-1",
      answer: "answer-1",
    });
  });

  it("CLI submit prints verified result without exposing the bearer token", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify({
      ok: true,
      oriented: "verified",
      nodeId: "node-1",
      challengeId: "challenge-1",
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const program = new Command();
    program.exitOverride();
    program.addCommand(startupProofCommand({
      fetchImpl, protection: fakeCredentialProtection,
      env: {
        OPENRIG_URL: "http://127.0.0.1:7433",
        OPENRIG_ACTIVITY_HOOK_TOKEN: "tok-secret",
        OPENRIG_NODE_ID: "node-1",
        OPENRIG_RUNTIME: "claude-code",
      },
    }));

    const { logs, exitCode } = await captureLogs(async () => {
      await program.parseAsync(["node", "rig", "startup-proof", "submit", "--challenge-id", "challenge-1", "--answer", "answer-1"]);
    });

    const output = logs.join("\n");
    expect(exitCode).toBeUndefined();
    expect(output).toContain("startup_proof: verified");
    expect(output).toContain("node_id: node-1");
    expect(output).not.toContain("tok-secret");
  });
});
