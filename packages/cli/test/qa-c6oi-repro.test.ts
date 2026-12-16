import { expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { Command } from "commander";
import { requirementsCommand } from "../src/commands/requirements.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "../../daemon/test/helpers/test-app.js";
import { pack } from "../../daemon/test/helpers/bundle-io.js";
import { computeIntegrity } from "../../daemon/src/domain/bundle/bundle-integrity.js";

it("workspaces-c6oi: requirements plans a rigbundle and judges its minimum CLI version", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qa-c6oi-"));
  const db = createFullTestDb();
  const priorExit = process.exitCode;
  try {
    vi.stubEnv("OPENRIG_HOME", path.join(root, "home"));
    const stage = path.join(root, "stage"); fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, "rig.yaml"), stringify({ version: "0.2", name: "fixture", pods: [{ id: "crew", label: "Crew", members: [{ id: "a", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }], edges: [] }] }));
    const integrity = computeIntegrity(stage, { readFile: p => fs.readFileSync(p, "utf8"), readFileBuffer: p => fs.readFileSync(p), writeFile: (p, c) => { fs.writeFileSync(p, c); }, exists: fs.existsSync, walkFiles: () => ["rig.yaml"] });
    fs.writeFileSync(path.join(stage, "bundle.yaml"), stringify({ schema_version: 2, name: "fixture", version: "1.0.0", created_at: "2026-10-01T00:00:00Z", rig_spec: "rig.yaml", agents: [], integrity, compatibility: { min_cli_version: "999.0.0" } }));
    const archive = path.join(root, "fixture.rigbundle"); await pack(stage, archive);
    const tmux = mockTmuxAdapter(); tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
    const disk = { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") };
    const { app } = createTestApp(db, { tmux, podInstantiatorFsOps: disk, upRouterFsOps: { ...disk, readHead: (p, n) => fs.readFileSync(p).subarray(0, n) } });
    const control = await app.request("/api/bootstrap/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: archive, sourceKind: "rig_bundle", cliVersion: "0.1.0" }) });
    expect(control.status).toBe(400);
    expect(await control.text()).toContain("cli_version_mismatch");
    let requestBody: Record<string, unknown> | undefined;
    const post = vi.fn(async (url: string, body: Record<string, unknown>) => {
      requestBody = body;
      const response = await app.request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data: unknown = await response.json();
      return { status: response.status, data };
    });
    const deps: StatusDeps = { lifecycleDeps: { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")), spawn: vi.fn(), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(), readFile: p => p === STATE_FILE ? JSON.stringify({ pid: 1, port: 7433, db: "test.sqlite", startedAt: "2026-09-30T00:00:00Z" }) : null, writeFile: vi.fn(), removeFile: vi.fn(), exists: p => p === STATE_FILE, mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true) }, clientFactory: () => asDaemonClient({ post }) };
    const output: string[] = []; vi.spyOn(console, "log").mockImplementation((...args) => output.push(args.join(" ")));
    process.exitCode = undefined;
    const program = new Command().exitOverride(); program.addCommand(requirementsCommand(deps));
    await program.parseAsync(["node", "rig", "requirements", archive, "--json"]);
    expect(post).toHaveBeenCalledOnce();
    expect(requestBody?.["sourceRef"]).toBe(archive);
    expect(output.join(""), `request: ${JSON.stringify(requestBody)}; actual response: ${output.join("")}`).toContain("cli_version_mismatch");
  } finally { process.exitCode = priorExit; vi.restoreAllMocks(); vi.unstubAllEnvs(); db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
