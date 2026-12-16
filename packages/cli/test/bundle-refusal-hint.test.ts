import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

vi.mock("../src/lib/bundle-source.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/lib/bundle-source.js");
  return { ...actual, importGitHubBundle: vi.fn() };
});
const { importGitHubBundle } = await import("../src/lib/bundle-source.js");
const { bundleCommand } = await import("../src/commands/bundle.js");

describe.each([200, 403, 401, 302, 409, 503])("bundle refusal guidance (status=%s)", (code) => {
  const link = "https://github.com/example/team/tree/main/rig";
  const rows = [
    { name: "link create", args: ["create", link, "--output", "fixture.rigbundle"], endpoint: "import" },
    { name: "link inspect", args: ["inspect", link], endpoint: "import" },
    { name: "link install", args: ["install", link], endpoint: "import" },
    { name: "create", args: ["create", "fixture.yaml", "--output", "fixture.rigbundle"], endpoint: "/api/bundles/create" },
    { name: "inspect", args: ["inspect", "fixture.rigbundle"], endpoint: "/api/bundles/inspect" },
    { name: "install advisory", args: ["install", "fixture.rigbundle"], endpoint: "/api/bundles/inspect" },
    { name: "install", args: ["install", "fixture.rigbundle"], endpoint: "/api/bundles/install" },
    { name: "history", args: ["history"], endpoint: "/api/bundles/history" },
  ];
  it.each(rows.flatMap(row => [false, true].map(json => ({ ...row, json }))))(
    "$name retains guidance (json=$json)", async ({ args, endpoint, json }) => {
      const requests: string[] = [];
      const reply = (path: string) => {
        requests.push(path);
        return Promise.resolve(path === endpoint ? { status: code, data: { error: "refused", what_to_do: "Connect before using bundles." } } : { status: 200, data: { status: "planned" } });
      };
      const client = asDaemonClient({ get: reply, post: reply });
      vi.mocked(importGitHubBundle).mockResolvedValue({ res: { status: code, data: { error: "refused", what_to_do: "Connect before using bundles." } }, client, bundlePath: "fixture.rigbundle" });
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (value: string) => value === STATE_FILE,
          readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => client,
      };
      const stdout: string[] = [], stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { stdout.push(values.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { stderr.push(values.map(String).join(" ")); });
      const previousExit = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command(); program.addCommand(bundleCommand(deps));
        await program.parseAsync(["node", "rig", "bundle", ...args, ...(json ? ["--json"] : [])]);
        if (endpoint === "import") { expect(importGitHubBundle).toHaveBeenCalled(); expect(requests).toEqual([]); }
        else if (endpoint === "/api/bundles/inspect" && args[0] === "install") {
          expect(requests).toEqual(["/api/bundles/inspect"]);
          expect(stdout.join("\n")).not.toContain("Status: planned");
        } else expect(requests).toEqual(endpoint === "/api/bundles/install" ? ["/api/bundles/inspect", endpoint] : [endpoint]);
        const expectedExit = code >= 500 ? 2 : (json || code < 400 || (endpoint === "/api/bundles/inspect" && args[0] === "install") || (code === 409 && endpoint === "/api/bundles/install") ? 1 : 2);
        expect(process.exitCode).toBe(expectedExit);
        expect(stderr.join("\n").match(/Connect before using bundles\./g)).toHaveLength(1);
        if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before using bundles." });
        else expect(stdout).toEqual([]);
        expect([...stdout, ...stderr].join("\n")).toContain("Connect before using bundles.");
      } finally { log.mockRestore(); error.mockRestore(); vi.mocked(importGitHubBundle).mockClear(); process.exitCode = previousExit; }
    },
  );
});

it.each([false, true])("keeps bundle 503 history with and without guidance (guided=%s)", async (guided) => {
  const deps = {
    lifecycleDeps: asLifecycleDeps({
      exists: (value: string) => value === STATE_FILE,
      readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
      fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
    }),
    clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: 503, data: { error: "unavailable", ...(guided ? { what_to_do: "non-403 guidance" } : {}) } }) }),
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const previousExit = process.exitCode; process.exitCode = undefined;
  try {
    const program = new Command(); program.addCommand(bundleCommand(deps));
    await program.parseAsync(["node", "rig", "bundle", "history"]);
    const output = error.mock.calls.flat().join("\n");
    if (guided) expect(output).toContain("what to do: non-403 guidance");
    else expect(output).toBe("unavailable");
    expect(process.exitCode).toBe(2);
  } finally { error.mockRestore(); process.exitCode = previousExit; }
});
