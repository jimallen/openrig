// #188 — the snapshot refresh's private Claude probe (`rigged-refresh-*`) must not outlive the probe.
// Real ResumeMetadataRefresher + real TmuxAdapter + real SeatDeliveryGuard over a fixture DB; only the
// tmux executor is faked, as a tiny in-memory tmux server. No real tmux is touched.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
/** A minimal tmux: sessions with one pane each; pane ids count up from `firstPane` like a fresh server. */
class FakeTmux {
  private firstPane: number;
  sessions: Map<string, { id: string; pane: string; created: number }> = new Map();
  commands: string[] = [];
  listPanesFails = false;
  onCommand?: (command: string) => void;
  private nextPane: number;
  private nextSession = 1;
  private clock = 1_790_000_000;
  constructor(firstPane = 0) {
    this.firstPane = firstPane;
    this.nextPane = firstPane;
  }

  /** The server dies and a new one starts: no sessions, ids and pane ids count from the start again. */
  resetServer(): void { this.sessions.clear(); this.nextSession = 1; this.nextPane = this.firstPane; }

  /** Another client creates an unrelated session. */
  create(name: string): void {
    this.sessions.set(name, { id: `$${String(this.nextSession++)}`, pane: `%${String(this.nextPane++)}`, created: this.clock++ });
  }

  exec = (command: string): Promise<string> => {
    try {
      return Promise.resolve(this.execSync(command));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };

  private execSync(command: string): string {
    this.commands.push(command);
    this.onCommand?.(command);
    // Native list-panes uses an exact session/window target (=name:), while
    // has-session uses =name; immutable tmux ids retain their literal spelling.
    const target = /-t '([^']+)'/.exec(command)?.[1]?.replace(/^=/, "").replace(/:.*$/, "");
    const byTarget = () => [...this.sessions.entries()].find(([name, s]) => name === target || s.pane === target || s.id === target);
    if (command.startsWith("tmux new-session")) {
      const name = must(must(/-s '([^']+)'/.exec(command))[1]);
      if (this.sessions.has(name)) throw new Error(`duplicate session: ${name}`);
      this.create(name);
      const made = must(this.sessions.get(name));
      if (!command.includes(" -P")) return "";
      return command.includes("session_created") ? `${made.id} ${String(made.created)}\n` : `${made.id}\n`;
    }
    if (command.startsWith("tmux list-panes")) {
      if (this.listPanesFails) throw new Error("list-panes: transient failure");
      const found = byTarget();
      if (!found) throw new Error(`can't find session: ${target ?? "undefined"}`);
      return `${found[1].pane}|0|/tmp|80|24|1\n`;
    }
    if (command.startsWith("tmux display-message") && command.includes("session_id")) return `${byTarget()?.[1].id ?? ""}\n`;
    if (command.startsWith("tmux display-message") && command.includes("pane_current_command")) return byTarget() ? "zsh\n" : "";
    if (command.startsWith("tmux capture-pane")) return byTarget() ? "user@host ~ % \n" : "";
    if (command.startsWith("tmux if-shell -F")) {
      // Real tmux expands the format against the target session, then runs one branch in the same command.
      const found = byTarget();
      if (!found) throw new Error(`can't find session: ${target ?? "undefined"}`);
      const wantName = /#\{==:#\{session_name\},([^}]+)\}/.exec(command)?.[1];
      const wantCreated = /#\{==:#\{session_created\},(\d+)\}/.exec(command)?.[1];
      if (found[0] === wantName && String(found[1].created) === wantCreated) { this.sessions.delete(found[0]); return ""; }
      return "kept\n";
    }
    if (command.startsWith("tmux kill-session")) {
      const found = byTarget();
      if (!found) throw new Error(`can't find session: ${target ?? "undefined"}`);
      this.sessions.delete(found[0]);
      return "";
    }
    return "";
  }

  /** Kill `name` and start a different session under the same name (new id and pane). */
  replace(name: string): void {
    this.sessions.delete(name);
    this.create(name);
  }

  probes(): string[] { return [...this.sessions.keys()].filter((name) => name.startsWith("rigged-refresh-")); }
}

const fileOps: TmuxFileOps = {
  writeFile: async () => { await Promise.resolve(); }, unlink: async () => { await Promise.resolve(); },
  tmpName: () => "/nonexistent/openrig-test-buffer", bufferName: () => "openrig-test-buffer",
};

describe("#188 snapshot refresh probe cleanup", () => {
  it("reports a missing target for each target-dependent fake tmux command", async () => {
    const tmux = new FakeTmux();
    for (const command of ["tmux list-panes", "tmux if-shell -F", "tmux kill-session"]) {
      await expect(tmux.exec(command)).rejects.toThrow("can't find session: undefined");
    }
  });

  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  });
  afterEach(() => db.close());

  /** A Claude seat with a resume token, as `rig down` hands it to the refresher. */
  function claudeSeat(pane: string | null) {
    const rig = rigRepo.createRig("first-project-claude");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.check"), { role: "checker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-check@first-project-claude"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: mintSessionName("dev-check@first-project-claude"), ...(pane ? { tmuxPane: pane } : {}) });
    return { sessionId: session.id, sessionName: mintSessionName("dev-check@first-project-claude"), runtime: "claude-code", resumeType: "claude_id", resumeToken: "tok-1", cwd: "/tmp" };
  }

  async function runProbeLifecycle(tmux: FakeTmux, seatName: string) {
    const adapter = new TmuxAdapter(tmux.exec, fileOps);
    adapter.deliveryGuard = composeSeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    const probeSession = `rigged-refresh-${adapter.sessionNameFrom(seatName)}-${Date.now().toString(36)}`;
    const create = await adapter.createProbeSession(probeSession, "/tmp");
    if (!create.ok) return;
    try {
      await adapter.sendMessage(probeSession, " probe");
      await adapter.submitInput(probeSession);
    } finally {
      await adapter.killSession(probeSession);
    }
  }

  it("workspaces-nh8w: ResumeMetadataRefresher.refresh never spawns a rigged-refresh-* tmux probe session", async () => {
    const tmux = new FakeTmux(40);
    const adapter = new TmuxAdapter(tmux.exec, fileOps);
    adapter.deliveryGuard = composeSeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    const seat = claudeSeat("%7");
    const refresher = new ResumeMetadataRefresher({
      workingDirectory: () => "/tmp",
      claudeConfigDir: undefined,
      host: fixedHostEnvironment(),
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: adapter,
      sleep: async () => { await Promise.resolve(); },
      homeDir: "/tmp",
      clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    await refresher.refresh([seat]);
    expect(tmux.commands.some((c) => c.startsWith("tmux new-session") && c.includes("rigged-refresh-"))).toBe(false);
    expect(tmux.probes()).toEqual([]);
  });

  it("control: a probe whose pane is its own is killed after the probe", async () => {
    const tmux = new FakeTmux(40);
    const seat = claudeSeat("%7");
    await runProbeLifecycle(tmux, seat.sessionName);

    expect(tmux.commands.some((c) => c.startsWith("tmux new-session") && c.includes("rigged-refresh-"))).toBe(true);
    expect(tmux.probes()).toEqual([]);
  });

  it("a fresh server reuses a stale seat binding's pane id: the probe must still be removed", async () => {
    // The seats' tmux server died; the rig records (and the binding's pane id %1) persisted. The new
    // server numbers panes from %0 again, so the probe's own pane can carry the stale binding's id.
    const tmux = new FakeTmux(1);
    const seat = claudeSeat("%1");
    await runProbeLifecycle(tmux, seat.sessionName);

    expect(tmux.probes()).toEqual([]);
  });

  it("negative control: a managed record that claims the probe's pane mid-probe is never killed, and refresh does not throw", async () => {
    const tmux = new FakeTmux(40);
    const seat = claudeSeat("%7");
    tmux.onCommand = (command) => {
      if (!command.startsWith("tmux send-keys")) return;
      const [name, probe] = must([...tmux.sessions.entries()].find(([n]) => n.startsWith("rigged-refresh-")));
      const rig = rigRepo.createRig("adopter");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.adopted"), { role: "worker", runtime: "claude-code" });
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: probe.pane });
    };
    await expect(runProbeLifecycle(tmux, seat.sessionName)).resolves.toBeUndefined();

    expect(tmux.probes()).toHaveLength(1);
    expect(tmux.commands.some((c) => c.startsWith("tmux kill-session"))).toBe(false);
  });

  it("negative control: a record naming only the probe's pane mid-probe refuses the kill as a result; refresh does not throw", async () => {
    const tmux = new FakeTmux(40);
    const seat = claudeSeat("%7");
    tmux.onCommand = (command) => {
      if (!command.startsWith("tmux send-keys")) return;
      const probe = must([...tmux.sessions.values()].find((_, i) => must([...tmux.sessions.keys()][i]).startsWith("rigged-refresh-")));
      const rig = rigRepo.createRig("stale-writer");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.stale"), { role: "worker", runtime: "claude-code" });
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: mintSessionName("dev-stale@stale-writer"), tmuxPane: probe.pane });
    };
    await expect(runProbeLifecycle(tmux, seat.sessionName)).resolves.toBeUndefined();

    expect(tmux.probes()).toHaveLength(1);
    expect(tmux.commands.some((c) => c.startsWith("tmux kill-session"))).toBe(false);
  });

  it("negative control: a probe whose pane changed is never killed, and refresh does not throw", async () => {
    const tmux = new FakeTmux(40);
    const seat = claudeSeat("%7");
    tmux.onCommand = (command) => {
      if (!command.startsWith("tmux send-keys")) return;
      const probe = must([...tmux.sessions.entries()].find(([n]) => n.startsWith("rigged-refresh-")))[1];
      probe.pane = "%99";
    };
    await expect(runProbeLifecycle(tmux, seat.sessionName)).resolves.toBeUndefined();

    expect(tmux.probes()).toHaveLength(1);
    expect(tmux.commands.some((c) => c.startsWith("tmux kill-session"))).toBe(false);
  });

  it("rollback control (a): a probe adopted by a managed record while its pane is observed is never killed", async () => {
    const tmux = new FakeTmux(40);
    const seat = claudeSeat("%7");
    tmux.onCommand = (command) => {
      const name = /list-panes -t '=(rigged-refresh-[^':]+):'/.exec(command)?.[1];
      if (!name || tmux.sessions.get(name) === undefined) return;
      const rig = rigRepo.createRig("adopter");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.adopted"), { role: "worker", runtime: "claude-code" });
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: must(tmux.sessions.get(name)).pane });
    };
    await expect(runProbeLifecycle(tmux, seat.sessionName)).resolves.toBeUndefined();

    expect(tmux.probes()).toHaveLength(1);
    expect(tmux.commands.some((c) => c.startsWith("tmux kill-session"))).toBe(false);
  });

  it("rollback control (b): a different session that took the probe's name before rollback is never killed", async () => {
    const tmux = new FakeTmux(40);
    tmux.listPanesFails = true;
    const seat = claudeSeat("%7");
    let replacement: { id: string; pane: string } | undefined;
    tmux.onCommand = (command) => {
      const name = /list-panes -t '=(rigged-refresh-[^':]+):'/.exec(command)?.[1];
      if (!name || replacement) return;
      tmux.replace(name);
      replacement = { ...must(tmux.sessions.get(name)) };
    };
    await expect(runProbeLifecycle(tmux, seat.sessionName)).resolves.toBeUndefined();

    const [name] = tmux.probes();
    expect(name).toBeDefined();
    expect(tmux.sessions.get(must(name))).toEqual(replacement);
  });

  it("rollback control (c): after a server reset, an unrelated session that reuses the saved id is never killed", async () => {
    const tmux = new FakeTmux(40);
    tmux.listPanesFails = true;
    const seat = claudeSeat("%7");
    tmux.onCommand = (command) => {
      if (!command.includes('list-panes -t \'=rigged-refresh-') || tmux.sessions.has("unrelated")) return;
      tmux.resetServer();
      tmux.create("unrelated"); // the new server hands out the helper's id again
    };
    await expect(runProbeLifecycle(tmux, seat.sessionName)).resolves.toBeUndefined();

    expect(tmux.sessions.get("unrelated")?.id).toBe("$1");
  });

  it("allocation that cannot prove its pane is still removed (failure before the probe's try)", async () => {
    const tmux = new FakeTmux(40);
    tmux.listPanesFails = true;
    const seat = claudeSeat("%7");
    await runProbeLifecycle(tmux, seat.sessionName);

    expect(tmux.probes()).toEqual([]);
    // The rollback targets the id the create returned, and tmux checks the name and creation time in the
    // same command; it never kills by name.
    expect(tmux.commands.filter((c) => c.startsWith("tmux kill-session"))).toEqual([]);
    expect(tmux.commands.filter((c) => c.startsWith("tmux if-shell"))).toEqual([
      expect.stringMatching(/^tmux if-shell -F -t '\$\d+' '#\{&&:#\{==:#\{session_name\},rigged-refresh-[^}]+\},#\{==:#\{session_created\},\d+\}\}'/),
    ]);
  });
});
