import { admitAnyTask, TEST_SEAT_TASK_ID } from "./helpers/admit-any-task.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { tmpdir } from "node:os";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubOf } from "./helpers/tmux-stub.js";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import type { HostEnvironment } from "../src/domain/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const root = existingRigRoot("first-start");

function mockOf<T extends object, K extends keyof T>(obj: T, key: K): T[K] {
  return obj[key];
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}
const skillIds = ["development-team", "systematic-debugging", "test-driven-development", "verification-before-completion"];
const member = { id: "pi", agent_ref: "local:agent", profile: "default", runtime: "pi", model: "provider/model", cwd: root };
const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

async function failedAdd(memberOverrides?: Record<string, unknown>, podInstantiatorHost?: HostEnvironment) {
  const db = createFullTestDb();
  closers.push(() => db.close());
  const effectiveMember = { ...member, ...memberOverrides };
  const files: Record<string, string> = {
    [root]: "",
    [`${root}/agent/agent.yaml`]: `name: implementer\nversion: "1.0.0"\nresources:\n  skills:\n${skillIds.map(id => `    - id: ${id}\n      path: skills/${id}`).join("\n")}\nprofiles:\n  default:\n    uses:\n      skills: [${skillIds.join(", ")}]\nstartup:\n  files:\n    - path: role.md\n      required: true\n      delivery_hint: send_text\n`,
    [`${root}/agent/role.md`]: "Read the role and preserve the existing seat.",
    ...Object.fromEntries(skillIds.flatMap(id => [[`${root}/agent/skills/${id}`, ""], [`${root}/agent/skills/${id}/SKILL.md`, `# ${id}`]])),
  };
  let projectionBlocked = true;
  const adapter: RuntimeAdapter = {
    runtime: "pi",
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: projectionBlocked ? skillIds.map(effectiveId => ({ effectiveId, error: "EACCES: projection ancestor" })) : [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 1, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
  };
  const tmux = mockTmuxAdapter();
  const setup = createTestApp(db, {
    tmux, adapters: { pi: adapter, "claude-code": adapter }, podInstantiatorHost,
    podInstantiatorFsOps: { exists: path => path in files, readFile: path => { if (!(path in files)) throw new Error(`Missing ${path}`); return must(files[path]); } },
  });
  const rig = setup.rigRepo.createRig("first-start");
  const seeded = await setup.rigExpansionService.expand({ task: TEST_SEAT_TASK_ID, rigId: rig.id, pod: { id: "dev", label: "Dev", members: [{ id: "sibling", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }], edges: [] } });
  expect(seeded.ok).toBe(true);
  const added = await setup.podInstantiator.addMemberToPod(rig.id, "dev", effectiveMember, root, { admit: admitAnyTask });
  expect(added).toMatchObject({ ok: true, result: { node: { status: "failed", logicalId: "dev.pi" } } });
  const node = must(must(setup.rigRepo.getRig(rig.id)).nodes.find(n => n.logicalId === "dev.pi"));
  expect(db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?").get(node.id)).toBeUndefined();
  expect(mockOf(adapter, "launchHarness")).not.toHaveBeenCalled();
  const firstSession = must(setup.sessionRegistry.getSessionsForRig(rig.id).find(s => s.nodeId === node.id));
  const failure = db.prepare("SELECT * FROM events WHERE node_id = ? AND type = 'node.startup_failed'").get(node.id);
  expect(firstSession.resumeToken).toBeNull();
  setup.snapshotCapture.captureSnapshot(rig.id, "manual");
  const lifecycle = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), host: fixedHostEnvironment(), ...setup, sessionRecords: new SqliteSessionRecords(db), inventory: inventoryOver(db), tmuxAdapter: tmux }));
  // Models the separately authorized normal shell exit; no real process exists.
  tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
  const clean = await lifecycle.cleanSeat({ seatRef: "dev-pi@first-start", reason: "Projection failed before native launch; shell has exited" });
  expect(clean.ok).toBe(true);
  projectionBlocked = false;
  const request = (retryMember: Record<string, unknown> = effectiveMember) => setup.app.request(`/api/rigs/${rig.id}/nodes/dev.pi/launch`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ retryStartupFrom: { member: retryMember, rigRoot: root } }),
  });
  return { ...setup, db, rig, node, adapter, tmux, files, firstSession, failure, request, effectiveMember };
}

describe("explicit first-start retry after projection failure", () => {
  it("retries a failed first start when the route is addressed by node id", async () => {
    const f = await failedAdd();
    const response = await f.app.request(`/api/rigs/${f.rig.id}/nodes/${f.node.id}/launch`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ retryStartupFrom: { member: f.effectiveMember, rigRoot: root } }),
    });
    expect(response.status).toBe(201);
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).some((session) => session.nodeId === f.node.id)).toBe(true);
  });

  it("records the resolved restore policy on the newly launched agent session", async () => {
    const f = await failedAdd();
    const writes = vi.spyOn(SqliteSessionRecords.prototype, "setRestorePolicy");
    const launch = f.nodeLauncher.launchNode.bind(f.nodeLauncher);
    let launchedSession: string | undefined;
    vi.spyOn(f.nodeLauncher, "launchNode").mockImplementation(async (...args) => {
      const result = await launch(...args);
      if (result.ok) {
        launchedSession = result.session.id;
        f.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run("sentinel", launchedSession);
      }
      return result;
    });
    expect((await f.request()).status).toBe(201);
    expect(launchedSession).toBeDefined();
    expect(f.db.prepare("SELECT restore_policy FROM sessions WHERE id = ?").get(launchedSession)).toEqual({ restore_policy: "resume_if_possible" });
    expect(writes.mock.instances).toContain(f.sessionRegistry.sessionRecords);
    writes.mockRestore();
  });

  it("refuses retry when the latest failure for a session is not a projection failure", async () => {
    const f = await failedAdd();
    f.db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)")
      .run(f.rig.id, f.node.id, JSON.stringify({ sessionId: f.firstSession.id, error: "Native launch failed" }));
    expect((await f.request()).status).toBe(409);
  });

  // A seat's saved effort choice (rig seat set-effort reaches a never-started seat) is what its first
  // start sends; without one, the authored value just resolved, exactly as before.
  it("a first start sends the seat's saved effort choice, and keeps the authored value apart", async () => {
    const f = await failedAdd({ effort: "medium" });
    new SqliteRigRepositoryRecords(f.db).setNodeEffortChoice(f.node.id, "high");
    const res = await f.request({ ...f.effectiveMember });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(must(vi.mocked(mockOf(f.adapter, "launchHarness")).mock.calls[0])[0]).toMatchObject({ effort: "high" });
    const node = must(must(f.rigRepo.getRig(f.rig.id)).nodes.find(n => n.id === f.node.id));
    expect(node).toMatchObject({ effort: "medium", effortChoice: "high" });
  });

  it("a first start without a saved choice sends the authored effort, as before", async () => {
    const f = await failedAdd({ effort: "medium" });
    const res = await f.request();
    expect(res.status).toBe(201);
    expect(must(vi.mocked(mockOf(f.adapter, "launchHarness")).mock.calls[0])[0]).toMatchObject({ effort: "medium" });
  });

  it("the materialized-seat launch (launchBinding, used by the kernel first start) sends the saved choice too", async () => {
    const f = await failedAdd({ effort: "medium" });
    new SqliteRigRepositoryRecords(f.db).setNodeEffortChoice(f.node.id, "low");
    type LaunchInput = Parameters<typeof f.podInstantiator.launchBinding>[0];
    const member = stubOf<LaunchInput["member"]>({ id: "pi", agentRef: "local:agent", profile: "default", runtime: "pi", model: "provider/model", cwd: root, effort: "medium" });
    const pod = stubOf<LaunchInput["pod"]>({ id: "dev", label: "Dev", members: [member], edges: [] });
    const rigSpec = stubOf<LaunchInput["rigSpec"]>({ version: "0.2", name: "first-start", pods: [pod], edges: [] });
    const result = await f.podInstantiator.launchBinding({ rigId: f.rig.id, rigSpec, rigRoot: root, pod, member, qualifiedId: mintLogicalId("dev.pi"), nodeId: f.node.id });
    expect(result.status, JSON.stringify(result)).toBe("launched");
    expect(must(vi.mocked(mockOf(f.adapter, "launchHarness")).mock.calls.at(-1))[0]).toMatchObject({ effort: "low" });
  });

  // workspaces-43k2.19: an archived rig runs nothing. Both member-launch doors refuse a seat of one, asked of the domain rule.
  describe("a seat of an archived rig (workspaces-43k2.19)", () => {
    it("retryFirstStart refuses it with rig_archived and launches nothing", async () => {
      const f = await failedAdd();
      expect(f.rigRepo.archiveRig(f.rig.id)).toBe(true);
      expect(await f.podInstantiator.retryFirstStart(f.rig.id, f.node.id, f.effectiveMember, root)).toMatchObject({ ok: false, code: "rig_archived" });
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    });

    it("launchBinding (the kernel seat's first start) refuses it and launches nothing", async () => {
      const f = await failedAdd();
      expect(f.rigRepo.archiveRig(f.rig.id)).toBe(true);
      type LaunchInput = Parameters<typeof f.podInstantiator.launchBinding>[0];
      const member = stubOf<LaunchInput["member"]>({ id: "pi", agentRef: "local:agent", profile: "default", runtime: "pi", model: "provider/model", cwd: root });
      const pod = stubOf<LaunchInput["pod"]>({ id: "dev", label: "Dev", members: [member], edges: [] });
      const rigSpec = stubOf<LaunchInput["rigSpec"]>({ version: "0.2", name: "first-start", pods: [pod], edges: [] });
      const result = await f.podInstantiator.launchBinding({ rigId: f.rig.id, rigSpec, rigRoot: root, pod, member, qualifiedId: mintLogicalId("dev.pi"), nodeId: f.node.id });
      expect(result).toMatchObject({ status: "failed", code: "rig_archived" });
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    });
  });

  it("reprojects and delivers required startup on the same node without touching its sibling or history", async () => {
    const f = await failedAdd();
    const before = must(f.rigRepo.getRig(f.rig.id));
    const sibling = must(before.nodes.find(n => n.logicalId === "dev.sibling"));
    const siblingSessions = f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === sibling.id);
    const res = await f.request();
    const body = await jsonBody(res);
    expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, nodeId: f.node.id, status: "launched" } });
    const after = must(f.rigRepo.getRig(f.rig.id));
    expect(after.nodes.map(n => n.id)).toEqual(before.nodes.map(n => n.id));
    expect(after.nodes.find(n => n.id === sibling.id)).toEqual(sibling);
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === sibling.id)).toEqual(siblingSessions);
    expect(f.db.prepare("SELECT * FROM events WHERE node_id = ? AND type = 'node.startup_failed'").get(f.node.id)).toEqual(f.failure);
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).find(s => s.id === f.firstSession.id)?.startupStatus).toBe("failed");
    expect(mockOf(f.adapter, "launchHarness")).toHaveBeenCalledTimes(1);
    expect(must(vi.mocked(mockOf(f.adapter, "launchHarness")).mock.calls[0])[1].resumeToken).toBeUndefined();
    const projected = must(vi.mocked(mockOf(f.adapter, "project")).mock.calls.at(-1))[0].entries;
    expect(projected.filter(e => e.category === "skill").map(e => e.effectiveId).sort()).toEqual([...skillIds].sort());
    expect(must(vi.mocked(mockOf(f.adapter, "project")).mock.invocationCallOrder.at(-1))).toBeLessThan(must(vi.mocked(mockOf(f.adapter, "launchHarness")).mock.invocationCallOrder[0]));
    const context = f.db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?").get(f.node.id) as { projection_entries_json: string; resolved_files_json: string };
    expect((JSON.parse(context.projection_entries_json) as { category: string }[]).filter((e) => e.category === "skill")).toHaveLength(4);
    expect(JSON.parse(context.resolved_files_json)).toEqual(expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining("role.md") as string, required: true, deliveryHint: "send_text" })]));
    expect(mockOf(f.adapter, "deliverStartup")).toHaveBeenCalled();
    expect(vi.mocked(mockOf(f.adapter, "deliverStartup")).mock.calls.flatMap(call => call[0])).toEqual(expect.arrayContaining([
      expect.objectContaining({ absolutePath: `${root}/agent/role.md`, required: true, deliveryHint: "send_text" }),
    ]));
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === f.node.id).every(s => s.resumeToken === null)).toBe(true);
    expect(mockOf(f.tmux, "killSession")).not.toHaveBeenCalled();
    // Ready occupants can never be reclassified as a failed first start.
    expect((await f.request()).status).toBe(409);
    expect(mockOf(f.adapter, "launchHarness")).toHaveBeenCalledTimes(1);
  });

  it("reprojects and delivers required startup on the same node when member declares effort", async () => {
    const f = await failedAdd({ effort: "high" });
    const before = must(f.rigRepo.getRig(f.rig.id));
    const nodeBefore = must(before.nodes.find(n => n.id === f.node.id));
    expect(nodeBefore.effort).toBe("high");

    const res = await f.request();
    const body = await jsonBody(res);
    expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, nodeId: f.node.id, status: "launched" } });
    const after = must(f.rigRepo.getRig(f.rig.id));
    const nodeAfter = must(after.nodes.find(n => n.id === f.node.id));
    expect(nodeAfter.effort).toBe("high");
    expect(mockOf(f.adapter, "launchHarness")).toHaveBeenCalledTimes(1);
    expect(mockOf(f.adapter, "deliverStartup")).toHaveBeenCalled();
  });

  // remote_control: the retry relaunches the seat from the supplied member, and the launch re-writes the
  // persisted declaration from it -- so a retry that dropped (or added) the flag must be refused, or it
  // would silently rewrite what restore later reads.
  describe("remote_control", () => {
    const rcMember = { runtime: "claude-code", remote_control: true };

    it("a first-start-failed remote seat keeps the declaration on the node and relaunches with it on the binding", async () => {
      const f = await failedAdd(rcMember);
      expect(must(must(f.rigRepo.getRig(f.rig.id)).nodes.find(n => n.id === f.node.id)).remoteControl).toBe(true);
      const res = await f.request();
      const body = await jsonBody(res);
      expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, status: "launched" } });
      expect(mockOf(f.adapter, "launchHarness")).toHaveBeenCalledTimes(1);
      expect(must(vi.mocked(mockOf(f.adapter, "launchHarness")).mock.calls[0])[0]).toMatchObject({ nodeId: f.node.id, remoteControl: true });
      expect(must(must(f.rigRepo.getRig(f.rig.id)).nodes.find(n => n.id === f.node.id)).remoteControl).toBe(true);
    });

    it.each([
      ["drops it", { ...member, runtime: "claude-code" }, rcMember],
      ["adds it", { ...member, runtime: "claude-code", remote_control: true }, { runtime: "claude-code" }],
    ])("refuses a retry member that %s, without projection or launch", async (_label, retryMember, seatOverrides) => {
      const f = await failedAdd(seatOverrides);
      const changes = f.db.prepare("SELECT total_changes() AS n").get();
      const res = await f.request(retryMember);
      expect(res.status).toBe(409);
      expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
      expect(mockOf(f.adapter, "project")).toHaveBeenCalledTimes(1);
    });
  });

  // code_mode is tri-state (workspaces-vf4pb.1): true, an explicit opt-out false, or undeclared (the default-on policy decides).
  // A retry that turns an opt-out into undeclared (or the reverse) would silently start or stop the seat's Code Mode, so it is refused.
  describe("code_mode (tri-state)", () => {
    it.each([
      ["drops an explicit opt-out to undeclared", { ...member }, { code_mode: false }],
      ["adds an explicit opt-out to an undeclared seat", { ...member, code_mode: false }, {}],
    ])("refuses a retry member that %s, without projection or launch", async (_label, retryMember, seatOverrides) => {
      const f = await failedAdd(seatOverrides);
      const changes = f.db.prepare("SELECT total_changes() AS n").get();
      const res = await f.request(retryMember);
      expect({ status: res.status, body: await jsonBody(res) }).toMatchObject({ status: 409, body: { message: (expect.stringContaining("disagrees wi") as string) } });
      expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    });

    it("control: a retry with the same explicit opt-out relaunches", async () => {
      const f = await failedAdd({ code_mode: false });
      const res = await f.request();
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      expect(mockOf(f.adapter, "launchHarness")).toHaveBeenCalledTimes(1);
    });
  });

  // claude_config_dir: a retry relaunches from the member, so one naming another home (or none) would move the seat to another
  // login; refused like remote_control. The same home, in any spelling that normalises to it, relaunches.
  describe("claude_config_dir", () => {
    const home = realpathSync(tmpdir());
    it("a retry that states the same home (spelled with a trailing slash) relaunches", async () => {
      const f = await failedAdd({ runtime: "claude-code", claude_config_dir: home });
      const res = await f.request({ ...member, runtime: "claude-code", claude_config_dir: `${home}/` });
      const body = await jsonBody(res);
      expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, status: "launched" } });
    });
    // workspaces-ilu0 slice 2: the retry's agreement check expands a `~/` home against the HOST's HOME (the process HOME is not asked).
    it("a retry that spells the retained home with ~/ agrees when the host's HOME names the same folder", async () => {
      const hostHome = realpathSync(mkdtempSync(join(tmpdir(), "retry-host-home-")));
      closers.push(() => { rmSync(hostHome, { recursive: true, force: true }); });
      mkdirSync(join(hostHome, ".claude-cel"));
      const host = fixedHostEnvironment({ environment: { HOME: hostHome } });
      const f = await failedAdd({ runtime: "claude-code", claude_config_dir: join(hostHome, ".claude-cel") }, host);
      const res = await f.request({ ...member, runtime: "claude-code", claude_config_dir: "~/.claude-cel" });
      expect(res.status).toBe(201);
    });
    it.each([
      ["drops it", { ...member, runtime: "claude-code" }, { runtime: "claude-code", claude_config_dir: home }],
      ["adds it", { ...member, runtime: "claude-code", claude_config_dir: home }, { runtime: "claude-code" }],
      ["changes it", { ...member, runtime: "claude-code", claude_config_dir: `${home}/other` }, { runtime: "claude-code", claude_config_dir: home }],
    ])("refuses a retry member that %s, without projection or launch", async (_label, retryMember, seatOverrides) => {
      const f = await failedAdd(seatOverrides);
      const changes = f.db.prepare("SELECT total_changes() AS n").get();
      const res = await f.request(retryMember);
      expect({ status: res.status, body: await jsonBody(res) }).toMatchObject({ status: 409, body: { message: (expect.stringContaining("disagrees wi") as string) } });
      expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    });
  });

  describe("env_passthrough", () => {
    const names = ["DOCKER_HOST", "SSH_AUTH_SOCK"];

    it("a retry that names the same variables relaunches", async () => {
      const f = await failedAdd({ env_passthrough: names });
      const res = await f.request();
      const body = await jsonBody(res);
      expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, status: "launched" } });
      expect(f.rigRepo.getNodeEnvPassthrough(f.node.id)).toEqual(names);
    });

    it.each([
      ["drops them", { ...member }, { env_passthrough: names }],
      ["adds them", { ...member, env_passthrough: names }, {}],
      ["changes them", { ...member, env_passthrough: ["DOCKER_HOST"] }, { env_passthrough: names }],
    ])("refuses a retry member that %s, without projection or launch", async (_label, retryMember, seatOverrides) => {
      const f = await failedAdd(seatOverrides);
      const changes = f.db.prepare("SELECT total_changes() AS n").get();
      const res = await f.request(retryMember);
      expect({ status: res.status, body: await jsonBody(res) }).toMatchObject({ status: 409, body: { message: (expect.stringContaining("disagrees wi") as string) } });
      expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
      expect(mockOf(f.adapter, "project")).toHaveBeenCalledTimes(1);
    });
  });

  // OF-283: `rig seat apply-spec` rewrites the retained fields, and the retry's comparison reads the same node, so after an
  // apply the retry agrees with THAT spec (and with no other).
  describe("after rig seat apply-spec (OF-283)", () => {
    const wins = (w: number) => ({ "openai-codex": { "gpt-6-luna": { contextWindow: w } } });
    const dirs: string[] = [];
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

    async function applied() {
      const f = await failedAdd({ env_passthrough: ["OLD_NAME"], model_overrides: wins(820000) });
      const trust = mcpTrustFixture("retry-apply");
      dirs.push(trust.dir);
      mkdirSync(join(trust.dir, "spec"));
      chmodSync(join(trust.dir, "spec"), 0o755);
      const specPath = join(trust.dir, "spec", "rig.yaml");
      writeFileSync(specPath, `version: "0.2"\nname: first-start\npods:\n  - id: dev\n    label: Dev\n    members:\n      - id: pi\n        runtime: pi\n        agent_ref: local:agent\n        profile: default\n        model: provider/model\n        cwd: ${root}\n        env_passthrough: [OPENAI_API_KEY]\n        pi:\n          link_operator_models: true\n`);
      f.rigRepo.setRigSpecSource(f.rig.id, specPath);
      const lifecycle = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(f.db), ...testSeatStartupPorts(f.db), host: fixedHostEnvironment(), ...f, sessionRecords: new SqliteSessionRecords(f.db), inventory: inventoryOver(f.db), tmuxAdapter: f.tmux, mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, io: trust.io, specRoots: () => [join(trust.dir, "spec")] } }));
      const result = await lifecycle.applySpec({ seatRef: "dev-pi@first-start", yes: true, actor: "jim@host" });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, written: true });
      return f;
    }
    const specMember = { ...member, env_passthrough: ["OPENAI_API_KEY"], pi: { link_operator_models: true } };

    it("a retry that carries the applied spec's fields relaunches", async () => {
      const f = await applied();
      const res = await f.request(specMember);
      const body = await jsonBody(res);
      expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, status: "launched" } });
      expect(f.rigRepo.getNodeEnvPassthrough(f.node.id)).toEqual(["OPENAI_API_KEY"]);
      expect(f.rigRepo.getNodeModelOverrides(f.node.id)).toBeUndefined();
      expect(f.rigRepo.getNodeLinkOperatorModels(f.node.id)).toBe(true);
    });

    it("a retry that still carries the old fields is now refused", async () => {
      const f = await applied();
      const res = await f.request({ ...member, env_passthrough: ["OLD_NAME"], model_overrides: wins(820000) });
      expect({ status: res.status, body: await jsonBody(res) }).toMatchObject({ status: 409, body: { message: (expect.stringContaining("disagrees wi") as string) } });
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    });
  });

  describe("model_overrides", () => {
    const wins = (w: number) => ({ "openai-codex": { "gpt-6-luna": { contextWindow: w } } });

    it("a retry that states the same overrides relaunches", async () => {
      const f = await failedAdd({ model_overrides: wins(820000) });
      const res = await f.request({ ...member, model_overrides: wins(820000) });
      const body = await jsonBody(res);
      expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, status: "launched" } });
      expect(f.rigRepo.getNodeModelOverrides(f.node.id)).toEqual(wins(820000));
    });

    it.each([
      ["drops them", { ...member }, { model_overrides: wins(820000) }],
      ["adds them", { ...member, model_overrides: wins(820000) }, {}],
      ["changes them", { ...member, model_overrides: wins(900000) }, { model_overrides: wins(820000) }],
    ])("refuses a retry member that %s, without projection or launch", async (_label, retryMember, seatOverrides) => {
      const f = await failedAdd(seatOverrides);
      const changes = f.db.prepare("SELECT total_changes() AS n").get();
      const res = await f.request(retryMember);
      expect({ status: res.status, body: await jsonBody(res) }).toMatchObject({ status: 409, body: { message: (expect.stringContaining("disagrees wi") as string) } });
      expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
      expect(mockOf(f.adapter, "project")).toHaveBeenCalledTimes(1);
    });
  });

  describe("pi.link_operator_models (OF-279)", () => {
    const link = { pi: { link_operator_models: true } };

    it("a retry that states the same declaration relaunches", async () => {
      const f = await failedAdd(link);
      const res = await f.request({ ...member, ...link });
      const body = await jsonBody(res);
      expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, status: "launched" } });
      expect(f.rigRepo.getNodeLinkOperatorModels(f.node.id)).toBe(true);
    });

    it.each([
      ["drops it", { ...member }, link],
      ["adds it", { ...member, ...link }, {}],
    ])("refuses a retry member that %s, without projection or launch", async (_label, retryMember, seatOverrides) => {
      const f = await failedAdd(seatOverrides);
      const changes = f.db.prepare("SELECT total_changes() AS n").get();
      const res = await f.request(retryMember);
      expect({ status: res.status, body: await jsonBody(res) }).toMatchObject({ status: 409, body: { message: (expect.stringContaining("disagrees wi") as string) } });
      expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
      expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
      expect(mockOf(f.adapter, "project")).toHaveBeenCalledTimes(1);
    });
  });

  it.each(["present", "unknown"])("refuses %s liveness without effects", async state => {
    const f = await failedAdd();
    vi.mocked(mockOf(f.tmux, "probeSession")).mockResolvedValue(state === "present" ? { state: "present" } : { state: "transport_unavailable", cause: "transport failure" });
    const changes = f.db.prepare("SELECT total_changes() AS n").get();
    expect((await f.request()).status).toBe(409);
    expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    expect(mockOf(f.adapter, "project")).toHaveBeenCalledTimes(1);
  });

  it("refuses a seat change during asynchronous liveness checks", async () => {
    const f = await failedAdd();
    vi.mocked(mockOf(f.tmux, "probeSession")).mockImplementation(() => {
      f.db.prepare("UPDATE nodes SET model = 'other/model' WHERE id = ?").run(f.node.id);
      return Promise.resolve({ state: "absent" });
    });
    const res = await f.request();
    expect(res.status).toBe(409);
    expect(await jsonBody(res)).toMatchObject({ message: "Seat changed during recovery checks; inspect it before retrying." });
    expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    expect(mockOf(f.adapter, "project")).toHaveBeenCalledTimes(1);
  });

  it.each(["resume", "native", "late-failure", "changed-spec", "changed-member", "changed-effort", "overrides"])("refuses %s without projection or launch", async control => {
    const f = await failedAdd();
    if (control === "resume") updateResumeToken(f.sessionRegistry, f.firstSession.id, "pi", "native-id");
    if (control === "native") f.db.prepare("UPDATE occupant_tenures SET native_session_id_at_boot = 'native-id' WHERE node_id = ?").run(f.node.id);
    if (control === "late-failure") f.db.prepare("UPDATE events SET payload = ? WHERE node_id = ? AND type = 'node.startup_failed'").run(JSON.stringify({ type: "node.startup_failed", nodeId: f.node.id, sessionId: f.firstSession.id, error: "Harness launch failed" }), f.node.id);
    if (control === "changed-spec") {
      const specPath = `${root}/agent/agent.yaml`;
      const spec = f.files[specPath];
      if (spec === undefined) throw new Error(`fixture is missing ${specPath}`);
      f.files[specPath] = spec + "\n# changed\n";
    }
    const changes = f.db.prepare("SELECT total_changes() AS n").get();
    const res = await f.request(
      control === "changed-member" ? { ...member, model: "different/model" } :
      control === "changed-effort" ? { ...member, effort: "high" } :
      control === "overrides" ? { ...member, startup: { files: [] } } : member
    );
    expect(res.status).toBe(409);
    expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(mockOf(f.adapter, "launchHarness")).not.toHaveBeenCalled();
    expect(mockOf(f.adapter, "project")).toHaveBeenCalledTimes(1);
  });
});
