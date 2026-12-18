import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { it, expect } from "vitest";
import { verifyClaudePaneProcess } from "../src/domain/native-process-lineage.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const token = "00000000-0000-4000-8000-000000000197";
const startedAt = "Thu Oct  1 11:00:00 2026";
const autoScreen = "Restored conversation\n─────────\n❯\u00a0\n─────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n";
const modes = [
  "npm-name", "versioned", "versioned-argv-only", "versioned-comm-only", "wrong-token",
  "missing-token", "wrong-pane", "bare-shell", "unavailable", "pane-command-unavailable",
  "background", "other-semver", "unknown-both", "versioned-direct-pane", "missing-metadata",
  "ambiguous-pane", "changed-binding", "onboarding", "changed-process", "ambiguous-process",
  "changed-after-paste", "bare-shell-helper", "bare-shell-job",
  "wrong-token-post-read-error", "wrong-token-post-read-empty",
  "bare-shell-post-read-error", "bare-shell-post-read-empty",
  "bare-shell-second-process-unavailable", "bare-shell-first-process-unavailable",
  "launcher-shim", "launcher-shim-mixed-token", "launcher-shim-siblings",
  "launcher-shim-match", "launcher-shim-match-after", "launcher-shim-child-differs",
  "launcher-shim-child-differs-after", "launcher-shim-child-unparsed",
  "launcher-shim-shims-differ", "launcher-shim-child-two-sessions", "settings-single",
  "effort-separated", "effort-equals", "unknown-value-flag",
];
// The real process behind a spawning shim carries its own argv.
const shimChild: Record<string, string> = {
  "launcher-shim-match": `--settings /shim/settings.json --session-id ${token}`,
  "launcher-shim-match-after": `--session-id ${token} --settings /shim/settings.json`,
  "launcher-shim-child-differs": "--settings /shim/settings.json --session-id different",
  "launcher-shim-child-differs-after": "--session-id different --settings /shim/settings.json",
  "launcher-shim-child-unparsed": "--settings /shim/settings.json --unrecognised-flag",
  "launcher-shim-child-two-sessions": `--settings /shim/settings.json --session-id ${token} --session-id different`,
};

it.each(modes)("selector and ordinary transport: %s", async (mode) => {
  const db = createFullTestDb();
  try {
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("native-test"), node = rigRepo.addNode(rig.id, mintLogicalId("test.c"), { runtime: "claude-code" });
    const name = "test-c@native-test", session = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, session.id, "running");
    if (mode !== "missing-metadata") updateResumeToken(sessionRegistry, session.id, "claude_id", token, "scrape");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    const executable = ["versioned", "versioned-argv-only", "versioned-direct-pane"].includes(mode)
      ? "/fixture/.local/share/claude/versions/2.1.285"
      : mode === "other-semver" ? "/unrelated/2.1.285" : "/opt/claude";
    const bare = mode.startsWith("bare-shell");
    const shell = mode === "bare-shell-helper" ? "zsh" : "bash";
    const rows = [
      { pid: 100, ppid: 1, pgid: 100, tpgid: bare ? 100 : 101,
        executableName: shell, command: `-${shell}`, startedAt },
      ...(bare ? [] : [
        { pid: 101, ppid: 100, pgid: 101, tpgid: 101,
          executableName: "sh", command: "/bin/sh /fixture/launch", startedAt },
        { pid: 102, ppid: 101, pgid: mode === "background" ? 999 : 101, tpgid: 101,
          executableName: ["versioned", "versioned-comm-only", "other-semver", "versioned-direct-pane"].includes(mode) ? "2.1.285" : "claude",
          command: `${executable} --permission-mode auto ${mode === "settings-single" ? "--settings /fixture/settings.json " : ""}${mode === "missing-token" ? "" : `--session-id ${mode.startsWith("wrong-token") || mode === "launcher-shim-shims-differ" ? "different" : token}`} --name ${name}`, startedAt },
      ]),
    ];
    const extraFlag: Record<string, string> = {
      "effort-separated": "--effort high",
      "effort-equals": "--effort=high",
      "unknown-value-flag": "--unrecognised-flag high",
    };
    if (extraFlag[mode]) must(rows[2]).command += ` ${extraFlag[mode]}`;
    // The shell still owns the terminal; these children are in background groups.
    if (mode === "bare-shell-helper" || mode === "bare-shell-job") {
      rows.push({ pid: 103, ppid: 100, pgid: 103, tpgid: 100,
        executableName: mode === "bare-shell-helper" ? "gitstatusd" : "sleep",
        command: mode === "bare-shell-helper" ? "/fixture/gitstatusd" : "sleep 600", startedAt });
    }
    if (mode === "ambiguous-process") rows.push({ ...must(rows[2]), pid: 103 });
    // A launcher shim spawns (not execs) the real binary: one chain of three claude processes.
    if (mode.startsWith("launcher-shim")) {
      rows.push(
        { ...must(rows[2]), pid: 104, ppid: 102,
          command: `/shim/bin/claude --permission-mode auto --session-id ${["launcher-shim-mixed-token", "launcher-shim-shims-differ"].includes(mode) ? "different" : token} --name ${name}` },
        { ...must(rows[2]), pid: 105, ppid: mode === "launcher-shim-siblings" ? 102 : 104, command: `/shim/claude ${shimChild[mode] ?? "--settings /shim/settings.json"} --permission-mode auto` },
      );
    }
    let reads = 0;
    const listProcesses = () => {
      if (["unavailable", "unknown-both"].includes(mode)) return Promise.reject(new Error("fixture unavailable"));
      reads++;
      if ((mode === "bare-shell-second-process-unavailable" && reads === 2)
        || (mode === "bare-shell-first-process-unavailable" && reads === 1)) return Promise.reject(new Error("process sample unavailable"));
      return Promise.resolve(mode === "changed-process" && reads % 2 === 0
        ? rows.map(row => row.pid === 102 ? { ...row, startedAt: "replacement" } : row) : rows);
    };
    const calls: string[] = [];
    let paneReads = 0;
    const tmux = stubOf<TmuxAdapter>({
      hasSession: () => Promise.resolve(true),
      probeSession: () => Promise.resolve({ state: "present" }),
      getPanePid: (target: string) => Promise.resolve(mode === "wrong-pane" && target === "%1" ? 999 : 100),
      getPaneCommand: () => {
        if (["pane-command-unavailable", "unknown-both"].includes(mode)) return Promise.reject(new Error("fixture command unavailable"));
        return Promise.resolve(mode === "versioned-direct-pane" ? "2.1.285" : "sh");
      },
      listPanes: () => {
        paneReads++;
        if (paneReads > 1 && mode.endsWith("post-read-error")) return Promise.reject(new Error("later pane observation unavailable"));
        if (paneReads > 1 && mode.endsWith("post-read-empty")) return Promise.resolve([]);
        const pane = (id: string) => stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id });
        return Promise.resolve(mode === "ambiguous-pane" ? [pane("%1"), pane("%2")] : [pane("%1")]);
      },
      capturePaneContent: () => {
        if (mode === "changed-binding") seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%2" });
        return Promise.resolve(mode === "onboarding" ? "Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit"
          : bare ? "admin@fixture ~ % " : autoScreen);
      },
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: () => {
        calls.push("text");
        if (mode === "changed-after-paste") seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%2" });
        return Promise.resolve({ ok: true });
      },
      get submitInput() { return submitAlias(this); },
      sendKeys: () => { calls.push("enter"); return Promise.resolve({ ok: true }); },
    });
    const observation = await verifyClaudePaneProcess({ target: "%1", tmux, listProcesses, expectedToken: token });
    reads = 0; // Each consumer starts its own observation sequence.
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => { await Promise.resolve(); } });
    const sent = await transport.send(name, "harmless fixture message");
    const expectedSend = [
      "npm-name", "versioned", "pane-command-unavailable", "unknown-both", "versioned-direct-pane",
      "missing-token", "unavailable", "background", "other-semver", "missing-metadata",
      "versioned-argv-only", "versioned-comm-only", "launcher-shim",
      "launcher-shim-match", "launcher-shim-match-after", "launcher-shim-child-unparsed",
      "launcher-shim-child-two-sessions", "settings-single",
      "wrong-token", "wrong-token-post-read-error", "wrong-token-post-read-empty", "launcher-shim-shims-differ",
      "effort-separated", "effort-equals", "unknown-value-flag",
    ].includes(mode);
    if (bare) expect({ ok: sent.ok, calls }).toEqual({ ok: false, calls: [] });
    expect(sent.ok).toBe(expectedSend);
    expect(calls).toEqual(expectedSend ? ["text", "enter"] : mode === "changed-after-paste" ? ["text"] : []);
    // A strict process selector proves only the supplied process/token, not the DB/pane binding.
    expect(observation !== null).toBe([
      "npm-name", "versioned", "pane-command-unavailable", "versioned-direct-pane", "missing-metadata",
      "ambiguous-pane", "changed-binding", "onboarding", "changed-after-paste",
      "effort-separated", "effort-equals", "settings-single",
    ].includes(mode));
    if (expectedSend && ["unavailable", "unknown-both", "missing-token", "missing-metadata", "background", "other-semver", "versioned-argv-only", "versioned-comm-only", "launcher-shim", "launcher-shim-child-unparsed", "launcher-shim-child-two-sessions", "unknown-value-flag"].includes(mode)) {
      expect(sent.warning).toContain("without verified native identity");
    }
    // Static launch tokens alone cannot prove a different current recipient after
    // /clear. This also applies when only the shim has a parseable launch token.
    if (mode.startsWith("wrong-token") || mode === "launcher-shim-shims-differ") {
      expect(sent.warning).toContain("without verified native identity");
    }
    // A well-formed settings value is accepted by both strict and delivery identity readers.
    if (mode.startsWith("launcher-shim-match") || mode === "settings-single") expect(sent.warning ?? "").not.toContain("without verified native identity");
    if (mode.startsWith("effort-")) expect(sent.warning ?? "").not.toContain("without verified native identity");
    if (mode.startsWith("launcher-shim-child-differs")) expect(sent.error).toContain("name different conversations");
    if (mode === "launcher-shim-mixed-token") expect(sent.error).toContain("name different conversations");
    // Two children of one shim are two runtimes, not a chain.
    if (mode === "launcher-shim-siblings") expect(sent.error).toContain("Multiple Claude processes");
    reads = 0; paneReads = 0;
    const queue = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, transport, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    // Exercise the actual wake consumer without an API, scheduler, or native process.
    const performWakeSend = Reflect.get(queue, "performWakeSend") as (id: string, destination: string, sender: string) => Promise<{ classified: string }>;
    const wake = await performWakeSend.call(queue, "fixture-q197", name, "fixture-sender@native-test");
    expect(wake.classified).toBe(expectedSend ? "indeterminate" : "failed");
  } finally { db.close(); }
});
