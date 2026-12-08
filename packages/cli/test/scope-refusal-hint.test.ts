import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: () => Promise.resolve({ state: "running", healthy: true, pid: 1234, port: 7433 }), getDaemonUrl: () => "http://localhost:7433" };
});
const posted: string[] = [];
let refusalStatus = 403;
vi.mock("../src/client.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/client.js");
  return { ...actual, DaemonClient: class {
    post(path: string) { posted.push(path); return Promise.resolve({ status: refusalStatus, data: { error: "refused", what_to_do: "Connect before approving scope." } }); }
  } };
});
const { scopeCommand } = await import("../src/commands/scope.js");

describe("scope approval refusal guidance", () => {
  it.each([200, 403, 401, 302, 503].flatMap(code => [false, true].map(json => ({ code, json }))))("keeps guidance (status=$code json=$json)", async ({ code, json }) => {
    const home = mkdtempSync(join(tmpdir(), "openrig-qa-scope-refusal-"));
    const mission = join(home, "work", "missions", "release-0.5.0"); mkdirSync(mission, { recursive: true });
    writeFileSync(join(mission, "SPEC.md"), "---\nid: OPR.0.5.0\n---\n# release-0.5.0\n");
    const out: string[] = [], err: string[] = [];
    const consoleErr = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(" ")); });
    let exitCode = 0;
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true; });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => { exitCode = Number(code ?? 0); throw new Error("fixture exit"); });
    const oldSeat = process.env["OPENRIG_SESSION_NAME"]; process.env["OPENRIG_SESSION_NAME"] = "test-seat";
    const oldExitCode = process.exitCode; process.exitCode = undefined;
    refusalStatus = code; posted.length = 0;
    try {
      const program = new Command(); program.addCommand(scopeCommand()); program.exitOverride();
      try { await program.parseAsync(["node", "rig", "scope", "--workspace", join(home, "work"), "mission", "approve", "release-0.5.0", "--scope", "delivery", ...(json ? ["--json"] : [])]); } catch (error) { if ((error as Error).message !== "fixture exit") throw error; }
      expect(posted, `stdout=${out.join("")} stderr=${err.join("")}`).toEqual(["/api/scope/approve"]);
      expect(exitCode || process.exitCode).toBe(code >= 500 ? 2 : 1);
      if (json && out.length) expect(JSON.parse(out.join("")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before approving scope." });
      expect([...out, ...err].join("\n")).toContain("Connect before approving scope.");
    } finally { consoleErr.mockRestore(); outSpy.mockRestore(); errSpy.mockRestore(); exitSpy.mockRestore(); process.exitCode = oldExitCode; if (oldSeat === undefined) delete process.env["OPENRIG_SESSION_NAME"]; else process.env["OPENRIG_SESSION_NAME"] = oldSeat; rmSync(home, { recursive: true, force: true }); }
  });
});
