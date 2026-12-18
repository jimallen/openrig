import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTestApp, createFullTestDb } from "./helpers/test-app.js";
import { validateAgentSpec, normalizeAgentSpec } from "../src/domain/agent-manifest.js";
import { parseStartupContextShape } from "../src/domain/seat-startup-source.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { resolveStartup } from "../src/domain/startup-resolver.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

describe("explicit role orientation", () => {
  it("keeps the explicit role marker when a stored startup context is replayed", () => {
    const role = { path: "role.md", absolutePath: "/release/role.md", ownerRoot: "/release", orientation: "role", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] };
    expect(parseStartupContextShape({ projectionEntries: [], resolvedStartupFiles: [role], startupActions: [], runtime: "codex" }))
      .toMatchObject({ ok: true, resolvedStartupFiles: [{ orientation: "role" }] });
  });
  it("validates the marker and preserves it through normalization and startup layering", () => {
    const spec = { name: "worker", version: "1.0", startup: { files: [
      { path: "instructions.md", orientation: "role" }, { path: "setup.md" },
    ] } };
    expect(validateAgentSpec(spec).valid).toBe(true);
    const normalized = normalizeAgentSpec(spec);
    const resolved = resolveStartup({ specStartup: normalized.startup });
    expect(resolved.files[0]).toHaveProperty("orientation", "role");
    expect(resolved.files[1]).not.toHaveProperty("orientation");
    for (const orientation of ["roles", "", null, true, {}]) {
      expect(validateAgentSpec({ ...spec, startup: { files: [{ path: "role.md", orientation }] } }).valid).toBe(false);
    }
  });
});

describe("queue whoami role binding", () => {
  let f: ReturnType<typeof createTestApp>;
  let root: string;
  let a: string;
  let b: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "role-binding-"));
    const db = createFullTestDb();
    f = createTestApp(db, { appDeps: { queueRepo: composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock }) } });
    const rig = f.rigRepo.createRig("roles");
    a = f.rigRepo.addNode(rig.id, mintLogicalId("a"), { runtime: "codex", cwd: root }).id;
    b = f.rigRepo.addNode(rig.id, mintLogicalId("b"), { runtime: "claude-code", cwd: root }).id;
    f.sessionRegistry.registerSession(mintNodeId(a), mintSessionName("a@roles"));
    f.sessionRegistry.registerSession(mintNodeId(b), mintSessionName("b@roles"));
  });
  afterEach(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const recordedAt = "2026-01-02 03:04:05";
  function record(node: string, files: unknown) {
    f.db.prepare("INSERT OR REPLACE INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime, created_at) VALUES (?, '[]', ?, '[]', 'codex', ?)")
      .run(node, typeof files === "string" ? files : JSON.stringify(files), recordedAt);
  }
  function file(name: string, marked = true) {
    const absolutePath = join(root, name);
    writeFileSync(absolutePath, "role bytes are not API content");
    return { path: name, absolutePath, ownerRoot: root, ...(marked ? { orientation: "role" } : {}) };
  }
  interface RoleFileView { path: string; state?: string; ownerRoot?: string; absolutePath?: string; resolvedPath?: string }
  interface RoleView { state: string; note?: string; recordedAt?: string; files: RoleFileView[] }
  async function role(session = "a@roles", query = session): Promise<RoleView> {
    const response = await f.app.request("/api/queue/whoami?session=" + encodeURIComponent(query), { headers: { "X-OpenRig-Session": session } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { role: RoleView }).role;
  }
  it("exposes only the caller's explicitly marked entries, independently of work and shared cwd", async () => {
    const own = file("a.md"), other = file("b.md");
    record(a, [own, file("setup.md", false)]);
    record(b, [other]);
    const answer = await role("a@roles", "b@roles");
    expect(answer).toMatchObject({ state: "present", recordedAt, files: [{ path: "a.md", ownerRoot: root, absolutePath: own.absolutePath, resolvedPath: own.absolutePath }] });
    expect(JSON.stringify(answer)).not.toContain("b.md");
    expect(JSON.stringify(answer)).not.toContain("setup.md");
    expect(JSON.stringify(answer)).not.toContain("role bytes");
    expect(must((await role("b@roles")).files[0]).path).toBe("b.md");
  });
  it("distinguishes no record, unmarked old record, missing role, and multiple explicit roles", async () => {
    expect((await role()).state).toBe("no-record");
    record(a, [file("role.md", false)]);
    expect((await role()).state).toBe("not-declared");
    const one = file("one.md"), two = file("two.md");
    rmSync(two.absolutePath);
    record(a, [one, two]);
    const result = await role();
    expect(result.state).toBe("missing");
    expect(result.files.map((x) => [x.path, x.state])).toEqual([["one.md", "present"], ["two.md", "missing"]]);
  });
  it.each(["not json", "null", "{}", "[null]", '[{"orientation":"role"}]', '[{"orientation":"roles"}]'])("keeps malformed record %s unknown", async (raw) => {
    record(a, raw);
    expect(await role()).toMatchObject({ state: "unknown", files: [] });
  });
  it("preserves binding provenance while re-anchoring an old packaged role", async () => {
    const path = "guidance/role.md";
    const ownerRoot = "/old/node_modules/@openrig/cli/daemon/specs/rigs/launch/kernel/agents/advisor/lead";
    record(a, [{ path, ownerRoot, absolutePath: ownerRoot + "/" + path, orientation: "role" }]);
    const result = await role();
    expect(result).toMatchObject({ state: "present", recordedAt });
    expect(result.note).toContain("record write");
    expect(result.note).toContain("not");
    expect(result.files[0]).toMatchObject({ ownerRoot, absolutePath: ownerRoot + "/" + path });
    expect(must(result.files[0]).resolvedPath).toContain("/packages/daemon/specs/rigs/launch/kernel/agents/advisor/lead/guidance/role.md");
    expect(must(result.files[0]).resolvedPath).not.toContain("/old/");
    const stored = f.db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id=?").get(a) as { resolved_files_json: string };
    expect((JSON.parse(stored.resolved_files_json) as { ownerRoot?: string }[])[0]?.ownerRoot).toBe(ownerRoot);
  });
  it("keeps an existing development-checkout role at its recorded path", async () => {
    const ownerRoot = join(root, "packages/daemon/specs/rigs/launch/kernel/agents/advisor/lead");
    mkdirSync(join(ownerRoot, "guidance"), { recursive: true });
    const absolutePath = join(ownerRoot, "guidance/role.md");
    writeFileSync(absolutePath, "development role");
    const original = { path: "guidance/role.md", absolutePath, ownerRoot, orientation: "role" };
    record(a, [original]);
    expect(must((await role()).files[0]).resolvedPath).toBe(original.absolutePath);
  });
  it("keeps absent identity and unavailable storage unknown without changing queue success", async () => {
    expect((await role("absent@roles")).state).toBe("unknown");
    f.db.exec("DROP TABLE node_startup_context");
    expect((await role()).state).toBe("unknown");
  });
});
