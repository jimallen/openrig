import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { seatAttachCommand } from "../src/adapters/tmux-server.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SeatSwitchClientService } from "./helpers/seat-services.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { TmuxAdapter, type TmuxClient, type TmuxWindow, type TmuxResult } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

/**
 * OPR.0.4.3.26 — VIEW-ONLY switch-client retarget. The service holds only
 * rigRepo (read) + tmuxAdapter (probe + switch); it is structurally incapable of
 * mutating routing/bindings/sessions. These tests pin the mechanism AND the
 * view-only invariant: no session/binding mutation adapter call ever fires.
 */

/** A tmux mock with every method spied so the invariant test can assert that no
 *  mutation method (createSession/killSession/sendText/sendKeys/setSessionOption)
 *  is ever invoked by the view retarget. */
function spyTmux(overrides: {
  hasSession?: boolean;
  windows?: TmuxWindow[];
  clients?: TmuxClient[];
  switchResult?: TmuxResult;
  hasSessionThrows?: Error;
} = {}) {
  const mutators = {
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    createWindow: vi.fn(() => Promise.resolve({ ok: true as const })),
  };
  const probes = {
    hasSession: vi.fn(() => Promise.resolve().then(() => {
      if (overrides.hasSessionThrows) throw overrides.hasSessionThrows;
      return overrides.hasSession ?? true;
    })),
    listWindows: vi.fn<(target: string) => Promise<{ index: number; name: string; panes: number; active: boolean }[]>>(() => Promise.resolve(overrides.windows ?? [{ index: 0, name: "main", panes: 1, active: true }])),
    listClients: vi.fn(() => Promise.resolve(overrides.clients ?? [])),
    switchClient: vi.fn<(client: string, target: string) => Promise<TmuxResult>>(() => Promise.resolve(overrides.switchResult ?? ({ ok: true as const }))),
    switchClientWindow: vi.fn<(client: string, session: string, window: number) => Promise<TmuxResult>>(() => Promise.resolve(overrides.switchResult ?? ({ ok: true as const }))),
  };
  // submitInput is the adapter's sendKeys with Enter (workspaces-43k2.69), so the sendKeys spy above sees any submit.
  const adapter = stubOf<TmuxAdapter>({ ...mutators, ...probes, get submitInput() { return submitAlias(this); } });
  return { adapter, mutators, probes };
}

function client(name: string, session: string): TmuxClient {
  return { name, session };
}

describe("SeatSwitchClientService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  });

  afterEach(() => { db.close(); });

  /** Seed a live seat whose canonical session is `dev-impl@seat-rig`. */
  function seedLiveSeat() {
    const rig = rigRepo.createRig("seat-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/project" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@seat-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    return { rig, node, session };
  }

  it("hands a session and window separately to the terminal port", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("client", "home")], windows: [{ index: 1, name: "work", panes: 1, active: true }] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });
    expect((await service.switchClient({ seatRef: "dev-impl@seat-rig", toWindow: 1 })).ok).toBe(true);
    expect(probes.switchClientWindow).toHaveBeenCalledWith("client", "dev-impl@seat-rig", 1);
    expect(probes.switchClient).not.toHaveBeenCalled();
  });

  it("retargets the single attached client to <session>:0 and returns view-only success", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("/dev/ttys003", "wrong-view")] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.result).toMatchObject({
      seat_ref: "dev-impl@seat-rig",
      session: "dev-impl@seat-rig",
      window: 0,
      client: "/dev/ttys003",
      mutated: false,
      retargeted: true,
    });
    expect(probes.switchClientWindow).toHaveBeenCalledWith("/dev/ttys003", "dev-impl@seat-rig", 0);
  });

  it("passes the bare session name to the window-listing port", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("client", "home")], windows: [{ index: 1, name: "work", panes: 1, active: true }] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });
    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig", toWindow: 1 });
    expect(result.ok).toBe(true);
    expect(probes.listWindows).toHaveBeenCalledWith("dev-impl@seat-rig");
  });

  describe("on hc (QA N5)", () => {
    it("is refused as not supported on this host: it probes nothing, and never reads as a tmux probe failure", async () => {
      seedLiveSeat();
      const { adapter, probes, mutators } = spyTmux({ clients: [client("/dev/ttys003", "wrong-view")] });
      const result = await new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), rigRepo, tmuxAdapter: adapter, host: fixedHostEnvironment({ hostKind: "hc" }), inventory: inventoryOver(db) }).switchClient({ seatRef: "dev-impl@seat-rig" });
      expect(result).toMatchObject({ ok: false, code: "not_supported_on_host" });
      if (result.ok) throw new Error("expected a refusal");
      expect(result.message).not.toMatch(/probe failed|list-clients/);
      expect(result.guidance).toContain("hc attach -- ");
      expect(result.guidance).not.toMatch(/reconcile-session/);
      for (const fn of [...Object.values(probes), ...Object.values(mutators)]) expect(fn).not.toHaveBeenCalled();
    });

    it("still resolves the seat first: an unknown seat is not found, not unsupported", async () => {
      const { adapter } = spyTmux();
      const result = await new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), rigRepo, tmuxAdapter: adapter, host: fixedHostEnvironment({ hostKind: "hc" }), inventory: inventoryOver(db) }).switchClient({ seatRef: "ghost@seat-rig" });
      expect(result).toMatchObject({ ok: false, code: "seat_not_found" });
    });

    it("control: the same seat on a tmux host still retargets", async () => {
      seedLiveSeat();
      const { adapter } = spyTmux({ clients: [client("/dev/ttys003", "wrong-view")] });
      const result = await new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) }).switchClient({ seatRef: "dev-impl@seat-rig" });
      expect(result.ok).toBe(true);
    });
  });

  it("remaining: a session disappearing before listWindows cannot supply its sibling's window", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("client", "home")] });
    const calls: string[] = [];
    const actual = new TmuxAdapter((cmd) => Promise.resolve().then(() => {
      calls.push(cmd);
      if (cmd.includes("'=dev-impl@seat-rig'")) throw new Error("can't find session: dev-impl@seat-rig");
      return "1|sibling-window|1|1\n";
    }));
    probes.listWindows.mockImplementation((target) => actual.listWindows(target));
    const result = await new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) })
      .switchClient({ seatRef: "dev-impl@seat-rig", toWindow: 1 });
    expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  it("remaining: a session disappearing after probes cannot switch the client to its sibling", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("client", "home")] });
    let movedToSibling = false;
    const actual = new TmuxAdapter((cmd) => Promise.resolve().then(() => {
      if (cmd.includes("'=dev-impl@seat-rig:0'")) throw new Error("can't find session: dev-impl@seat-rig");
      movedToSibling = true;
      return "";
    }));
    probes.switchClientWindow.mockImplementation((clientName, session, window) => actual.switchClientWindow(clientName, mintSessionName(session), window));
    const result = await new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) })
      .switchClient({ seatRef: "dev-impl@seat-rig" });
    expect(result).toMatchObject({ ok: false, code: "switch_failed" });
    expect(movedToSibling).toBe(false);
  });

  // THE money proof: a successful view retarget mutates NOTHING in OpenRig.
  it("VIEW-ONLY invariant: never calls a session/binding mutation adapter method", async () => {
    seedLiveSeat();
    const { adapter, mutators } = spyTmux({ clients: [client("/dev/ttys003", "wrong-view")] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });
    expect(result.ok).toBe(true);

    // No session lifecycle mutation, no send, no option write.
    expect(mutators.createSession).not.toHaveBeenCalled();
    expect(mutators.killSession).not.toHaveBeenCalled();
    expect(mutators.sendText).not.toHaveBeenCalled();
    expect(mutators.sendKeys).not.toHaveBeenCalled();
    expect(mutators.setSessionOption).not.toHaveBeenCalled();

    // And no binding/session mutation leaked into the DB: the session is still
    // the one registered, running, and no successor/handover rows appeared.
    const rows = db.prepare("SELECT status FROM sessions WHERE session_name = ?").all("dev-impl@seat-rig") as { status: string }[];
    expect(rows).toHaveLength(1);
    expect(must(rows[0]).status).toBe("running");
  });

  it("targets an explicit --to-window after verifying it exists", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({
      clients: [client("/dev/ttys003", "wrong-view")],
      windows: [
        { index: 0, name: "main", panes: 1, active: false },
        { index: 1, name: "logs", panes: 1, active: true },
      ],
    });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig", toWindow: 1 });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.result).toMatchObject({ session: "dev-impl@seat-rig", window: 1 });
    expect(probes.switchClientWindow).toHaveBeenCalledWith("/dev/ttys003", "dev-impl@seat-rig", 1);
  });

  it("honest window_not_found (never a raw tmux failure) for a missing --to-window", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({
      clients: [client("/dev/ttys003", "wrong-view")],
      windows: [{ index: 0, name: "main", panes: 1, active: true }],
    });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig", toWindow: 5 });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("window_not_found");
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("honest no_client error (suggest attach) when no client is attached", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("no_client");
    expect(result.guidance).toContain("tmux attach -t \\=dev-impl@seat-rig");
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("honest ambiguous_client (lists clients, never picks one) when multiple attached and no --client", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({
      clients: [client("/dev/ttys003", "a"), client("/dev/ttys007", "b")],
    });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("ambiguous_client");
    expect(result.clients).toEqual([
      { name: "/dev/ttys003", session: "a" },
      { name: "/dev/ttys007", session: "b" },
    ]);
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("--client selects the named client out of several", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({
      clients: [client("/dev/ttys003", "a"), client("/dev/ttys007", "b")],
    });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig", client: "/dev/ttys007" });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.result.client).toBe("/dev/ttys007");
    expect(probes.switchClientWindow).toHaveBeenCalledWith("/dev/ttys007", "dev-impl@seat-rig", 0);
  });

  it("client_not_found lists attached clients when --client names none of them", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("/dev/ttys003", "a")] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig", client: "/dev/ttys999" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("client_not_found");
    expect(result.clients).toEqual([{ name: "/dev/ttys003", session: "a" }]);
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("session_not_found points to routing repair (reconcile/handover) and never switches", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ hasSession: false, clients: [client("/dev/ttys003", "a")] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("session_not_found");
    expect(result.guidance).toContain("reconcile-session");
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("missing_canonical_session for a seat with no current occupant (never fresh-launch)", async () => {
    // Node exists but no running session -> current_occupant is null.
    const rig = rigRepo.createRig("seat-rig");
    rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });
    const { adapter, probes, mutators } = spyTmux({ clients: [client("/dev/ttys003", "a")] });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    // No session registered -> resolve by the logical-id form (there is no
    // canonical session name to match on yet).
    const result = await service.switchClient({ seatRef: "dev.impl@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("missing_canonical_session");
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
    expect(mutators.createSession).not.toHaveBeenCalled();
  });

  it("propagates seat_not_found for an unknown seat", async () => {
    const { adapter } = spyTmux();
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "ghost@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("seat_not_found");
  });

  it("surfaces terminal_probe_failed on an unexpected probe error (no silent switch)", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({
      hasSessionThrows: new Error("EACCES: permission denied"),
      clients: [client("/dev/ttys003", "a")],
    });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("terminal_probe_failed");
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("catches a listClients THROW as terminal_probe_failed (never leaks the raw throw, never switches)", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("/dev/ttys003", "a")] });
    // Adapter intentionally rethrows unexpected probe failures (permission/socket).
    probes.listClients.mockRejectedValueOnce(new Error("error connecting to /private/tmp/tmux-501/default (Permission denied)"));
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("terminal_probe_failed");
    expect(result.message).toContain("list-clients");
    expect(result.message).toContain("Permission denied");
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("catches a listWindows THROW (explicit --to-window) as terminal_probe_failed (never switches)", async () => {
    seedLiveSeat();
    const { adapter, probes } = spyTmux({ clients: [client("/dev/ttys003", "a")] });
    probes.listWindows.mockRejectedValueOnce(new Error("EACCES: permission denied"));
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig", toWindow: 1 });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("terminal_probe_failed");
    expect(result.message).toContain("list-windows");
    expect(probes.switchClientWindow).not.toHaveBeenCalled();
  });

  it("surfaces switch_failed when the tmux switch-client itself fails", async () => {
    seedLiveSeat();
    const { adapter } = spyTmux({
      clients: [client("/dev/ttys003", "a")],
      switchResult: { ok: false, code: "session_not_found", message: "can't find session" },
    });
    const service = new SeatSwitchClientService({ attachCommand: seatAttachCommand, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), launchObservations: new SqliteAppliedLaunchObservations(db), eventLog: new SqliteRigEventLog(db), host: fixedHostEnvironment(), rigRepo, tmuxAdapter: adapter, inventory: inventoryOver(db) });

    const result = await service.switchClient({ seatRef: "dev-impl@seat-rig" });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("switch_failed");
  });
});
