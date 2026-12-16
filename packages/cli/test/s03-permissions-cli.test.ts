import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyCommand } from "../src/commands/policy.js";
import { seatCommand } from "../src/commands/seat.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";

afterEach(() => vi.restoreAllMocks());
async function capture(command: Command, args: string[]) {
  const logs: string[] = []; const errors: string[] = []; const saved = process.exitCode;
  const log = vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.join(" ")); });
  process.exitCode = undefined;
  try { await new Command().addCommand(command).parseAsync(["node", "rig", ...args]); return { logs, errors, exit: process.exitCode }; }
  finally { log.mockRestore(); error.mockRestore(); process.exitCode = saved; }
}
describe("S03 policy permissions compatibility", () => {
  it.each(["list", "show", "current", "apply"])("%s alias retains exact JSON, exit and file effect", async verb => {
    const root = mkTemp(join(tmpdir(), "s03-policy-")); const file = join(root, "rig.yaml");
    const preimage = "# retained comment\nname: inert\npods: []\n";
    const args = [verb, ...(["show", "apply"].includes(verb) ? ["standard"] : []), "--spec", file, "--json"];
    writeFileSync(file, preimage); const old = await capture(policyCommand(), ["policy", ...args]); const oldBytes = readFileSync(file, "utf8");
    writeFileSync(file, preimage); const nested = await capture(policyCommand(), ["policy", "permissions", ...args]);
    expect(nested).toEqual(old); expect(readFileSync(file, "utf8")).toBe(oldBytes); expect(nested.exit).toBeUndefined();
    expect(nested.logs).toHaveLength(1); expect(() => { JSON.parse(must(nested.logs[0], "nested json log")); }).not.toThrow();
  });
  it("preserves refusal exit/output for unsupported policy refs", async () => {
    const args = ["show", "builtin:missing", "--json"];
    const old = await capture(policyCommand(), ["policy", ...args]);
    expect(await capture(policyCommand(), ["policy", "permissions", ...args])).toEqual(old);
    expect(old.exit).toBe(1);
  });
  it("discovers future-launch semantics without borrowing the held work namespace", () => {
    const policy = policyCommand(); const permissions = must(policy.commands.find(c => c.name() === "permissions"), "permissions command");
    expect(permissions.commands.map(c => c.name())).toEqual(["list", "show", "current", "apply"]);
    expect(policy.commands.some(c => c.name() === "work")).toBe(false);
    const select = must(seatCommand().commands.find(c => c.name() === "set-permissions"), "set-permissions command");
    expect(select.description()).toContain("future managed launches");
    expect(select.options.map(o => o.long)).toEqual(["--mode", "--reason", "--operator", "--json"]);
  });
  it("seat command posts one explicit selection and preserves refusal JSON/exit", async () => {
    const posts: unknown[] = []; const response = { ok: false, code: "permission_selection_refused", message: "native options unavailable" };
    const deps = { lifecycleDeps: asLifecycleDeps({
      readFile: (p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 7433, db: "inert.sqlite", startedAt: "2026-09-27T00:00:00Z" }) : null,
      exists: (p: string) => p === STATE_FILE, isProcessAlive: () => true, fetch: () => Promise.resolve({ ok: true }),
    }), clientFactory: () => asDaemonClient({ post: (...a: unknown[]) => { posts.push(a); return Promise.resolve({ status: 409, data: response }); } }) };
    const result = await capture(seatCommand(deps), ["seat", "set-permissions", "owner@inert", "--mode", "auto", "--reason", "user chose", "--json"]);
    expect(posts).toEqual([["/api/seat/set-permissions/owner%40inert", { mode: "auto", reason: "user chose" }, { timeoutMs: 10_000 }]]);
    expect(result.exit).toBe(1); expect(JSON.parse(result.logs.join(""))).toEqual(response); expect(result.errors).toEqual([]);
  });
});
