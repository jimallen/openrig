import { describe, expect, it } from "vitest";
import { codexAuthAttentionCheck, fetchCodexStartupNodes, productionDoctorDeps, runDoctorChecks, type DoctorDeps } from "../src/commands/doctor.js";
import { stubConfigStore } from "./helpers/stub-config-store.js";

describe("doctor Codex startup refresh refusal", () => {
  it("production doctor reads Codex startup failures from its home daemon", async () => {
    const calls: string[] = [];
    const fetchRoute = (url: string) => {
      calls.push(url);
      const body = url.endsWith("/api/rigs") ? [{ id: "rig-1" }]
        : [{ canonicalSessionName: "failed@rig", runtime: "codex", startupStatus: "attention_required", latestError: "refresh failed" }];
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    };
    const make = (base: string | null) => productionDoctorDeps({}, () => Promise.resolve([]), () => Promise.resolve(null), {
      homeDaemonBase: () => base,
      homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
      ownerProbe: () => Promise.resolve(),
    }, fetchRoute);
    const read = make("http://127.0.0.1:7433").fetchCodexStartupNodes;
    if (!read) throw new Error("production doctor lacks the Codex startup reader");
    expect(await read()).toEqual([{ sessionName: "failed@rig", runtime: "codex", startupStatus: "attention_required", latestError: "refresh failed" }]);
    expect(calls).toEqual(["http://127.0.0.1:7433/api/rigs", "http://127.0.0.1:7433/api/rigs/rig-1/nodes"]);
    const withoutDaemon = make(null).fetchCodexStartupNodes;
    if (!withoutDaemon) throw new Error("production doctor lacks the Codex startup reader");
    expect(await withoutDaemon()).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it("reports only a current attention state and names recovery without echoing raw pane text", () => {
    const row = codexAuthAttentionCheck([
      { sessionName: "failed@rig", runtime: "codex", startupStatus: "attention_required", latestError: "Codex could not refresh the stored access token. secret-like diagnostic" },
      { sessionName: "healthy@rig", runtime: "codex", startupStatus: "ready", latestError: "Codex could not refresh the stored access token" },
      { sessionName: "other@rig", runtime: "claude-code", startupStatus: "attention_required", latestError: "Codex could not refresh the stored access token" },
      { sessionName: "raw@rig", runtime: "codex", startupStatus: "attention_required", latestError: "Your access token could not be refreshed without a classified startup result" },
    ]);
    expect(row.status).toBe("fail");
    expect(row.message).toContain("failed@rig");
    expect(row.message).not.toContain("healthy@rig");
    expect(row.message).not.toContain("other@rig");
    expect(row.message).not.toContain("raw@rig");
    expect(JSON.stringify(row)).not.toContain("secret-like diagnostic");
    expect(row.fix).toContain("codex login");
  });

  it("does not report a healthy seat or an unavailable inventory as a checked success", () => {
    expect(codexAuthAttentionCheck([{ sessionName: "ready@rig", runtime: "codex", startupStatus: "ready", latestError: null }]).status).toBe("pass");
    expect(codexAuthAttentionCheck(null).status).toBe("skipped");
  });

  it("includes the startup refusal check in the doctor run when the live reader is supplied", async () => {
    const deps: DoctorDeps = {
      exists: () => true,
      baseDir: "/install/cli/dist",
      readFile: () => null,
      exec: (command) => command === "hc --version" ? "hc 0.1.16\n" : "",
      checkPort: () => Promise.resolve(true),
      configStore: stubConfigStore({ daemon: { port: 7433, host: "127.0.0.1" }, db: { path: "/tmp/openrig/doctor.sqlite" }, transcripts: { enabled: true, path: "/tmp/openrig/transcripts", lines: 1000, pollIntervalSeconds: 2 } }),
      readSeatProcesses: () => [],
      probeNativeSqlite: () => ({ ok: true }),
      readHcHello: () => Promise.resolve({ kind: "no_core", detail: "test" }),
      fetchCodexStartupNodes: () => Promise.resolve([{ sessionName: "failed@rig", runtime: "codex", startupStatus: "attention_required", latestError: "Codex could not refresh the stored access token" }]),
    };
    const result = runDoctorChecks(deps, []);
    const rows = await Promise.all(result.asyncChecks);
    expect(rows.find((row) => row.name === "codex_startup_auth_refusal")).toMatchObject({ status: "fail" });
  });

  it("reads rig node projections only after owner verification and treats malformed data as unknown", async () => {
    const calls: string[] = [];
    const fetchRoute = (url: string) => {
      calls.push(url);
      const body = url.endsWith("/api/rigs") ? [{ id: "rig-1" }]
        : [{ canonicalSessionName: "failed@rig", runtime: "codex", startupStatus: "attention_required", latestError: "Codex could not refresh the stored access token" }];
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    };
    expect(await fetchCodexStartupNodes("http://localhost:7433", () => Promise.resolve(false), fetchRoute)).toBeNull();
    expect(calls).toEqual([]);
    const rows = await fetchCodexStartupNodes("http://localhost:7433", () => Promise.resolve(true), fetchRoute);
    expect(rows).toEqual([{ sessionName: "failed@rig", runtime: "codex", startupStatus: "attention_required", latestError: "Codex could not refresh the stored access token" }]);
    expect(calls).toEqual(["http://localhost:7433/api/rigs", "http://localhost:7433/api/rigs/rig-1/nodes"]);
    expect(await fetchCodexStartupNodes("http://localhost:7433", () => Promise.resolve(true), () => Promise.resolve({ ok: true, json: () => Promise.resolve({ bad: true }) }))).toBeNull();
    expect(await fetchCodexStartupNodes("http://localhost:7433", () => Promise.reject(new Error("owner probe unavailable")), fetchRoute)).toBeNull();
  });
});
