import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stringify as stringifyYaml } from "yaml";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { addHumanFragment, humansDir, listHumans, writeProjection } from "@openrig/daemon/gateway-human-registry";

/** A second human is hand-authored (addHumanFragment refuses a newcomer, 43k2.97), then re-projected. */
function authorHuman(fragment: Record<string, unknown> & { entityId: string }, home: string): ReturnType<typeof writeProjection> {
  writeFileSync(join(humansDir(home), fragment.entityId + ".yaml"), stringifyYaml(fragment));
  return writeProjection(home);
}

const requests: string[] = [];
let refusalStatus = 403;
vi.mock("../src/client.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/client.js");
  return { ...actual, DaemonClient: class {
    get(path: string) { requests.push(path); return Promise.resolve({ status: refusalStatus, data: { error: "refused", what_to_do: "Connect before checking gateway." } }); }
  } };
});
const { gatewayCommand } = await import("../src/commands/gateway.js");

describe("gateway refusal guidance", () => {
  it.each([
    { args: ["list"], json: false, endpoint: "/api/gateway/human/fixture/readiness" },
    { args: ["list"], json: true, endpoint: "/api/gateway/human/fixture/readiness" },
    { args: ["show", "fixture"], json: false, endpoint: "/api/gateway/human/fixture/readiness" },
    { args: ["show", "fixture"], json: true, endpoint: "/api/gateway/human/fixture/readiness" },
    { args: ["remove", "fixture"], json: false, endpoint: "/api/queue/list?" },
  ].flatMap(row => [200, 403, 401, 302, 503].map(code => ({ ...row, code }))))("$args retains guidance (status=$code json=$json)", async ({ args, json, endpoint, code }) => {
    const home = mkdtempSync(join(tmpdir(), "openrig-qa-gateway-refusal-"));
    const oldHome = process.env["OPENRIG_HOME"]; process.env["OPENRIG_HOME"] = home;
    const seeded = addHumanFragment({ entityId: "fixture", class: "human", displayName: "Fixture", address: "fixture@external", connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "vault://fixture", role: "primary" }], prefs: { deliveryClass: "A" } }, home);
    expect(seeded.ok).toBe(true);
    if (args[0] === "list") {
      const second = authorHuman({ entityId: "fixture2", class: "human", displayName: "Second", address: "fixture2@external", connectorBindings: [{ kind: "slack", connectorRef: "other", secretsRef: "vault://fixture2", role: "primary" }], prefs: { deliveryClass: "A" } }, home);
      expect(second.ok).toBe(true);
      const listed = listHumans(home);
      expect(listed.ok && listed.humans.map(human => human.entityId)).toEqual(["fixture", "fixture2"]);
    }
    const stdout: string[] = [], stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => { stdout.push(values.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...values: unknown[]) => { stderr.push(values.map(String).join(" ")); });
    const previousExit = process.exitCode; process.exitCode = undefined; requests.length = 0; refusalStatus = code;
    try {
      const program = new Command(); program.addCommand(gatewayCommand());
      await program.parseAsync(["node", "rig", "gateway", "human", ...args, ...(json ? ["--json"] : [])]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(requests).toHaveLength(1); expect(requests[0]).toContain(endpoint);
      expect(process.exitCode).toBe(code >= 500 && args[0] !== "remove" ? 2 : 1);
      if (json) expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, error: "refused", what_to_do: "Connect before checking gateway." });
      else expect(stdout).toEqual([]);
      expect(stderr.join("\n").match(/Connect before checking gateway\./g)).toHaveLength(1);
    } finally {
      log.mockRestore(); error.mockRestore(); process.exitCode = previousExit;
      if (oldHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = oldHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});


it("waits for one readiness result before requesting the next", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-qa-gateway-sequence-"));
  const oldHome = process.env["OPENRIG_HOME"]; process.env["OPENRIG_HOME"] = home;
  for (const id of ["fixture", "fixture2"]) {
    const result = (id === "fixture" ? addHumanFragment : authorHuman)({ entityId: id, class: "human", displayName: id, address: `${id}@external`, connectorBindings: [{ kind: "slack", connectorRef: id, secretsRef: `vault://${id}`, role: "primary" }], prefs: { deliveryClass: "A" } }, home);
    expect(result.ok).toBe(true);
  }
  const calls: string[] = [];
  let signalFirst: (() => void) | undefined, releaseFirst: (() => void) | undefined;
  const firstCalled: Promise<void> = new Promise(resolve => { signalFirst = resolve; });
  const firstReleased: Promise<void> = new Promise(resolve => { releaseFirst = resolve; });
  const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  try {
    const program = new Command();
    program.addCommand(gatewayCommand({ humanReadiness: async (id) => {
      calls.push(id);
      if (id === "fixture") { signalFirst?.(); await firstReleased; }
      return { state: "ready", configured: true, enabled: true, active: true, ready: true, reason: "ready", nextAction: null };
    } }));
    const running = program.parseAsync(["node", "rig", "gateway", "human", "list"]);
    await firstCalled;
    try { expect(calls).toEqual(["fixture"]); } finally { releaseFirst?.(); await running; }
    expect(calls).toEqual(["fixture", "fixture2"]);
  } finally {
    log.mockRestore();
    if (oldHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});
