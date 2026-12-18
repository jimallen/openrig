// @gate-subprocess-targets: packages/cli/src/index.ts, packages/daemon/src/index.ts
import { it, expect } from "vitest";
import Database from "better-sqlite3";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { listNativeProcesses, nativeProcessListerOf, observeClaudeDelivery } from "../src/domain/native-process-lineage.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { hcTerminalName, SEAT_LABEL } from "../src/adapters/hc-host.js";
import { prepareHermeticEnv } from "./helpers/hermetic-env.js";
import { spawnScenarioDaemon, runRig } from "./helpers/scenario-daemon.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// Real daemon, CLI, SQLite and a private hc core (the daemon finds it through HC_SOCKET). The scripted process exits
// normally on /exit; this checks terminal preservation, not provider authentication.
// process.title / foreground-process evidence here is bound to Linux.
it.runIf(process.platform === "linux" && !!findHc())("launch does not call an exited agent already running in its preserved shell", async () => {
  const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env["PATH"], TERM: "xterm-256color" } });
  const rigBin = resolve(dirname(fileURLToPath(import.meta.url)), "../../cli/dist/bin-wrapper.js");
  let scratch: HcScratch | undefined;
  let daemon: Awaited<ReturnType<typeof spawnScenarioDaemon>> | undefined;
  let db: Database.Database | undefined;
  let shellPid: number | undefined;
  const name = "dev-build@launch-exit";
  const terminal = () => must(scratch).client().call<{ address: string; pid: number; foreground?: { name?: string } | null }>("terminal.get", { terminal: hcTerminalName(name) });
  /** The terminal's foreground program as hc reports it on its sweep; the shell itself while no child holds the tty. */
  const foreground = async () => (await terminal()).foreground?.name;
  const type = (text: string) => must(scratch).client().call("terminal.send", { terminal: hcTerminalName(name), text });
  async function until(predicate: () => boolean | Promise<boolean>) {
    const bound = waitBound(200 * 50);
    for (let i = 0; i < bound.attempts(200); i++) {
      if (await predicate()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw waitTimedOut("fixture did not settle", bound);
  }
  try {
    scratch = startHcScratch();
    daemon = await spawnScenarioDaemon({ ...scaffold, env: { ...scaffold.env, HC_SOCKET: scratch.socketPath } }, { rigBin });
    db = new Database(join(scaffold.stateDir, "scenario.db"));
    db.pragma("busy_timeout = 5000");
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db)), sessions = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigs.createRig("launch-exit");
    const node = rigs.addNode(rig.id, mintLogicalId("dev.build"), { role: "build", runtime: "claude-code" });
    await scratch.client().call("terminal.run", {
      argv: ["/bin/bash", "--noprofile", "--norc"], name: hcTerminalName(name), labels: { [SEAT_LABEL]: name },
      cwd: scaffold.root, no_parent: true, no_notify: true, outlive_parent: true,
    });
    const { address: pane, pid } = await terminal();
    shellPid = pid;
    const ready = join(scaffold.root, "agent.pid");
    const script = join(scaffold.root, "agent.mjs");
    writeFileSync(script, `import {writeFileSync} from 'node:fs'; import {createInterface} from 'node:readline';
process.title='claude'; writeFileSync(${JSON.stringify(ready)},String(process.pid));
createInterface({input:process.stdin}).on('line',line=>{if(line==='/exit')process.exit(0);});\n`);
    await type(`node '${script}'`);
    await until(async () => existsSync(ready) && (await foreground()) === "claude");
    const agentPid = Number(readFileSync(ready, "utf8"));
    const session = sessions.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessions, session.id, "running");
    seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: name, terminalAddress: pane });
    type SnapPayload = Parameters<SqliteSnapshotRepository["createSnapshot"]>[2];
    const snapshot = new SqliteSnapshotRepository(db).createSnapshot(rig.id, "manual", stubOf<SnapPayload>({
      rig: stubOf<SnapPayload["rig"]>({ id: rig.id, name: rig.name }), nodes: must(rigs.getRig(rig.id)).nodes,
      sessions: sessions.getSessionsForRig(rig.id), edges: [], checkpoints: {},
    }));
    const args = ["launch", rig.id, "--seats", node.logicalId, "--snapshot-id", snapshot.id, "--json"];
    const live = await runRig(args, daemon.readEnv, rigBin);
    expect(live.code, JSON.stringify(live)).toBe(0);
    expect((JSON.parse(live.stdout) as { alreadyRunning?: unknown }).alreadyRunning).toEqual([{ nodeId: node.id, logicalId: node.logicalId }]);

    await type("/exit");
    await until(() => {
      try { process.kill(agentPid, 0); return false; } catch { return true; }
    });
    // hc's sweep reports the shell as the foreground again a moment after the agent is gone.
    await until(async () => (await foreground()) === "bash");
    expect(await foreground()).toBe("bash");
    const observed = await observeClaudeDelivery({ target: pane, tmux: { getPanePid: (target) => new HcAdapter(must(scratch).client(), { clock: systemClock, monotonicClock: nodeMonotonicClock }).getPanePid(target) }, listProcesses: nativeProcessListerOf(createNodeProcessTable()) });
    const rows = await listNativeProcesses(createNodeProcessTable());
    const root = rows.find(row => row.pid === shellPid);
    expect(observed.state, JSON.stringify({ observed, root, children: rows.filter(row => row.ppid === shellPid || row.pgid === root?.tpgid), binding: sessions.getBindingForNode(node.id), node: must(rigs.getRig(rig.id)).nodes[0] })).toBe("idle_shell");
    const exited = await runRig(args, daemon.readEnv, rigBin);
    console.log("EXITED_AGENT_RECEIPT", JSON.stringify({ live, exited, pane, agentPid }));
    expect(exited.code, JSON.stringify(exited)).not.toBe(0);
    const result = JSON.parse(exited.stdout) as { ok: boolean; error?: string; message?: string; alreadyRunning?: unknown[] };
    expect(result.ok).toBe(false);
    expect(result.alreadyRunning ?? []).toEqual([]);
    expect(JSON.stringify(result)).toMatch(/session alive, agent not running/i);
    const human = await runRig(args.filter(a => a !== "--json"), daemon.readEnv, rigBin);
    expect(human.code).not.toBe(0);
    expect(human.stderr).toMatch(/session alive, agent not running/i);
    expect(human.stderr).toContain("restart the agent");
    expect(human.stdout).not.toMatch(/Already running|Launched:/);
    expect(await foreground()).toBe("bash");
  } finally {
    db?.close();
    try {
      if (shellPid) {
        // Let the preserved fixture shell finish its exit/history writes before
        // the helper removes HOME. No production pane is touched by this test.
        await new HcAdapter(must(scratch).client(), { clock: systemClock, monotonicClock: nodeMonotonicClock }).killSession(name);
        await until(() => {
          try { process.kill(must(shellPid), 0); return false; } catch { return true; }
        });
      }
    } finally {
      try {
        if (daemon) await daemon.stop(); else scaffold.cleanup();
      } finally { scratch?.cleanup(); }
    }
  }
}, 60_000);
