import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import type { StatusDeps } from "../src/commands/status.js";
import type { RemoteHostDeps } from "../src/remote-host-ops.js";
import { downCommand } from "../src/commands/down.js";
import { inferRigFromFolder } from "../src/rig-folder.js";
import { resolveRemoteRigId } from "../src/remote-host-ops.js";

vi.mock("../src/local-origin.js", () => ({ readLocalOrigin: () => undefined }));

const hint = "Use the distinctive refusal recovery route.";
const refusal = { error: "outside_tailnet", message: "Peer trust refused the request.", what_to_do: hint };
type Site = "summary" | "nodes" | "remote";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function fixture(site: Site, body: unknown = refusal) {
  const calls: string[] = [];
  const lifecycleDeps: LifecycleDeps = {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected health probe")),
    spawn: () => { throw new Error("must not spawn a daemon"); },
    fetch: () => Promise.resolve({ ok: true }), kill: () => true,
    readFile: (path) => path === STATE_FILE ? JSON.stringify({ pid: 1, port: 1, db: "test.sqlite", startedAt: "2026-01-01T00:00:00Z" }) : null,
    writeFile: () => { /* noop */ }, removeFile: () => { /* noop */ }, exists: (path) => path === STATE_FILE,
    mkdirp: () => { /* noop */ }, openForAppend: () => 3, isProcessAlive: () => true,
  };
  const get = (path: string) => {
    calls.push(`GET ${path}`);
    if ((site === "summary" && path.startsWith("/api/rigs/summary")) ||
        (site === "nodes" && path === "/api/rigs/rig-id/nodes") ||
        (site === "remote" && path === "/api/ps?includeArchived=true")) return Promise.resolve({ status: 403, data: body });
    if (path.startsWith("/api/rigs/summary")) return Promise.resolve({ status: 200, data: [{ id: "rig-id", name: "project" }] });
    return Promise.resolve({ status: 200, data: [] });
  };
  const client = asDaemonClient({ get, post: (path: string) => { calls.push(`POST ${path}`); return Promise.resolve({ status: 200, data: { ok: true } }); } });
  const deps: StatusDeps & Pick<RemoteHostDeps, "hostRegistryLoader"> = { lifecycleDeps, clientFactory: () => client,
    hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "fixture", transport: "http", url: "http://127.0.0.1:1" }] } }) };
  return { calls, deps };
}

describe("rig down preserves the resolver's peer-trust refusal", () => {
  it("keeps the existing folder error shape when there is no refusal hint", async () => {
    const client = asDaemonClient({ get: () => Promise.resolve({ status: 500, data: { error: "unavailable" } }) });
    await expect(inferRigFromFolder(client, "/")).resolves.toEqual({ kind: "unavailable", error: "the rig list could not be read (HTTP 500)" });
  });
  it("keeps the existing remote error shape when there is no refusal hint", async () => {
    const { deps } = fixture("remote", { error: "unavailable" });
    await expect(resolveRemoteRigId("fixture", "test", deps)).resolves.toEqual({ ok: false, error: "cannot resolve rig on host fixture: HTTP 403" });
  });
  it.each((["summary", "nodes", "remote"] as const).flatMap((site) => [false, true].map((json) => ({ site, json }))))("$site with json=$json reports the hint and does not tear down", async ({ site, json }) => {
      vi.stubEnv("OPENRIG_HOME", fileURLToPath(new URL("../.yrq3-private-home", import.meta.url)));
      vi.stubEnv("OPENRIG_HOST_SELECTED", "local");
      const { calls, deps } = fixture(site);
      const output: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { output.push(args.join(" ")); });
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { output.push(args.join(" ")); });
      const previousExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const program = new Command();
        program.exitOverride();
        program.addCommand(downCommand(deps, () => "/"));
        await program.parseAsync(["node", "rig", "down", ...(site === "remote" ? ["test", "--host", "fixture"] : []), ...(json ? ["--json"] : [])]);
        expect(output.join("\n")).toContain(hint);
        expect(process.exitCode).not.toBeUndefined();
        expect(calls.some((call) => call.startsWith("POST "))).toBe(false);
      } finally { process.exitCode = previousExit; }
    });
  it.each(["summary", "nodes", "remote"] as const)("%s refusal writes exactly one JSON document to stdout", async (site) => {
    vi.stubEnv("OPENRIG_HOME", fileURLToPath(new URL("../.yrq3-private-home", import.meta.url)));
    vi.stubEnv("OPENRIG_HOST_SELECTED", "local");
    const { calls, deps } = fixture(site);
    let stdout = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    });
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { process.stdout.write(format(...args) + "\n"); });
    const stderr: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.join(" ")); });
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    try {
      const program = new Command();
      program.exitOverride();
      program.addCommand(downCommand(deps, () => "/"));
      await program.parseAsync(["node", "rig", "down", ...(site === "remote" ? ["test", "--host", "fixture"] : []), "--json"]);
      expect(calls.some((call) => call.startsWith("POST "))).toBe(false);
      expect(process.exitCode).not.toBeUndefined();
      const value: unknown = JSON.parse(stdout);
      expect(value).toMatchObject({ ...refusal, ok: false });
      expect(stderr).toEqual([`what to do: ${hint}`]);
    } finally { process.exitCode = previousExit; }
  });

});
