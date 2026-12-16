import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeReconciler } from "../src/adapters/sqlite-reconciler-records.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { clearSeatBinding, seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// OF-69: launch refuses a seat folder that does not exist, so the fixture seats get a real one.
const INERT_DIR = existingRigRoot("inert");

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

// Actual registry, reconciliation, launch and guard code; all terminal/file I/O
// is injected. No real tmux server, shell command or runtime is started.
async function fixture() {
  const db = new Database(":memory:"); databases.push(db); migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("fixture");
  const nodes = Object.fromEntries(["old", "worker", "sibling"].map((name, i) => {
    const node = rigRepo.addNode(rig.id, mintLogicalId(name), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(`${name}@fixture`));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: `%${String(i)}` });
    return [name, node];
  }));
  // The old server is gone. The sibling represents an unrelated live target.
  const panes = new Map([["sibling@fixture", "%2"]]);
  const commands: string[] = [], files: Map<string, string> = new Map();
  let serial = 0;
  const hooks: { write?: (path: string) => void; exec?: (command: string) => void } = {};
  const tmux = new TmuxAdapter(command => {
    commands.push(command); hooks.exec?.(command);
    if (command.includes("#{pane_current_command}")) return Promise.resolve("bash");
    if (command.startsWith("tmux new-session")) { panes.set("worker@fixture", "%0"); return Promise.resolve(""); }
    if (command.startsWith("tmux has-session") || command.startsWith("tmux list-panes")) {
      // Both exact session probes (=name) and window-targeted pane listings
      // (=name:) address the same canonical session in the fixture server.
      const name = /-t '([^']+)'/.exec(command)?.[1]?.replace(/^=/, "").replace(/:$/, "");
      if (!name || !panes.has(name)) return Promise.reject(Error("can't find session"));
      const pane = panes.get(name);
      if (pane === undefined) return Promise.reject(Error("pane missing"));
      return Promise.resolve(command.startsWith("tmux list-panes") ? `${pane}|0|/inert|80|24|1\n` : "");
    }
    return Promise.resolve("");
  }, {
    tmpName: () => `/inert/script-${String(++serial)}`, bufferName: () => "fixture",
    writeFile: (path, content) => { files.set(path, content); hooks.write?.(path); return Promise.resolve(); },
    unlink: path => { files.delete(path); return Promise.resolve(); },
  });
  const guard = composeSeatDeliveryGuard(db, name => resolveGuardTarget(db, name)); tmux.deliveryGuard = guard;
  const deps = { seatWriter: new SqliteSeatWriter(db, sessionRegistry), db, rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux };
  expect(await composeReconciler(db, deps).reconcile(rig.id)).toMatchObject({ detached: 2, errors: [] });
  const retained = () => ({
    nodes: db.prepare("SELECT * FROM nodes ORDER BY id").all(),
    bindings: db.prepare("SELECT * FROM bindings ORDER BY id").all(),
    sessions: db.prepare("SELECT * FROM sessions ORDER BY id").all(),
    tenures: db.prepare("SELECT * FROM occupant_tenures ORDER BY id").all(),
  });
  const oldBinding = sessionRegistry.getBindingForNode(must(nodes["old"]).id);
  const siblingBinding = sessionRegistry.getBindingForNode(must(nodes["sibling"]).id);
  const oldSessions = sessionRegistry.getSessionsForRig(rig.id);
  // Restore clears ONLY the selected node's binding before NodeLauncher. The
  // other detached binding still owns its historical %0 value.
  await guard.lifecycle([must(nodes["worker"]).id], async () => {
    clearSeatBinding(sessionRegistry, must(nodes["worker"]).id);
    guard.rebindLifecycle(must(nodes["worker"]).id);
    expect(await composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, host: fixedHostEnvironment(), ...deps, launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, db }).launchNode(rig.id, mintLogicalId("worker"), {
      cwd: INERT_DIR, sessionName: mintSessionName("worker@fixture"),
    })).toMatchObject({ ok: true, binding: { tmuxPane: "%0" } });
  });
  expect(sessionRegistry.getBindingForNode(must(nodes["old"]).id)).toEqual(oldBinding);
  expect(sessionRegistry.getBindingForNode(must(nodes["sibling"]).id)).toEqual(siblingBinding);
  // Other seats' rows are untouched. The launched seat's own parked row is superseded by the launch (SEAT-INV-3, workspaces-5rq6), as restore's
  // clearStaleState supersedes it before NodeLauncher in production.
  const after = sessionRegistry.getSessionsForRig(rig.id);
  for (const session of oldSessions) {
    if (session.nodeId === must(nodes["worker"]).id) expect(after.find((row) => row.id === session.id)?.status).toBe("superseded");
    else expect(after).toContainEqual(session);
  }
  expect(oldSessions.filter((session) => session.nodeId === must(nodes["worker"]).id).length).toBeGreaterThan(0);
  expect(oldSessions.filter((session) => session.nodeId !== must(nodes["worker"]).id).length).toBeGreaterThan(0);
  expect(guard.maybeTarget("%0")).toBeNull();
  commands.length = 0;
  return { db, nodes, sessionRegistry, guard, tmux, commands, files, panes, hooks, retained };
}

describe("shell launch after cold pane reuse (#141)", () => {
  it.each([false, true])("preserves the named lifecycle target through paste and Enter (callback=%s)", async callback => {
    const f = await fixture(), before = f.retained();
    let checks = 0;
    const result = await f.guard.lifecycle([must(f.nodes["worker"]).id], () =>
      f.tmux.sendShellCommand("worker@fixture", "codex resume 'retained-thread'", callback ? () => { checks++; } : undefined));
    expect(result).toEqual({ ok: true });
    const pastes = f.commands.filter(c => c.includes("paste-buffer"));
    expect(pastes).toHaveLength(1); expect(pastes[0]).toContain("-t '%0'");
    expect(f.commands.filter(c => c.includes("send-keys"))).toEqual(["tmux send-keys -t '%0' 'Enter'"]);
    expect(checks).toBe(callback ? 2 : 0);
    expect(f.retained()).toEqual(before);
  });

  it("also preserves a node-id selector and leaves an unrelated sibling usable", async () => {
    const f = await fixture(), before = f.retained();
    expect(await f.tmux.sendShellCommand(must(f.nodes["worker"]).id, "inert launch")).toEqual({ ok: true });
    expect(await f.tmux.sendShellCommand("sibling@fixture", "inert launch")).toEqual({ ok: true });
    expect(f.commands.filter(c => c.includes("send-keys"))).toEqual([
      "tmux send-keys -t '%0' 'Enter'", "tmux send-keys -t '%2' 'Enter'",
    ]);
    expect(f.retained()).toEqual(before);
  });

  it.each(["detached", "running"])("still refuses a bare pane shared with a %s record", async status => {
    const f = await fixture(), before = f.retained();
    f.db.prepare("UPDATE sessions SET status=? WHERE node_id=?").run(status, must(f.nodes["old"]).id);
    expect(await f.tmux.sendShellCommand("%0", "must not send")).toMatchObject({ ok: false, code: "guard_target_unknown" });
    expect(f.commands).toEqual([]); expect(f.files.size).toBe(0);
    expect(f.retained().bindings).toEqual(before.bindings);
  });

  it("refuses an unknown target or a session whose live pane does not match its binding", async () => {
    const f = await fixture();
    expect(await f.tmux.sendShellCommand("unknown@fixture", "must not send")).toMatchObject({ ok: false });
    f.panes.set("worker@fixture", "%2");
    expect(await f.tmux.sendShellCommand("worker@fixture", "must not send")).toMatchObject({ ok: false });
    expect(f.commands.every(c => c.includes("list-panes"))).toBe(true);
    expect(f.files.size).toBe(0);
  });

  it("still refuses a session name bound to two nodes", async () => {
    const f = await fixture();
    seedSeatBinding(f.sessionRegistry, must(f.nodes["sibling"]).id, { tmuxSession: "worker@fixture" });
    expect(await f.tmux.sendShellCommand("worker@fixture", "must not send")).toMatchObject({ ok: false, code: "guard_target_unknown" });
    expect(f.commands).toEqual([]); expect(f.files.size).toBe(0);
  });

  it("does not bypass an enabled guard on the named target", async () => {
    const f = await fixture();
    await f.guard.set(must(f.nodes["worker"]).id, true, "fixture", "draft");
    expect(await f.tmux.sendShellCommand("worker@fixture", "must not send")).toMatchObject({ ok: false, code: "typing_guard_enabled" });
    expect(f.commands).toEqual([]); expect(f.files.size).toBe(0);
    expect(await f.tmux.sendShellCommand("sibling@fixture", "inert launch")).toEqual({ ok: true });
  });

  it.each(["script", "payload", "load", "paste"].flatMap(boundary => [
    { boundary, sourceInPane: false }, { boundary, sourceInPane: true },
  ]))("fences an occupant replacement during $boundary preparation (source=$sourceInPane)", async ({ boundary, sourceInPane }) => {
    const f = await fixture();
    const replace = () => f.db.prepare(`INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind)
      VALUES ('replacement',?,100,'replacement','adopt')`).run(must(f.nodes["worker"]).id);
    let writes = 0;
    f.hooks.write = () => { writes++; if ((boundary === "script" && writes === 1) || (boundary === "payload" && writes === 2)) replace(); };
    f.hooks.exec = command => { if ((boundary === "load" && command.includes("load-buffer")) || (boundary === "paste" && command.includes("paste-buffer"))) replace(); };
    expect(await f.tmux.sendShellCommand("worker@fixture", "old command", undefined, { sourceInPane })).toMatchObject({ ok: false, code: "guard_target_changed" });
    expect(f.commands.filter(c => c.includes("paste-buffer"))).toHaveLength(boundary === "paste" ? 1 : 0);
    expect(f.commands.some(c => c.includes("send-keys"))).toBe(false);
    expect(f.files.size).toBe(0);
  });
});
