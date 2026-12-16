import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { agentCommand } from "../src/commands/agent.js";
import { pluginCommand } from "../src/commands/plugin.js";
import { skillCommand } from "../src/commands/skill.js";
import { telemetryCommand } from "../src/commands/telemetry.js";
import { specSourceCommand } from "../src/commands/spec-source.js";
import { createCommand } from "../src/commands/create.js";
import { growCommand } from "../src/commands/grow.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe("configuration command refusal guidance", () => {
  const rows = [
    { name: "agent validate", command: "agent", args: ["validate", "fixture.yaml"], endpoint: "/api/agents/validate" },
    { name: "plugin list", command: "plugin", args: ["list"], endpoint: "/api/plugins" },
    { name: "plugin show", command: "plugin", args: ["show", "fixture"], endpoint: "/api/plugins/fixture" },
    { name: "plugin used-by", command: "plugin", args: ["used-by", "fixture"], endpoint: "/api/plugins/fixture/used-by" },
    { name: "skill audit", command: "skill", args: ["audit"], endpoint: "/api/skills/audit" },
    { name: "telemetry events", command: "telemetry", args: ["events"], endpoint: "/api/telemetry/v1/events?" },
    { name: "telemetry transitions", command: "telemetry", args: ["transitions"], endpoint: "/api/telemetry/v1/queue-transitions?" },
    { name: "telemetry tenures", command: "telemetry", args: ["tenures", "fixture"], endpoint: "/api/telemetry/v1/nodes/fixture/tenures?" },
    { name: "spec-source show", command: "spec-source", args: ["show", "fixture"], endpoint: "/api/rigs/fixture/spec-source" },
    { name: "create default agent", command: "create", args: ["fixture"], endpoint: "/api/specs/library?kind=agent" },
    { name: "grow default agent", command: "grow", args: ["fixture", "worker", "--pod", "dev", "--task", "fixture-task"], endpoint: "/api/specs/library?kind=agent" },
  ];
  it.each(rows.flatMap(row => [200, 403, 401, 302, 503].flatMap(status => (status === 503 ? [false, true] : [true]).flatMap(guided => [false, true].map(json => ({ ...row, json, status, guided }))))))(
    "$name handles status $status (json=$json guided=$guided)", async ({ command, args, endpoint, json, status, guided }) => {
      const requests: string[] = [];
      const reply = (path: string) => {
        requests.push(path);
        if (path === "/api/rigs/summary?includeArchived=true") return Promise.resolve({ status: 200, data: [{ id: "fixture", name: "fixture", archivedAt: null }] });
        if (path === "/api/rigs/fixture/nodes") return Promise.resolve({ status: 200, data: [{ rigName: "fixture", podNamespace: "dev" }] });
        return Promise.resolve({ status, data: guided ? { error: "refused", what_to_do: "Connect before changing configuration.", ...(status === 200 ? { valid: true, events: [{ id: "success-shaped" }] } : {}) } : { error: "refused" } });
      };
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (value: string) => value === STATE_FILE,
          readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({ get: reply, postText: reply }),
        readFile: () => "name: fixture\n",
      };
      const stdout: string[] = [], stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { stdout.push(values.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { stderr.push(values.map(String).join(" ")); });
      const previousExit = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command();
        const chosen = command === "agent" ? agentCommand(deps) : command === "plugin" ? pluginCommand(deps) : command === "skill" ? skillCommand(deps) : command === "telemetry" ? telemetryCommand(deps) : command === "spec-source" ? specSourceCommand(deps) : command === "create" ? createCommand(deps) : growCommand(deps);
        program.addCommand(chosen); await program.parseAsync(["node", "rig", command, ...args, ...(json ? ["--json"] : [])]);
        expect(requests).toContain(endpoint);
        if (command === "plugin") expect(requests).toEqual([endpoint]);
        if (guided) {
          expect(requests.at(-1)).toBe(endpoint);
          expect(process.exitCode).toBeTruthy();
          if (json) {
            expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before changing configuration." });
          } else expect(stdout).toEqual([]);
          expect(stderr.join("\n").match(/Connect before changing configuration\./g)).toHaveLength(1);
        }
        if (json && stdout.length) expect(typeof (JSON.parse(stdout.join("\n")) as unknown)).toBe("object");
        if (guided) expect([...stdout, ...stderr].join("\n")).toContain("Connect before changing configuration.");
        else expect(stderr.join("\n")).not.toContain("Connect before changing configuration.");
      } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
    },
  );
});

it.each([false, true])("keeps plugin 503 behavior with and without guidance (guided=%s)", async (guided) => {
  const deps = {
    lifecycleDeps: asLifecycleDeps({
      exists: (value: string) => value === STATE_FILE,
      readFile: (value: string) => value === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
      fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
    }),
    clientFactory: () => asDaemonClient({ get: () => Promise.resolve({ status: 503, data: guided ? { what_to_do: "non-403 guidance" } : { error: "unavailable" } }) }),
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const previousExit = process.exitCode; process.exitCode = undefined;
  try {
    const program = new Command(); program.addCommand(pluginCommand(deps));
    await program.parseAsync(["node", "rig", "plugin", "list"]);
    const output = error.mock.calls.flat().join("\n");
    if (guided) {
      expect(output).toContain("what to do: non-403 guidance");
      expect(process.exitCode).toBe(2);
    } else {
      expect(output).toBe("Daemon returned HTTP 503");
      expect(process.exitCode).toBe(1);
    }
  } finally { error.mockRestore(); process.exitCode = previousExit; }
});

it("keeps the merged resolver repair and downstream dispositions accounted for", async () => {
  const { readFile } = await import("node:fs/promises");
  const fixture = JSON.parse(await readFile(new URL("./fixtures/refusal-hint-occurrences.json", import.meta.url), "utf8")) as { occurrences: { file: string; line: number; resolution?: string }[] };
  const deferred = fixture.occurrences.filter(row => row.file === "packages/cli/src/commands/spec-source.ts" && [21, 41, 102].includes(row.line));
  expect(deferred.map(row => row.line)).toEqual([21, 41, 102]);
  expect(deferred.map(row => row.resolution)).toEqual([
    "workspaces-yrq3 group 1: preserve and report the resolver refusal",
    "Repaired by workspaces-yrq3 group 1: the shared rig-handle resolver reports the refusal and the command stops.",
    "Repaired by workspaces-yrq3 group 1: the shared rig-handle resolver reports the refusal and the command stops.",
  ]);
});
