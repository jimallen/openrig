import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProgram } from "../src/index.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => "http://fixture") };
});

const refusal = { ok: false, error: "outside tailnet", code: "outside_tailnet", what_to_do: "Connect to the trusted tailnet first" };
const rows: Array<{ name: string; args: string[]; path: string; json: boolean; exit?: number }> = [
  { name: "status summary", args: ["status"], path: "/api/rigs/summary", json: false, exit: 1 },
  { name: "status kernel", args: ["status"], path: "/api/kernel/status", json: false, exit: 1 },
  { name: "snapshot create", args: ["snapshot", "r1"], path: "/api/rigs/r1/snapshots", json: false, exit: 1 },
  { name: "snapshot list", args: ["snapshot", "list", "r1"], path: "/api/rigs/r1/snapshots", json: false, exit: 1 },
  { name: "archive", args: ["archive", "r1"], path: "/api/rigs/r1/archive", json: true, exit: 2 },
  { name: "unarchive", args: ["unarchive", "r1"], path: "/api/rigs/r1/unarchive", json: true, exit: 2 },
  { name: "spec preflight", args: ["spec", "preflight", "rig.yaml"], path: "/api/rigs/import/preflight", json: true, exit: 1 },
  { name: "release", args: ["release", "r1"], path: "/api/rigs/r1/release", json: true, exit: 1 },
  { name: "remove", args: ["remove", "r1", "main.worker"], path: "/api/rigs/r1/nodes/main.worker", json: true, exit: 1 },
  { name: "shrink", args: ["shrink", "r1", "main"], path: "/api/rigs/r1/pods/main", json: true, exit: 1 },
  { name: "seat queued", args: ["seat", "queued", "worker@r1"], path: "/api/seat/queued/", json: true, exit: 1 },
  { name: "seat unrepresented", args: ["seat", "unrepresented"], path: "/api/seat/representation", json: true, exit: 2 },
  { name: "seat unplaced", args: ["seat", "unplaced"], path: "/api/seat/placement", json: true, exit: 2 },
  { name: "seat renewals", args: ["seat", "renewals", "worker@r1"], path: "/api/seat/renewals/", json: true, exit: 1 },
  { name: "seat cancel-renewal", args: ["seat", "cancel-renewal", "renewal-1"], path: "/api/seat/renewals/", json: true, exit: 1 },
];

describe("other lifecycle actions preserve refusal guidance", () => {
  let out: string[];
  let errors: string[];
  let previousExit: typeof process.exitCode;
  beforeEach(() => {
    out = []; errors = []; previousExit = process.exitCode; process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...args) => { out.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
  });
  afterEach(() => { vi.restoreAllMocks(); process.exitCode = previousExit; });

  it.each(rows)("$name prints the daemon guidance", async row => {
    const calls: string[] = [];
    const reply = (path: string) => {
      calls.push(path);
      if (path.includes(row.path)) return { status: 403, data: refusal };
      if (path === "/api/rigs/summary") return { status: 200, data: [] };
      if (path === "/api/kernel/status") return { status: 200, data: { kernel_state: "ready" } };
      return { status: 200, data: {} };
    };
    const client = {
      get: vi.fn((path: string) => Promise.resolve(reply(path))),
      post: vi.fn((path: string) => Promise.resolve(reply(path))),
      postText: vi.fn((path: string) => Promise.resolve(reply(path))),
      delete: vi.fn((path: string) => Promise.resolve(reply(path))),
    };
    const deps = { lifecycleDeps: asLifecycleDeps({}), clientFactory: () => asDaemonClient(client) };
    const program = createProgram({ statusDeps: deps, snapshotDeps: deps, archiveDeps: deps, unarchiveDeps: deps, releaseDeps: deps, removeDeps: deps, shrinkDeps: deps, seatDeps: deps, rigDeps: { ...deps, readFile: () => "name: fixture", readCultureFile: () => "" } });
    program.exitOverride();
    await program.parseAsync(["node", "rig", ...row.args]);
    expect(calls.some(path => path.includes(row.path))).toBe(true);
    expect(errors.join("\n")).toContain(refusal.what_to_do);
    expect(process.exitCode).toBe(row.exit);
  });

  it.each(rows.filter(row => row.json))("$name preserves the daemon body in JSON", async row => {
    const calls: string[] = [];
    const reply = (path: string) => { calls.push(path); return { status: 403, data: refusal }; };
    const client = { get: vi.fn((path: string) => Promise.resolve(reply(path))), post: vi.fn((path: string) => Promise.resolve(reply(path))), postText: vi.fn((path: string) => Promise.resolve(reply(path))), delete: vi.fn((path: string) => Promise.resolve(reply(path))) };
    const deps = { lifecycleDeps: asLifecycleDeps({}), clientFactory: () => asDaemonClient(client) };
    const program = createProgram({ archiveDeps: deps, unarchiveDeps: deps, releaseDeps: deps, removeDeps: deps, shrinkDeps: deps, seatDeps: deps, rigDeps: { ...deps, readFile: () => "name: fixture", readCultureFile: () => "" } });
    program.exitOverride();
    await program.parseAsync(["node", "rig", ...row.args, "--json"]);
    expect(calls.some(path => path.includes(row.path))).toBe(true);
    expect(JSON.parse(out.join("\n"))).toMatchObject(refusal);
    expect(process.exitCode).toBe(row.name === "archive" || row.name === "unarchive" ? 1 : row.exit);
  });
});
