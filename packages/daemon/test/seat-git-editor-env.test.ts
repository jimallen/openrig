import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
// workspaces-0ik2: non-interactive GIT_EDITOR / GIT_SEQUENCE_EDITOR defaults across every managed seat env path.
// Choice: `true` for both GIT_EDITOR and GIT_SEQUENCE_EDITOR on all non-interactive agent runtimes
// (`claude-code`, `codex`, `pi`, `agy`, `stub`), never overriding a value the user or seat already set,
// and never forcing defaults on bare human `"terminal"` seats.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { seatEnvironment } from "../src/adapters/hc-seat.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { buildPiChildEnv } from "../src/adapters/pi-runner-protocol.js";
import { buildPiTuiChildPlan } from "../src/adapters/pi-tui-launch.js";
import { composeClaudeManagedLaunch } from "../src/adapters/sqlite-claude-managed-launch.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { seatRestartEnv } from "../src/domain/seat-restart-env.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SuccessorSessionLauncher } from "../src/domain/successor-session-launcher.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  restoreDaemonFixtureEnvironment(new Map(Object.entries(savedEnv)));
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeTmuxDouble(overrides: Partial<TmuxAdapter> = {}): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: () => Promise.resolve({ ok: true }),
    killSession: () => Promise.resolve({ ok: true }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    hasSession: () => Promise.resolve(false),
    sendText: () => Promise.resolve({ ok: true }),
    sendKeys: () => Promise.resolve({ ok: true }),
    getDefaultShell: () => Promise.resolve("/bin/sh"),
    holdPane: () => Promise.resolve({ ok: true }),
    signalPaneProcess: () => Promise.resolve({ ok: true }),
    getPaneCommand: () => Promise.resolve("sh"),
    capturePaneContent: () => Promise.resolve(""),
    isPaneDead: () => Promise.resolve(true),
    ...overrides,
  });
}

describe("workspaces-0ik2: non-interactive GIT_EDITOR and GIT_SEQUENCE_EDITOR across seat environments", () => {
  it("NodeLauncher sets GIT_EDITOR=true and GIT_SEQUENCE_EDITOR=true for agent runtimes, skips terminal, and preserves user/seat overrides", async () => {
    const agentRuntimes = ["pi", "codex", "claude-code", "agy", "stub"] as const;

    for (const runtime of agentRuntimes) {
      const db = createFullTestDb();
      const composed = composeRigRepository(db);
      const rig = composed.repository.createRig(`rig-${runtime}`);
      const cwd = makeTempDir(`0ik2-cwd-${runtime}-`);
      const codexHome = makeTempDir(`0ik2-codex-shared-${runtime}-`);
      const node = composed.repository.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime, cwd });
      expect(node.id).toBeTruthy();

      const captured: (Record<string, string> | undefined)[] = [];
      const tmux = makeTmuxDouble({
        createSession: (_name, _cwd, env): Promise<TmuxResult> => {
          captured.push(env);
          return Promise.resolve({ ok: true });
        },
      });
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const launcher = composeNodeLauncher(composed, {
        db,
        sessionRegistry,
        sessionRecords,
        eventBus: new EventBus(new SqliteRigEventLog(db)),
        seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        launchGenerations: testLaunchGenerations(db),
        tmuxAdapter: tmux,
        host: launchHostOf(tmux),
        sessionEnv: { CODEX_HOME: codexHome },
        cwdFs: nodeCwdFs,
        projectRigFiles: nodeProjectRigFiles,
        credentialFiles: TMP_CREDENTIAL_FILES,
        codexSeatHomeFs: nodeCodexSeatHomeFs,
      });

      const res = await launcher.launchNode(rig.id, mintLogicalId("dev.impl"));
      expect(res.ok, runtime).toBe(true);
      const launchedEnv = captured[0];
      expect(launchedEnv?.["GIT_EDITOR"], runtime).toBe("true");
      expect(launchedEnv?.["GIT_SEQUENCE_EDITOR"], runtime).toBe("true");
      db.close();
    }

    // Bare human `"terminal"` seat: interactive shell — must NOT force non-interactive defaults.
    {
      const db = createFullTestDb();
      const composed = composeRigRepository(db);
      const rig = composed.repository.createRig("rig-terminal");
      const cwd = makeTempDir("0ik2-cwd-terminal-");
      composed.repository.addNode(rig.id, mintLogicalId("dev.shell"), { role: "worker", runtime: "terminal", cwd });
      const captured: (Record<string, string> | undefined)[] = [];
      const tmux = makeTmuxDouble({
        createSession: (_name, _cwd, env): Promise<TmuxResult> => {
          captured.push(env);
          return Promise.resolve({ ok: true });
        },
      });
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const launcher = composeNodeLauncher(composed, {
        db,
        sessionRegistry,
        sessionRecords,
        eventBus: new EventBus(new SqliteRigEventLog(db)),
        seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        launchGenerations: testLaunchGenerations(db),
        tmuxAdapter: tmux,
        host: launchHostOf(tmux),
        cwdFs: nodeCwdFs,
        projectRigFiles: nodeProjectRigFiles,
        credentialFiles: TMP_CREDENTIAL_FILES,
        codexSeatHomeFs: nodeCodexSeatHomeFs,
      });

      const res = await launcher.launchNode(rig.id, mintLogicalId("dev.shell"));
      expect(res.ok).toBe(true);
      const launchedEnv = captured[0];
      expect(launchedEnv).not.toHaveProperty("GIT_EDITOR");
      expect(launchedEnv).not.toHaveProperty("GIT_SEQUENCE_EDITOR");
      db.close();
    }

    // Precedence: user ambient env (host.environment), sessionEnv, and runtimeSessionEnv are never overridden.
    {
      const db = createFullTestDb();
      const composed = composeRigRepository(db);
      const rig = composed.repository.createRig("rig-override");
      const cwd = makeTempDir("0ik2-cwd-override-");
      composed.repository.addNode(rig.id, mintLogicalId("dev.pi"), { role: "worker", runtime: "pi", cwd });
      composed.repository.addNode(rig.id, mintLogicalId("dev.claude"), { role: "worker", runtime: "claude-code", cwd });
      const captured: (Record<string, string> | undefined)[] = [];
      const tmux = makeTmuxDouble({
        createSession: (_name, _cwd, env): Promise<TmuxResult> => {
          captured.push(env);
          return Promise.resolve({ ok: true });
        },
      });
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const launcher = composeNodeLauncher(composed, {
        db,
        sessionRegistry,
        sessionRecords,
        eventBus: new EventBus(new SqliteRigEventLog(db)),
        seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        launchGenerations: testLaunchGenerations(db),
        tmuxAdapter: tmux,
        host: { ...launchHostOf(tmux), environment: () => ({ GIT_EDITOR: "nano" }) },
        sessionEnv: { GIT_SEQUENCE_EDITOR: "session-seq" },
        runtimeSessionEnv: { "claude-code": { GIT_EDITOR: "claude-ed", GIT_SEQUENCE_EDITOR: "claude-seq" } },
        cwdFs: nodeCwdFs,
        projectRigFiles: nodeProjectRigFiles,
        credentialFiles: TMP_CREDENTIAL_FILES,
        codexSeatHomeFs: nodeCodexSeatHomeFs,
      });

      // pi: host ambient GIT_EDITOR ("nano") omitted from overlay so inherited value wins; sessionEnv GIT_SEQUENCE_EDITOR kept.
      expect((await launcher.launchNode(rig.id, mintLogicalId("dev.pi"))).ok).toBe(true);
      const piEnv = captured[0];
      expect(piEnv).not.toHaveProperty("GIT_EDITOR");
      expect(piEnv?.["GIT_SEQUENCE_EDITOR"]).toBe("session-seq");

      // claude-code: runtimeSessionEnv wins for both keys.
      expect((await launcher.launchNode(rig.id, mintLogicalId("dev.claude"))).ok).toBe(true);
      const claudeEnv = captured[1];
      expect(claudeEnv?.["GIT_EDITOR"]).toBe("claude-ed");
      expect(claudeEnv?.["GIT_SEQUENCE_EDITOR"]).toBe("claude-seq");
      db.close();
    }
  });

  it("SuccessorSessionLauncher sets GIT_EDITOR=true and GIT_SEQUENCE_EDITOR=true on handover, skips terminal, and preserves overrides", async () => {
    const cwd = makeTempDir("0ik2-succ-");
    const runHandover = async (
      runtime: "pi" | "terminal",
      opts?: {
        hostEnv?: Record<string, string>;
        sessionEnv?: Record<string, string>;
        runtimeSessionEnv?: Record<string, Record<string, string>>;
      },
    ) => {
      const db = createFullTestDb();
      const discoveryRepo = new SqliteDiscoveryRepository(db);
      const captured: (Record<string, string> | undefined)[] = [];
      const tmux = makeTmuxDouble({
        listPanes: vi.fn().mockResolvedValue([{ id: "%1", index: 0, cwd, width: 80, height: 24, active: true }]),
        respawnPane: (_target, _cmd, respawnOpts): Promise<TmuxResult> => {
          captured.push(respawnOpts?.env);
          return Promise.resolve({ ok: true });
        },
      });
      const fakeAdapter = stubOf<RuntimeAdapter>({
        launchHarness: () => Promise.resolve({ ok: true, resumeToken: "tok-1" }),
        checkReady: () => Promise.resolve({ ready: true }),
      });
      const launcher = new SuccessorSessionLauncher(tmux, discoveryRepo, { monotonicClock: { nowMs: () => Date.now() },
        host: { ...launchHostOf(tmux), environment: () => opts?.hostEnv ?? {} },
        sessionEnv: opts?.sessionEnv ?? {},
        runtimeSessionEnv: opts?.runtimeSessionEnv ?? {},
        credentialFiles: TMP_CREDENTIAL_FILES,
        runtimeAdapters: { pi: fakeAdapter, terminal: fakeAdapter },
        seatCwdFault: () => null,
        sleep: () => Promise.resolve(),
      });
      const res = await launcher.createSuccessor({
        node: {
          id: mintNodeId("node-1"),
          runtime,
          cwd,
          remoteControl: false,
        },
        departingSessionName: mintSessionName("dev-impl@rig"),
        beforeReplacement: () => { return; },
      });
      db.close();
      expect(res.ok).toBe(true);
      return captured[0];
    };

    const defaultEnv = await runHandover("pi");
    expect(defaultEnv?.["GIT_EDITOR"]).toBe("true");
    expect(defaultEnv?.["GIT_SEQUENCE_EDITOR"]).toBe("true");

    const terminalEnv = await runHandover("terminal");
    expect(terminalEnv).not.toHaveProperty("GIT_EDITOR");
    expect(terminalEnv).not.toHaveProperty("GIT_SEQUENCE_EDITOR");

    const preservedEnv = await runHandover("pi", {
      hostEnv: { GIT_EDITOR: "vim" },
      runtimeSessionEnv: { pi: { GIT_SEQUENCE_EDITOR: "custom-seq" } },
    });
    expect(preservedEnv).not.toHaveProperty("GIT_EDITOR");
    expect(preservedEnv?.["GIT_SEQUENCE_EDITOR"]).toBe("custom-seq");
  });

  it("seatRestartEnv + hc seatEnvironment defaults agent respawns, skips terminal, and preserves daemon/user overrides", () => {
    const baseSources = {
      sessionEnv: { PATH: "/usr/bin:/bin", OPENRIG_HOME: "/h/.openrig" },
      runtimeSessionEnv: {},
      host: fixedHostEnvironment(),
      runtimeOf: (id: Readonly<Record<string, string>>) => (id["OPENRIG_NODE_ID"] === "n-term" ? "terminal" : "codex"),
    };

    const agentRestart = seatRestartEnv({ OPENRIG_NODE_ID: "n-codex", OPENRIG_SESSION_NAME: "impl@rig" }, baseSources);
    expect(agentRestart["GIT_EDITOR"]).toBe("true");
    expect(agentRestart["GIT_SEQUENCE_EDITOR"]).toBe("true");
    const hcAgent = seatEnvironment(agentRestart, { PATH: "/usr/bin:/bin" });
    expect(hcAgent.env["GIT_EDITOR"]).toBe("true");
    expect(hcAgent.env["GIT_SEQUENCE_EDITOR"]).toBe("true");

    const termRestart = seatRestartEnv({ OPENRIG_NODE_ID: "n-term", OPENRIG_SESSION_NAME: "human@rig" }, baseSources);
    expect(termRestart).not.toHaveProperty("GIT_EDITOR");
    expect(termRestart).not.toHaveProperty("GIT_SEQUENCE_EDITOR");

    // Daemon/user ambient GIT_EDITOR="nano" is preserved through seatRestartEnv + hc seatEnvironment.
    const daemonWithUserEditor = { PATH: "/usr/bin:/bin", GIT_EDITOR: "nano" };
    const preservedRestart = seatRestartEnv(
      { OPENRIG_NODE_ID: "n-codex", OPENRIG_SESSION_NAME: "impl@rig" },
      { ...baseSources, host: fixedHostEnvironment({ environment: daemonWithUserEditor }) },
    );
    expect(preservedRestart).not.toHaveProperty("GIT_EDITOR");
    expect(preservedRestart["GIT_SEQUENCE_EDITOR"]).toBe("true");
    const hcPreserved = seatEnvironment(preservedRestart, daemonWithUserEditor);
    expect(hcPreserved.env["GIT_EDITOR"]).toBe("nano");
    expect(hcPreserved.env["GIT_SEQUENCE_EDITOR"]).toBe("true");
  });

  it("Pi runner (RPC buildPiChildEnv and TUI buildPiTuiChildPlan) defaults unset/blank git editors to true and preserves user/seat overrides", () => {
    const defaulted = buildPiChildEnv({ PATH: "/usr/bin:/bin" }, { agentDir: "/a", sessionsDir: "/s" });
    expect(defaulted["GIT_EDITOR"]).toBe("true");
    expect(defaulted["GIT_SEQUENCE_EDITOR"]).toBe("true");

    const blankReset = buildPiChildEnv(
      { PATH: "/usr/bin:/bin", GIT_EDITOR: "", GIT_SEQUENCE_EDITOR: "   " },
      { agentDir: "/a", sessionsDir: "/s" },
    );
    expect(blankReset["GIT_EDITOR"]).toBe("true");
    expect(blankReset["GIT_SEQUENCE_EDITOR"]).toBe("true");

    const preserved = buildPiChildEnv(
      { PATH: "/usr/bin:/bin", GIT_EDITOR: "code --wait", GIT_SEQUENCE_EDITOR: "custom-seq" },
      { agentDir: "/a", sessionsDir: "/s" },
    );
    expect(preserved["GIT_EDITOR"]).toBe("code --wait");
    expect(preserved["GIT_SEQUENCE_EDITOR"]).toBe("custom-seq");

    const tuiAssets = makeTempDir("0ik2-pi-tui-");
    const plan = buildPiTuiChildPlan({
      sessionName: "build-impl@eztrack",
      stateRoot: tuiAssets,
      cwd: tuiAssets,
      trust: "no-approve",
      launchId: "launch-1",
      assetsDir: tuiAssets,
      exists: () => true,
      sourceEnv: { PATH: "/usr/bin:/bin", GIT_EDITOR: "user-ed" },
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.env["GIT_EDITOR"]).toBe("user-ed");
      expect(plan.env["GIT_SEQUENCE_EDITOR"]).toBe("true");
    }
  });

  it.skipIf(process.platform === "win32")(
    "ClaudeManagedLaunch (/usr/bin/env -i) defaults unset/empty git editors to true and preserves pane-shell values with spaces",
    async () => {
      const root = makeTempDir("0ik2-claude-managed-");
      const bin = path.join(root, "bin");
      const cwd = path.join(root, "cwd");
      const home = path.join(root, "home");
      fs.mkdirSync(bin, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      const executable = path.join(bin, "claude");
      fs.writeFileSync(
        executable,
        `#!${process.execPath}\nif (process.argv.includes('--help')) console.log('--permission-mode <mode> (choices: "acceptEdits", "auto", "default")'); else console.log(JSON.stringify({ GIT_EDITOR: process.env.GIT_EDITOR ?? null, GIT_SEQUENCE_EDITOR: process.env.GIT_SEQUENCE_EDITOR ?? null }));\n`,
        { mode: 0o755 },
      );

      const db = createFullTestDb();
      const composed = composeRigRepository(db);
      const rig = composed.repository.createRig("rig-claude");
      const node = composed.repository.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code", cwd });
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      registry.registerSession(node.id, mintSessionName("dev-impl@rig-claude"), "initial", "gen-1", true, false);
      seedSeatBinding(registry, node.id, { tmuxSession: mintSessionName("dev-impl@rig-claude"), tmuxPane: "%1" });

      const managed = composeClaudeManagedLaunch(db, { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, {}, () => [], createNodeCliProbe());
      const prepared = await managed.prepare({ nodeId: node.id, session: "dev-impl@rig-claude", pane: "%1" }, "auto");
      const cmd = prepared.command(["--permission-mode", "auto"]);

      const unsetOut: unknown = JSON.parse(
        execFileSync("/bin/sh", ["-c", cmd], {
          encoding: "utf8",
          timeout: 5000,
          env: { PATH: "/usr/bin:/bin" },
        }),
      );
      expect(unsetOut).toEqual({ GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" });

      const overrideOut: unknown = JSON.parse(
        execFileSync("/bin/sh", ["-c", cmd], {
          encoding: "utf8",
          timeout: 5000,
          env: { PATH: "/usr/bin:/bin", GIT_EDITOR: "code --wait", GIT_SEQUENCE_EDITOR: "" },
        }),
      );
      expect(overrideOut).toEqual({ GIT_EDITOR: "code --wait", GIT_SEQUENCE_EDITOR: "true" });
      db.close();
    },
  );

  it("real git rebase --continue completes non-interactively under the composed Pi child env, while bare git commit still aborts fast", () => {
    const root = makeTempDir("0ik2-git-rebase-");
    const piEnv = buildPiChildEnv({ PATH: process.env["PATH"], HOME: root }, { agentDir: path.join(root, "agent"), sessionsDir: path.join(root, "sessions") });
    const gitEnv = { ...GIT_ENV, ...piEnv };
    const runGit = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });

    runGit("init", "-b", "main");
    fs.writeFileSync(path.join(root, "f.txt"), "base\n");
    runGit("add", "f.txt");
    runGit("commit", "-m", "base");
    runGit("checkout", "-b", "feat");
    fs.writeFileSync(path.join(root, "f.txt"), "feat\n");
    runGit("add", "f.txt");
    runGit("commit", "-m", "feat work");
    runGit("checkout", "main");
    fs.writeFileSync(path.join(root, "f.txt"), "main\n");
    runGit("add", "f.txt");
    runGit("commit", "-m", "main work");
    runGit("checkout", "feat");

    // Rebase hits a conflict.
    expect(() => runGit("rebase", "main")).toThrow();

    // Resolve and continue with stdin closed: succeeds immediately without opening an interactive editor.
    fs.writeFileSync(path.join(root, "f.txt"), "resolved\n");
    runGit("add", "f.txt");
    runGit("rebase", "--continue");
    expect(runGit("log", "-1", "--pretty=%s").trim()).toBe("feat work");

    // Bare `git commit --allow-empty` without `-m` still fails fast instead of creating an empty commit.
    expect(() => runGit("commit", "--allow-empty")).toThrow(/empty commit message/i);
  });
});
