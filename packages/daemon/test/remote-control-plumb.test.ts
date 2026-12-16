import { admitAnyTask, TEST_SEAT_TASK_ID } from "./helpers/admit-any-task.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { applyProjectRig } from "../src/domain/project-rig.js";
import { parse as parseYaml } from "yaml";
import type { RuntimeAdapter, NodeBinding } from "../src/domain/runtime-adapter.js";
import type { RigSpec } from "../src/domain/rigspec-types.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

// Claude Code Remote Control as a member field: `remote_control: true`.
//
// Field name: snake_case boolean, like the neighbouring spec booleans (`non_interruptive`,
// `project_rig`) and the neighbouring member keys (`restore_policy`, `codex_config_profile`).
// Non-claude runtimes: `true` is a VALIDATION ERROR (not silently ignored) -- only claude has the
// flag, and a declaration that does nothing misleads the operator; `false` stays legal anywhere.
//
// Same shape as rigspec-role-plumb.test.ts: the field must survive EVERY node-creation path and land
// on the launch binding, so a per-path field map cannot silently drop it.

const RIG_ROOT = existingRigRoot("rc-rig");

const agentYaml = (name: string) => `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;

const rawMember = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: ".", ...over,
});
const rawSpec = (members: Record<string, unknown>[], name = "rc-rig"): Record<string, unknown> => ({
  version: "0.2", name, pods: [{ id: "dev", label: "Dev", members, edges: [] }], edges: [],
});

describe("remote_control: schema validation + normalization", () => {
  it("retains Claude Chrome opt-in and refuses it on other runtimes", () => {
    const enabled = rawSpec([rawMember("cos", { chrome: true })]);
    expect(RigSpecSchema.validate(enabled).valid).toBe(true);
    expect(must(RigSpecSchema.normalize(enabled).pods[0]).members[0]).toMatchObject({ chrome: true });
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { runtime: "codex", chrome: true })])).valid).toBe(false);
    expect(must(must(RigSpecSchema.normalize(rawSpec([rawMember("plain")])).pods[0]).members[0]).chrome).toBeUndefined();
  });

  it.each(["yes", 1, null, {}])("rejects malformed Chrome declarations: %j", (chrome) => {
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { chrome })])).errors.join("\n")).toContain("chrome: must be a boolean");
  });

  it("round-trips an enabled Chrome declaration", () => {
    const yaml = RigSpecCodec.serialize(stubOf<RigSpec>(RigSpecSchema.normalize(rawSpec([rawMember("cos", { chrome: true })]))));
    expect(yaml).toMatch(/^\s+chrome: true$/m);
    expect(must(must(RigSpecSchema.normalize(RigSpecCodec.parse(yaml) as Record<string, unknown>).pods[0]).members[0]).chrome).toBe(true);
  });
  it("accepts `true` on a claude-code member and normalizes it to remoteControl: true", () => {
    const spec = rawSpec([rawMember("cos", { remote_control: true })]);
    expect(RigSpecSchema.validate(spec)).toMatchObject({ valid: true, errors: [] });
    expect(must(must(RigSpecSchema.normalize(spec).pods[0]).members[0]).remoteControl).toBe(true);
  });

  it("absent and `false` are legal and normalize to undefined (the launch command is unchanged)", () => {
    for (const member of [rawMember("cos"), rawMember("cos", { remote_control: false })]) {
      const spec = rawSpec([member]);
      expect(RigSpecSchema.validate(spec).valid).toBe(true);
      expect(must(must(RigSpecSchema.normalize(spec).pods[0]).members[0]).remoteControl).toBeUndefined();
    }
  });

  it.each([["yes"], ["true"], [1], [0], [null], [{}]])("rejects the non-boolean %j (never silently dropped)", (value) => {
    const result = RigSpecSchema.validate(rawSpec([rawMember("cos", { remote_control: value })]));
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/pods\[0\]\.members\[0\]\.remote_control: must be a boolean/);
  });

  it.each(["codex", "pi", "omp", "terminal"])("rejects `true` on a %s member", (runtime) => {
    const member = runtime === "terminal"
      ? { id: "t", runtime, agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp", remote_control: true }
      : rawMember("cos", { runtime, remote_control: true });
    const result = RigSpecSchema.validate(rawSpec([member]));
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toMatch(/remote_control: only valid when runtime is "claude-code"/);
  });

  it("`false` on a non-claude member stays legal", () => {
    expect(RigSpecSchema.validate(rawSpec([rawMember("cos", { runtime: "codex", remote_control: false })])).valid).toBe(true);
  });

  it("round-trips through the codec: serialize emits `remote_control: true`; absent is not emitted", () => {
    const withRc = RigSpecCodec.serialize(stubOf<RigSpec>(RigSpecSchema.normalize(rawSpec([rawMember("cos", { remote_control: true })]))));
    expect(withRc).toMatch(/^\s+remote_control: true$/m);
    expect(must(must(RigSpecSchema.normalize(RigSpecCodec.parse(withRc) as Record<string, unknown>).pods[0]).members[0]).remoteControl).toBe(true);
    const without = RigSpecCodec.serialize(stubOf<RigSpec>(RigSpecSchema.normalize(rawSpec([rawMember("cos")]))));
    expect(without).not.toContain("remote_control");
  });
});

describe("remote_control: project_rig projection carries the member field through unchanged", () => {
  const SPEC = `version: "0.2"
name: team
project_rig: true
pods:
  - id: exec
    label: Exec
    members:
      - id: cos
        agent_ref: "local:agents/cos"
        profile: default
        runtime: claude-code
        remote_control: true
        cwd: "."
      - id: plain
        agent_ref: "local:agents/cos"
        profile: default
        runtime: claude-code
        cwd: "."
    edges: []
edges: []
`;
  it("projects cwd but leaves remote_control (and its absence) exactly as authored", () => {
    const r = applyProjectRig(SPEC, "/work/proj");
    expect(r.kind).toBe("project_rig");
    if (r.kind !== "project_rig") return;
    const out = parseYaml(r.rigSpecYaml) as { pods: { members: Record<string, unknown>[] }[] };
    expect(must(must(out.pods[0]).members[0])["remote_control"]).toBe(true);
    expect(must(must(out.pods[0]).members[0])["cwd"]).toBe("/work/proj/.workspaces/exec-cos");
    expect("remote_control" in must(must(out.pods[0]).members[1])).toBe(false);
    // ...and the projected spec is still a valid spec that normalizes the flag.
    const projected = parseYaml(r.rigSpecYaml) as Record<string, unknown>;
    expect(RigSpecSchema.validate(projected).valid).toBe(true);
    expect(must(must(RigSpecSchema.normalize(projected).pods[0]).members[0]).remoteControl).toBe(true);
  });
});

describe("remote_control: persistence on the node (rig repository)", () => {
  it("persists the Chrome declaration on a Claude seat", () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("chrome-rig");
      const node = repo.addNode(rig.id, mintLogicalId("dev.browser"), { runtime: "claude-code", chrome: true });
      expect(must(repo.getRig(rig.id)).nodes.find((item) => item.id === node.id)).toMatchObject({ chrome: true });
    } finally { db.close(); }
  });
  let db: Database.Database;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); });
  afterEach(() => { db.close(); });

  it("addNode persists a declared flag; nodes that never declared it carry no key at all", () => {
    const rig = rigRepo.createRig("r");
    const on = rigRepo.addNode(rig.id, mintLogicalId("dev.on"), { runtime: "claude-code", remoteControl: true });
    const off = rigRepo.addNode(rig.id, mintLogicalId("dev.off"), { runtime: "claude-code" });
    expect(db.prepare("SELECT logical_id, remote_control FROM nodes ORDER BY logical_id").all())
      .toEqual([{ logical_id: "dev.off", remote_control: null }, { logical_id: "dev.on", remote_control: 1 }]);
    const nodes = must(rigRepo.getRig(rig.id)).nodes;
    expect(must(nodes.find((n) => n.id === on.id)).remoteControl).toBe(true);
    // Snapshots serialize these Node objects: an undeclared seat must be byte-identical to before.
    expect("remoteControl" in must(nodes.find((n) => n.id === off.id))).toBe(false);
  });

  it("setNodeRemoteControl declares and withdraws", () => {
    const rig = rigRepo.createRig("r");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.x"), { runtime: "claude-code" });
    expect(new SqliteRigRepositoryRecords(db).setNodeRemoteControl(node.id, true)).toBe(true);
    expect(must(must(rigRepo.getRig(rig.id)).nodes[0]).remoteControl).toBe(true);
    expect(new SqliteRigRepositoryRecords(db).setNodeRemoteControl(node.id, false)).toBe(true);
    expect("remoteControl" in must(must(rigRepo.getRig(rig.id)).nodes[0])).toBe(false);
  });

  it("the pod-aware exporter writes the declaration back into the exported member (export -> import keeps it)", () => {
    const rig = rigRepo.createRig("r");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev", {});
    rigRepo.addNode(rig.id, mintLogicalId("dev.cos"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w", remoteControl: true });
    rigRepo.addNode(rig.id, mintLogicalId("dev.plain"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "/w" });
    const spec = new RigSpecExporter({ rigRepo, sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db)), sessionRecords: new SqliteSessionRecords(db), podRepo: new SqlitePodRepository(db) }).exportRig(rig.id);
    const members = ("pods" in spec ? spec.pods : []).flatMap((p) => p.members);
    expect(must(members.find((m) => m.id === "cos")).remoteControl).toBe(true);
    expect(must(members.find((m) => m.id === "plain")).remoteControl).toBeUndefined();
  });
});

describe("remote_control: plumbed across ALL node-creation paths and onto the launch binding", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let launchHarness: ReturnType<typeof vi.fn<RuntimeAdapter["launchHarness"]>>;

  beforeEach(() => {
    db = createFullTestDb();
    launchHarness = vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve({ ok: true as const }));
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };
    setup = createTestApp(db, {
      adapters: { "claude-code": adapter },
      podInstantiatorFsOps: {
        readFile: (p: string) => { if (p.includes("agents/impl")) return agentYaml("impl"); throw new Error(`Not found: ${p}`); },
        exists: (p: string) => p.includes("agents/impl"),
      },
    });
  });
  afterEach(() => { db.close(); });

  const column = (logicalId: string): number | null => {
    const row = db.prepare("SELECT remote_control FROM nodes WHERE logical_id = ?").get(logicalId) as { remote_control: number | null } | undefined;
    expect(row, `node ${logicalId} should exist`).toBeDefined();
    return must(row).remote_control;
  };
  // The hint the seat host got when the seat's session was made: on hc it decides which names the launch wrapper removes.
  const hostHint = (sessionName: string): unknown => {
    const createSession = Reflect.get(setup.tmuxAdapter, "createSession") as ReturnType<typeof vi.fn<typeof setup.tmuxAdapter.createSession>>;
    const call = createSession.mock.calls.find((c) => c[0] === sessionName);
    expect(call, `createSession was called for ${sessionName}`).toBeDefined();
    return must(call)[3];
  };
  // The binding handed to launchHarness for a node (looked up by its db id).
  const launchedWith = (logicalId: string): NodeBinding => {
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get(logicalId) as { id: string }).id;
    const call = launchHarness.mock.calls.map((c) => c[0]).find((b) => b.nodeId === nodeId);
    expect(call, `launchHarness was called for ${logicalId}`).toBeDefined();
    return must(call);
  };

  it("materialization stores Chrome on the enabled member and leaves the other off", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos", { chrome: true }), rawMember("plain")]), RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(db.prepare("SELECT logical_id, chrome FROM nodes ORDER BY logical_id").all()).toEqual([
      { logical_id: "dev.cos", chrome: 1 }, { logical_id: "dev.plain", chrome: null },
    ]);
  });

  it("PATH 1 - initial pod materialize: spec -> nodes.remote_control (materialize creates nodes; launch is covered by PATHs 2-4)", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos", { remote_control: true }), rawMember("plain")]), RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(column("dev.cos")).toBe(1);
    expect(column("dev.plain")).toBeNull();
  });

  it("PATH 2 - rig expand (structured fragment)", async () => {
    const rig = setup.rigRepo.createRig("rc-rig");
    const expanded = await setup.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID,
      rigId: rig.id, rigRoot: RIG_ROOT,
      pod: { id: "qa", label: "QA", members: [
        { id: "remote", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: ".", remoteControl: true },
        { id: "local", runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: "." },
      ], edges: [] },
    });
    expect(expanded.ok, JSON.stringify(expanded)).toBe(true);
    expect(column("qa.remote")).toBe(1);
    expect(column("qa.local")).toBeNull();
    expect(launchedWith("qa.remote").remoteControl).toBe(true);
  });

  const expandViaRoute = (rigId: string, member: Record<string, unknown>) => setup.app.request(`/api/rigs/${rigId}/expand`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: TEST_SEAT_TASK_ID, rigRoot: RIG_ROOT, pod: { id: "web", label: "Web", members: [member], edges: [] } }),
  });
  const routeMember = (over: Record<string, unknown>) => ({ id: "m", runtime: "claude-code", agent_ref: "local:agents/impl", profile: "default", cwd: ".", ...over });

  it("HTTP expansion persists Chrome and delivers it to the launch binding", async () => {
    const rig = setup.rigRepo.createRig("rc-rig");
    const res = await expandViaRoute(rig.id, routeMember({ chrome: true }));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(db.prepare("SELECT chrome FROM nodes WHERE logical_id = ?").get("web.m")).toEqual({ chrome: 1 });
    expect(launchedWith("web.m").chrome).toBe(true);
  });

  it("add-member persists Chrome and delivers it to the launch binding", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("seed")]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const added = await setup.podInstantiator.addMemberToPod(outcome.result.rigId, "dev", rawMember("added", { chrome: true }), RIG_ROOT, { admit: admitAnyTask });
    expect(added.ok, JSON.stringify(added)).toBe(true);
    expect(db.prepare("SELECT chrome FROM nodes WHERE logical_id = ?").get("dev.added")).toEqual({ chrome: 1 });
    expect(launchedWith("dev.added").chrome).toBe(true);
  });

  it("bootstrap persists Chrome and delivers it only to the enabled member", async () => {
    const yaml = RigSpecCodec.serialize(stubOf<RigSpec>(RigSpecSchema.normalize(rawSpec([rawMember("cos", { chrome: true }), rawMember("plain")]))));
    const outcome = await setup.podInstantiator.instantiate(yaml, RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(launchedWith("dev.cos").chrome).toBe(true);
    expect(launchedWith("dev.plain").chrome).toBeUndefined();
  });

  it.each([true, false])("spec relaunch stores Chrome only when that member opts in (%s)", async (chrome) => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos")]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.cos'").get() as { id: string }).id;
    const spec = RigSpecSchema.normalize(rawSpec([rawMember("cos", { chrome })]));
    const pod = must(spec.pods[0]);
    const result = await setup.podInstantiator.launchBinding({ rigId: mintRigId(outcome.result.rigId), rigSpec: spec, rigRoot: RIG_ROOT, pod, member: must(pod.members[0]), qualifiedId: mintLogicalId("dev.cos"), nodeId: mintNodeId(nodeId) });
    expect(result.status).toBe("launched");
    expect(db.prepare("SELECT chrome FROM nodes WHERE id = ?").get(nodeId)).toEqual({ chrome: chrome ? 1 : null });
    expect(launchedWith("dev.cos").chrome).toBe(chrome ? true : undefined);
  });

  it("PATH 2b - the HTTP expand ingress (rigs.ts member remap) carries `remote_control: true` through, snake_case on the wire", async () => {
    const rig = setup.rigRepo.createRig("rc-rig");
    const res = await expandViaRoute(rig.id, routeMember({ remote_control: true }));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(column("web.m")).toBe(1);
    expect(launchedWith("web.m").remoteControl).toBe(true);
  });

  it("PATH 2b - the camelCase wire spelling `remoteControl: true` is accepted too (as permissionPolicy / codexConfigProfile are)", async () => {
    const rig = setup.rigRepo.createRig("rc-rig");
    const res = await expandViaRoute(rig.id, routeMember({ remoteControl: true }));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(column("web.m")).toBe(1);
  });

  it.each([["yes"], [1], [null]])("PATH 2b - a present-invalid wire value %j is a structured 400 from the canonical validator, with zero persistence", async (value) => {
    const rig = setup.rigRepo.createRig("rc-rig");
    const res = await expandViaRoute(rig.id, routeMember({ remote_control: value }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/remote_control: must be a boolean/);
    expect(db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE logical_id LIKE 'web.%'").get()).toMatchObject({ c: 0 });
    expect(launchHarness).not.toHaveBeenCalled();
  });

  it("PATH 2b - `true` on a non-claude member is a structured 400 with zero persistence", async () => {
    const rig = setup.rigRepo.createRig("rc-rig");
    const res = await expandViaRoute(rig.id, routeMember({ runtime: "codex", remote_control: true }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/only valid when runtime is \\?"claude-code\\?"/);
    expect(db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE logical_id LIKE 'web.%'").get()).toMatchObject({ c: 0 });
  });

  it("PATH 3 - add_member: a raw `remote_control: true` fragment lands on the node and the binding", async () => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("seed")]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const added = await setup.podInstantiator.addMemberToPod(outcome.result.rigId, "dev", rawMember("added", { remote_control: true }), RIG_ROOT, { admit: admitAnyTask });
    expect(added.ok, JSON.stringify(added)).toBe(true);
    expect(column("dev.added")).toBe(1);
    expect(launchedWith("dev.added").remoteControl).toBe(true);
    expect(hostHint("dev-added@rc-rig")).toEqual({ remoteControl: true });
  });

  // A launch from the spec writes the member's CURRENT declaration, so editing the spec takes effect on
  // the next launch in BOTH directions (the same contract effort has). launchBinding is the public
  // primitive that brings an already-created node live from its member.
  it.each([
    ["withdrawn: node declared it, the member no longer does", true, false],
    ["added: node had not declared it, the member now does", false, true],
  ])("a relaunch from the spec re-syncs the persisted declaration (%s)", async (_label, before, after) => {
    const outcome = await setup.podInstantiator.materializeStructured(rawSpec([rawMember("cos", before ? { remote_control: true } : {})]), RIG_ROOT);
    expect(outcome.ok).toBe(true);
    expect(column("dev.cos")).toBe(before ? 1 : null);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.cos'").get() as { id: string }).id;
    const edited = RigSpecSchema.normalize(rawSpec([rawMember("cos", after ? { remote_control: true } : {})]));
    const pod = must(edited.pods[0]);
    const launched = await setup.podInstantiator.launchBinding({ rigId: mintRigId(rigId), rigSpec: edited, rigRoot: RIG_ROOT, pod, member: must(pod.members[0]), qualifiedId: mintLogicalId("dev.cos"), nodeId: mintNodeId(nodeId) });
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
    expect(column("dev.cos")).toBe(after ? 1 : null);
    const binding = launchedWith("dev.cos");
    if (after) expect(binding.remoteControl).toBe(true);
    else expect("remoteControl" in binding).toBe(false);
    expect(hostHint("dev-cos@rc-rig")).toEqual(after ? { remoteControl: true } : undefined);
  });

  it("PATH 4 - bootstrap instantiate-from-YAML (`rig up <spec>`): its OWN inline addNode persists it", async () => {
    const yaml = RigSpecCodec.serialize(stubOf<RigSpec>(RigSpecSchema.normalize(rawSpec([rawMember("cos", { remote_control: true }), rawMember("plain")]))));
    const outcome = await setup.podInstantiator.instantiate(yaml, RIG_ROOT);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(column("dev.cos")).toBe(1);
    expect(column("dev.plain")).toBeNull();
    expect(launchedWith("dev.cos").remoteControl).toBe(true);
    expect("remoteControl" in launchedWith("dev.plain")).toBe(false);
    expect(hostHint("dev-cos@rc-rig")).toEqual({ remoteControl: true });
    expect(hostHint("dev-plain@rc-rig")).toBeUndefined();
  });
});
