import { systemClock } from "../src/adapters/system-clock.js";
// workspaces-iefen: classify known runtime launch-failure lines into fixed codes + fixed operator guidance
// without storing raw pane bytes, capture groups, or unverified patterns.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { AgyRuntimeAdapter, type AgyAdapterFsOps } from "../src/adapters/agy-runtime-adapter.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { stubSeatSidecarPath } from "../src/adapters/stub-runner-protocol.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { classifyLaunchFailurePane, formatLaunchFailureDiagnosis } from "../src/domain/launch-failure-classification.js";
import { boundedReadinessCode } from "../src/domain/launch-failure-report.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { StartupInput } from "../src/domain/startup-orchestrator.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";

const YL92_CLAUDE_FIXTURE = readFileSync(new URL("./fixtures/claude-2.1.337-ready-yl92.txt", import.meta.url), "utf8");
const FAKE_TOKEN = ["gh", "p_AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("");

function makeMemFs(initial: Record<string, string> = {}): { files: Map<string, string>; fsOps: AgyAdapterFsOps } {
  const files: Map<string, string> = new Map(Object.entries(initial));
  const fsOps: AgyAdapterFsOps = {
    readFile: (name) => {
      const value = files.get(name);
      if (value === undefined) throw new Error(`ENOENT: ${name}`);
      return value;
    },
    writeFile: (name, value) => { files.set(name, value); },
    exists: (name) => files.has(name) || [...files.keys()].some((key) => key.startsWith(`${name}/`)),
    mkdirp: () => { return; },
    readdir: () => [],
    listFiles: () => [],
  };
  return { files, fsOps };
}

function makeTmux(overrides: Partial<TmuxAdapter> = {}): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hasSession: vi.fn(() => Promise.resolve(true)),
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    getPaneCommand: vi.fn(() => Promise.resolve("node")),
    getPanePid: vi.fn(() => Promise.resolve(12345)),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    ...overrides,
  });
}

async function runStartupScenario(opts: {
  runtime: "pi" | "stub" | "agy" | "claude-code" | "codex";
  paneContent: string;
  paneCommand?: string | undefined;
  piMode?: "exit" | "timeout" | undefined;
  piExitCode?: number | undefined;
  stubMode?: "exit" | "timeout" | undefined;
  readinessCode?: string | undefined;
  readinessReason?: string | undefined;
  tmuxOverrides?: Partial<TmuxAdapter> | undefined;
}) {
  const db = createFullTestDb();
  try {
    const composedRigRepo = composeRigRepository(db);
    const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("iefen-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: opts.runtime });
    const sessionName = mintSessionName("r01-impl");
    const session = sessionRegistry.registerSession(node.id, sessionName);
    forceSessionStatus(sessionRegistry, session.id, "running");

    const { files, fsOps } = makeMemFs({ "/runner.js": "" });
    const piStatePath = piSeatPaths("/state/pi", sessionName).runnerStatePath;
    const stubStatePath = stubSeatSidecarPath("/work");
    const exitedJson = JSON.stringify({
      ready: false,
      launchId: "launch-iefen",
      updatedAt: "2026-12-13T00:00:00Z",
      exited: { code: opts.piExitCode ?? 78, at: "2026-12-13T00:00:00Z" },
    });

    const tmux = makeTmux({
      sendShellCommand: vi.fn(() => {
        if (opts.runtime === "pi" && (opts.piMode ?? "exit") === "exit") files.set(piStatePath, exitedJson);
        if (opts.runtime === "stub" && (opts.stubMode ?? "exit") === "exit") files.set(stubStatePath, exitedJson);
        return Promise.resolve({ ok: true as const });
      }),
      getPaneCommand: vi.fn(() => Promise.resolve(opts.paneCommand ?? (opts.runtime === "agy" ? "zsh" : "node"))),
      capturePaneContent: vi.fn(() => Promise.resolve(opts.paneContent)),
      ...opts.tmuxOverrides,
    });

    let adapter: RuntimeAdapter;
    if (opts.runtime === "pi") {
      adapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps,
        stateRoot: "/state/pi",
        runnerEntryPath: "/runner.js",
        newLaunchId: () => "launch-iefen",
        sleep: () => Promise.resolve(),
      });
    } else if (opts.runtime === "stub") {
      adapter = new StubRuntimeAdapter({
        tmux,
        fsOps,
        workspaceRepository: createNodeWorkspaceRepository(),
        runnerEntryPath: "/runner.js",
        newLaunchId: () => "launch-iefen",
        sleep: () => Promise.resolve(),
      });
    } else if (opts.runtime === "agy") {
      adapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps,
        stateRoot: "/state/agy",
        statusHookPath: "/hook.mjs",
        newLaunchId: () => "launch-iefen",
        sleep: () => Promise.resolve(),
        readinessAttempts: 5,
        readinessPollMs: 1,
      });
    } else {
      adapter = {
        runtime: opts.runtime,
        listInstalled: () => Promise.resolve([]),
        project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
        deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
        launchHarness: () => Promise.resolve({ ok: true as const }),
        checkReady: () => Promise.resolve({
          ready: false,
          code: opts.readinessCode ?? "returned_to_shell",
          reason: opts.readinessReason ?? "The probe pane returned to a shell instead of staying inside the runtime.",
        }),
      };
    }

    const orch = composeStartupOrchestrator(composedRigRepo, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      db,
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      guardedRead: nodeGuardedReadOps,
      sessionRecords: sessionRegistry.sessionRecords,
      eventBus: new EventBus(new SqliteRigEventLog(db)),
      tmuxAdapter: tmux,
      sleep: () => Promise.resolve(),
      listProcesses: () => Promise.resolve([]),
    });

    const input: StartupInput = {
      rigId: rig.id,
      nodeId: node.id,
      sessionId: session.id,
      binding: {
        id: "b1",
        nodeId: node.id,
        tmuxSession: sessionName,
        tmuxWindow: null,
        tmuxPane: null,
        updatedAt: timeTextOf(""),
        cwd: "/work",
      },
      adapter,
      plan: {
        runtime: opts.runtime,
        cwd: "/work",
        entries: [],
        startup: { files: [], actions: [] },
        conflicts: [],
        noOps: [],
        diagnostics: [],
      },
      resolvedStartupFiles: [],
      startupActions: [],
      isRestore: false,
      readinessTimeoutMs: 50,
    };

    const result = await orch.startNode(input);
    const payloads = (
      db.prepare("SELECT payload FROM events WHERE type = 'node.startup_failed' AND node_id = ?").all(node.id) as { payload: string }[]
    ).map((r) => r.payload);
    const serialized = db.serialize();
    return { result, payloads, serialized };
  } finally {
    db.close();
  }
}

describe("workspaces-iefen: boundedReadinessCode preserves classified shell-exit and model-selection codes", () => {
  it("preserves returned_to_shell and model_selection_gate instead of collapsing them to unknown", () => {
    expect(boundedReadinessCode("returned_to_shell")).toBe("returned_to_shell");
    expect(boundedReadinessCode("model_selection_gate")).toBe("model_selection_gate");
  });

  it("Codex model_selection_gate timeout records code=model_selection_gate without pane bytes", async () => {
    const marker = "IEFEN_MODEL_PICKER_SENTINEL";
    const { result, payloads, serialized } = await runStartupScenario({
      runtime: "codex",
      paneCommand: "codex",
      paneContent: `1. gpt-5.4\n2. gpt-5.3 ${marker}\n`,
      readinessCode: "model_selection_gate",
      readinessReason: "Codex is waiting for model selection before the session can become interactive.",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=readiness_timeout code=model_selection_gate]");
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain(marker);
    expect(serialized.includes(Buffer.from(marker))).toBe(false);
  });
});

describe("workspaces-iefen: classifies the 7 verified launch-failure codes with fixed guidance and zero pane leakage", () => {
  it.each([
    {
      label: "Pi login_missing (pre-launch credential gate)",
      runtime: "pi" as const,
      piExitCode: 78,
      marker: "IEFEN_PI_CRED_PROVIDER",
      pane: `[pi-runner] ERROR launch: No Pi credential for provider IEFEN_PI_CRED_PROVIDER in this managed seat; the launch is refused before Pi starts. ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "login_missing",
      expectedGuidanceSnippet: "pi.operator_login_dir",
    },
    {
      label: "Pi login_missing (RPC No API key found, runner timeout)",
      runtime: "pi" as const,
      piMode: "timeout" as const,
      marker: "IEFEN_PI_RPC_PROVIDER",
      pane: `[pi-runner] ERROR rpc: No API key found for IEFEN_PI_RPC_PROVIDER. ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_not_ready]",
      expectedCode: "login_missing",
      expectedGuidanceSnippet: "pi.operator_login_dir",
    },
    {
      label: "Stub login_missing (TUI/scenario no seat login fixture)",
      runtime: "stub" as const,
      piExitCode: 1,
      marker: "IEFEN_STUB_LOGIN_REF",
      pane: `[stub-runner] ERROR IEFEN_STUB_LOGIN_REF no seat login ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "login_missing",
      expectedGuidanceSnippet: "Sign the seat in",
    },
    {
      label: "Pi operator_login_invalid (RPC operator login prefix)",
      runtime: "pi" as const,
      piExitCode: 78,
      marker: "IEFEN_OP_LOGIN_DIR_RPC",
      pane: `[pi-runner] ERROR launch: operator login: the operator's auth.json (/home/IEFEN_OP_LOGIN_DIR_RPC/auth.json) cannot be inspected (ENOENT); not linking. ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "operator_login_invalid",
      expectedGuidanceSnippet: "pi.operator_login_dir",
    },
    {
      label: "Pi operator_login_invalid (TUI form without operator login prefix)",
      runtime: "pi" as const,
      piExitCode: 78,
      marker: "IEFEN_OP_LOGIN_DIR_TUI",
      pane: `[pi-runner] ERROR launch: not linking this seat to the operator's auth.json: /home/IEFEN_OP_LOGIN_DIR_TUI/auth.json mode 0644 ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "operator_login_invalid",
      expectedGuidanceSnippet: "pi.operator_login_dir",
    },
    {
      label: "Pi seat_credential_refused",
      runtime: "pi" as const,
      piExitCode: 78,
      marker: "IEFEN_SEAT_CRED_SYMLINK",
      pane: `[pi-runner] ERROR launch: seat credential file: /state/IEFEN_SEAT_CRED_SYMLINK/auth.json is a symlink ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "seat_credential_refused",
      expectedGuidanceSnippet: "ownership/permission",
    },
    {
      label: "Pi binary_not_found (spawn ENOENT)",
      runtime: "pi" as const,
      piExitCode: 127,
      marker: "IEFEN_PI_SPAWN_PATH",
      pane: `[pi-runner] ERROR failed to spawn pi: spawn /opt/IEFEN_PI_SPAWN_PATH/${FAKE_TOKEN}/pi ENOENT`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "binary_not_found",
      expectedGuidanceSnippet: "not found on the seat's PATH",
    },
    {
      label: "Claude binary_not_found (zsh command not found on returned_to_shell)",
      runtime: "claude-code" as const,
      paneCommand: "zsh",
      marker: "IEFEN_CLAUDE_PATH_SENTINEL",
      pane: `$ claude --settings /tmp/IEFEN_CLAUDE_PATH_SENTINEL\nzsh: command not found: claude\n${FAKE_TOKEN}\n$ `,
      expectedCheck: "[check=readiness_timeout code=returned_to_shell]",
      expectedCode: "binary_not_found",
      expectedGuidanceSnippet: "not found on the seat's PATH",
    },
    {
      label: "Codex binary_not_found (dash /bin/sh not found on returned_to_shell)",
      runtime: "codex" as const,
      paneCommand: "sh",
      marker: "IEFEN_CODEX_PATH_SENTINEL",
      pane: `/tmp/IEFEN_CODEX_PATH_SENTINEL.sh: 1: codex: not found\n${FAKE_TOKEN}\n$ `,
      expectedCheck: "[check=readiness_timeout code=returned_to_shell]",
      expectedCode: "binary_not_found",
      expectedGuidanceSnippet: "not found on the seat's PATH",
    },
    {
      label: "agy binary_not_found (fast-fail process_at_shell on command not found)",
      runtime: "agy" as const,
      paneCommand: "zsh",
      marker: "IEFEN_AGY_PATH_SENTINEL",
      pane: `zsh: command not found: agy\nIEFEN_AGY_PATH_SENTINEL ${FAKE_TOKEN}\n$ `,
      expectedCheck: "[check=process_at_shell]",
      expectedCode: "binary_not_found",
      expectedGuidanceSnippet: "not found on the seat's PATH",
    },
    {
      label: "Pi runtime_version_incompatible (runner capability diagnostic)",
      runtime: "pi" as const,
      piExitCode: 1,
      marker: "IEFEN_OLD_PI_PATH",
      pane: `[pi-runner] Pi invoked as /opt/IEFEN_OLD_PI_PATH/pi (version 0.73.1; exact executable path unknown) rejects the managed --name/--approve flags. ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "runtime_version_incompatible",
      expectedGuidanceSnippet: "@earendil-works/pi-coding-agent",
    },
    {
      label: "Pi runtime_version_incompatible (ANSI child stderr Unknown options: --name)",
      runtime: "pi" as const,
      piExitCode: 1,
      marker: "IEFEN_OLD_PI_STDERR",
      pane: `\x1b[31m[pi:err] Error: Unknown options: --name, --no-approve IEFEN_OLD_PI_STDERR ${FAKE_TOKEN}\x1b[0m`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "runtime_version_incompatible",
      expectedGuidanceSnippet: "@earendil-works/pi-coding-agent",
    },
    {
      label: "Pi extension_missing (rig-body guard missing)",
      runtime: "pi" as const,
      piExitCode: 127,
      marker: "IEFEN_EXT_PATH",
      pane: `[pi-runner] ERROR launch: the rig-body guard extension is missing (/opt/IEFEN_EXT_PATH/guard.cjs); not starting Pi without it ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "extension_missing",
      expectedGuidanceSnippet: "Pi extension asset is missing",
    },
    {
      label: "Pi extension_missing (TUI bridge missing)",
      runtime: "pi" as const,
      piExitCode: 127,
      marker: "IEFEN_BRIDGE_PATH",
      pane: `[pi-runner] ERROR launch: not starting interactive Pi TUI without openrig-tui-bridge.mjs (/opt/IEFEN_BRIDGE_PATH/bridge.mjs); not starting Pi without it ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "extension_missing",
      expectedGuidanceSnippet: "Pi extension asset is missing",
    },
    {
      label: "Pi seat_config_invalid (model_overrides refusal)",
      runtime: "pi" as const,
      piExitCode: 78,
      marker: "IEFEN_MODEL_OVR_PATH",
      pane: `[pi-runner] ERROR launch: model_overrides: /state/IEFEN_MODEL_OVR_PATH/models.json is a symlink ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "seat_config_invalid",
      expectedGuidanceSnippet: "launch configuration",
    },
    {
      label: "Pi seat_config_invalid (unknown flag)",
      runtime: "pi" as const,
      piExitCode: 2,
      marker: "IEFEN_HOSTILE_FLAG",
      pane: `[pi-runner] ERROR unknown flag: --IEFEN_HOSTILE_FLAG ${FAKE_TOKEN}`,
      expectedCheck: "[check=runner_exited]",
      expectedCode: "seat_config_invalid",
      expectedGuidanceSnippet: "launch configuration",
    },
  ])("$label -> [cause=$expectedCode] without leaking marker or token", async (tc) => {
    const { result, payloads, serialized } = await runStartupScenario({
      runtime: tc.runtime,
      paneContent: tc.pane,
      paneCommand: tc.paneCommand,
      piMode: tc.piMode,
      piExitCode: tc.piExitCode,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain(tc.expectedCheck);
    expect(result.errors[0]).toContain(`[cause=${tc.expectedCode}]`);
    expect(result.errors[0]).toContain(tc.expectedGuidanceSnippet);
    expect(result.errors.join(" ")).not.toContain(tc.marker);
    expect(result.errors.join(" ")).not.toContain(FAKE_TOKEN);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toContain(`[cause=${tc.expectedCode}]`);
    expect(payloads[0]).not.toContain(tc.marker);
    expect(payloads[0]).not.toContain(FAKE_TOKEN);
    expect(serialized.includes(Buffer.from(tc.marker))).toBe(false);
    expect(serialized.includes(Buffer.from(FAKE_TOKEN))).toBe(false);
  });
});

describe("workspaces-iefen: negative controls stay unclassified (never match loose 401/auth, prose, wrong runtime, or unverified lines)", () => {
  it("yl92 real Claude capture (authentication rejected 401 on ready pane) never classifies as a failure cause", async () => {
    expect(YL92_CLAUDE_FIXTURE).toContain("authentication rejected (401)");
    const { result, payloads } = await runStartupScenario({
      runtime: "claude-code",
      paneCommand: "claude",
      paneContent: YL92_CLAUDE_FIXTURE,
      readinessCode: "awaiting_runtime",
      readinessReason: "Claude is still starting",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=readiness_timeout code=awaiting_runtime]");
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain("[cause=");
  });

  it.each([
    ["unrecognised Pi runner error", "pi" as const, "[pi-runner] ERROR rpc: transient backend glitch", "[check=runner_exited]", undefined],
    ["unrecognised Stub runner error", "stub" as const, "[stub-runner] ERROR refused: arbitrary fault", "[check=runner_exited]", undefined],
    ["unanchored prose quoting Pi refusal", "pi" as const, "user quoted: [pi-runner] ERROR launch: No Pi credential for provider openai", "[check=runner_exited]", undefined],
    ["wrong runtime binary missing on Claude seat", "claude-code" as const, "zsh: command not found: codex\n$ ", "[check=readiness_timeout code=returned_to_shell]", "zsh"],
    ["unverified invalid model stderr on agy stays process_at_shell", "agy" as const, "Error: invalid model foo-bar\n$ ", "[check=process_at_shell]", "zsh"],
    ["loose 401 Unauthorized on Codex stays returned_to_shell", "codex" as const, "HTTP 401 Unauthorized: authentication failed\n$ ", "[check=readiness_timeout code=returned_to_shell]", "zsh"],
  ])("%s leaves durable error without [cause=...]", async (_label, runtime, pane, expectedCheck, paneCommand) => {
    const { result, payloads } = await runStartupScenario({
      runtime,
      paneContent: pane,
      paneCommand,
      readinessCode: "returned_to_shell",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain(expectedCheck);
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain("[cause=");
  });
});

describe("workspaces-iefen: classifyLaunchFailurePane unit edge cases", () => {
  it("returns null for empty, null, undefined, or unknown runtimes and formats null as empty string", () => {
    expect(classifyLaunchFailurePane("pi", "")).toBeNull();
    expect(classifyLaunchFailurePane("pi", null)).toBeNull();
    expect(classifyLaunchFailurePane("pi", undefined)).toBeNull();
    expect(classifyLaunchFailurePane("unknown-runtime", "[pi-runner] ERROR launch: No Pi credential for provider openai")).toBeNull();
    expect(formatLaunchFailureDiagnosis(null)).toBe("");
  });

  it("picks the most recent recognised failure line when multiple lines appear in the pane", () => {
    const pane = [
      "[pi-runner] ERROR launch: model_overrides: invalid",
      "[pi-runner] ERROR launch: No Pi credential for provider anthropic in this managed seat",
    ].join("\n");
    const diagnosis = classifyLaunchFailurePane("pi", pane);
    expect(diagnosis?.code).toBe("login_missing");
    expect(formatLaunchFailureDiagnosis(diagnosis)).toMatch(/^ \[cause=login_missing\] No login or API credential/);
  });

  it.each([
    ["Pi direct No API key found", "pi", "[pi-runner] ERROR No API key found for openrouter.", "login_missing"],
    ["Pi TUI operator_login_dir path error", "pi", "[pi-runner] ERROR launch: pi.operator_login_dir \"../bad\" is not an absolute folder path without \"..\".", "operator_login_invalid"],
    ["Pi TUI cannot inspect operator file", "pi", "[pi-runner] ERROR launch: cannot inspect /seat/auth.json: EACCES; not linking the operator auth.json.", "operator_login_invalid"],
    ["Pi killed-command note extension missing", "pi", "[pi-runner] ERROR launch: the killed-command note extension is missing (/ext/k.cjs); not starting Pi without it", "extension_missing"],
    ["Pi TUI link_operator_models + model_overrides conflict", "pi", "[pi-runner] ERROR launch: link_operator_models and model_overrides cannot be combined: ...", "seat_config_invalid"],
    ["Pi TUI env_passthrough refusal", "pi", "[pi-runner] ERROR launch: env_passthrough \"BAD_VAR\": refused", "seat_config_invalid"],
    ["Pi TUI model_overrides symlink refusal", "pi", "[pi-runner] ERROR launch: /seat/models.json is a symlink (to /x); the runner never writes through a symlink, so the model_overrides this seat declares cannot be applied.", "seat_config_invalid"],
    ["Pi TUI pi.skills refusal", "pi", "[pi-runner] ERROR launch: pi.skills: bad entry", "seat_config_invalid"],
    ["Pi TUI unknown argument", "pi", "[pi-runner] ERROR unknown argument: --bogus", "seat_config_invalid"],
    ["Pi shell command not found", "pi", "zsh:1: command not found: pi", "binary_not_found"],
    ["Claude bare command not found", "claude-code", "claude: command not found", "binary_not_found"],
    ["Codex bash line command not found", "codex", "bash: line 1: codex: command not found", "binary_not_found"],
    ["agy sh command not found", "agy", "sh: agy: command not found", "binary_not_found"],
  ])("classifies %s (%s) -> %s", (_label, runtime, line, expected) => {
    expect(classifyLaunchFailurePane(runtime, line)?.code).toBe(expected);
  });

  it.each([
    ["yl92 Claude fixture on every runtime", "claude-code", YL92_CLAUDE_FIXTURE],
    ["yl92 Claude fixture on pi", "pi", YL92_CLAUDE_FIXTURE],
    ["yl92 Claude fixture on codex", "codex", YL92_CLAUDE_FIXTURE],
    ["yl92 Claude fixture on agy", "agy", YL92_CLAUDE_FIXTURE],
    ["prose mentioning command not found", "claude-code", "The user wrote: command not found: claude"],
    ["missing conversation line containing not found", "agy", "Error: conversation abc-123 not found"],
    ["generic spawn error without ENOENT", "pi", "[pi-runner] ERROR failed to spawn pi: EACCES permission denied"],
    ["Unrelated Unknown option on Pi (--help)", "pi", "[pi:err] Error: Unknown option: --help"],
    ["Stub error without no seat login", "stub", "[stub-runner] ERROR script execution failed: boom"],
  ])("negative control: %s returns null", (_label, runtime, pane) => {
    expect(classifyLaunchFailurePane(runtime, pane)).toBeNull();
  });

  it("agy timeout path also attaches binary_not_found when readiness window is shorter than fast-fail threshold", async () => {
    const { fsOps } = makeMemFs();
    const tmux = makeTmux({
      getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
      capturePaneContent: vi.fn(() => Promise.resolve("zsh: command not found: agy\n$ ")),
    });
    const adapter = new AgyRuntimeAdapter({
      clock: systemClock,
      tmux,
      fsOps,
      stateRoot: "/state/agy",
      statusHookPath: "/hook.mjs",
      newLaunchId: () => "launch-short",
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
      readinessPollMs: 1,
    });
    const res = await adapter.launchHarness(
      { id: "b1", nodeId: mintNodeId("n1"), tmuxSession: mintSessionName("r01-agy"), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "/work" },
      { name: mintSessionName("r01-agy") },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("check=last_process_at_shell");
    expect(res.error).toContain("[cause=binary_not_found]");
    expect(res.error).toContain("not found on the seat's PATH");
  });
});

describe("workspaces-iefen R2 (F1 + F2): measured diagnostic anchoring and current-launch boundary scoping", () => {
  it.each([
    ["comment: prefix on codex command not found", "codex", "comment: codex: command not found"],
    ["user: prefix on claude command not found", "claude-code", "user: claude: command not found"],
    ["foo: prefix on agy command not found", "agy", "foo: agy: command not found"],
    ["comment: prefix on zsh-shaped command not found", "codex", "comment: command not found: codex"],
    ["user: prefix on zsh-shaped command not found", "claude-code", "user: command not found: claude"],
    ["note: prefix on pi not found", "pi", "note: pi: not found"],
    ["Pi spawn EACCES with ENOENT in path", "pi", "[pi-runner] ERROR failed to spawn pi: EACCES /tmp/ENOENT/pi"],
    ["Pi spawn EACCES with ENOENT path after spawn token", "pi", "[pi-runner] ERROR failed to spawn pi: spawn /tmp/ENOENT/pi EACCES"],
    ["Pi spawn EACCES with spaced ENOENT dir name", "pi", "[pi-runner] ERROR failed to spawn pi: spawn /tmp/my ENOENT dir EACCES"],
    ["Bare zsh-shaped prose without shell prefix", "codex", "command not found: codex"],
  ])("F1 negative control: %s returns null", (_label, runtime, line) => {
    expect(classifyLaunchFailurePane(runtime, line)).toBeNull();
  });

  it.each([
    ["staged OpenRig send script bash line", "codex", "/tmp/openrig-tmux-send-1234-01234567-89ab-cdef-0123-456789abcdef.txt: line 1: codex: command not found"],
    ["staged OpenRig send script zsh line", "claude-code", "/tmp/openrig-tmux-send-1234-01234567-89ab-cdef-0123-456789abcdef.txt:1: command not found: claude"],
    ["login shell -zsh prefix", "agy", "-zsh: command not found: agy"],
    ["absolute /bin/sh prefix", "pi", "/bin/sh: 1: pi: not found"],
    ["Pi spawn ENOENT exact shape", "pi", "[pi-runner] ERROR failed to spawn pi: spawn pi ENOENT"],
  ])("F1 positive control: %s -> binary_not_found", (_label, runtime, line) => {
    expect(classifyLaunchFailurePane(runtime, line)?.code).toBe("binary_not_found");
  });

  it("F1 startup-path: prose 'comment: codex: command not found' does not persist [cause=binary_not_found]", async () => {
    const { result, payloads } = await runStartupScenario({
      runtime: "codex",
      paneCommand: "zsh",
      paneContent: "comment: codex: command not found\n$ ",
      readinessCode: "returned_to_shell",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=readiness_timeout code=returned_to_shell]");
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain("[cause=");
  });

  it("F1 startup-path: Pi EACCES spawn error with ENOENT in path does not persist [cause=binary_not_found]", async () => {
    const { result, payloads } = await runStartupScenario({
      runtime: "pi",
      piExitCode: 1,
      paneContent: "[pi-runner] ERROR failed to spawn pi: EACCES /tmp/ENOENT/pi\n",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=runner_exited]");
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain("[cause=");
  });

  it("F2 direct classifier: newer unrecognised runner ERROR overrides earlier recognised runner ERROR", () => {
    expect(classifyLaunchFailurePane(
      "pi",
      "[pi-runner] ERROR launch: No Pi credential for provider openai in this managed seat\n[pi-runner] ERROR rpc: unrecognised current fault",
    )).toBeNull();
    expect(classifyLaunchFailurePane(
      "stub",
      "[stub-runner] ERROR no seat login\n[stub-runner] ERROR refused: unrecognised current fault",
    )).toBeNull();
  });

  it("F2 Pi reused pane: prior login error before current launch marker does not classify current silent/non-ERROR exit", async () => {
    const anchor = "/tmp/openrig-launch-pi-2.sh";
    const marker = "OPENRIG_LAUNCH_PI_2";
    const pane = [
      "[pi-runner] ERROR launch: No Pi credential for provider openai in this managed seat; the launch is refused before Pi starts.",
      marker,
      "[pi-runner] EXITED code=137",
    ].join("\n");
    const { result, payloads } = await runStartupScenario({
      runtime: "pi",
      piExitCode: 137,
      paneContent: pane,
      tmuxOverrides: {
        launchAnchor: vi.fn(() => anchor),
        launchMarker: vi.fn(() => marker),
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=runner_exited]");
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain("[cause=");
  });

  it("F2 Pi reused pane with unproved boundary (marker absent, script unconsumed) keeps generic runner_exited", async () => {
    const anchor = "/tmp/openrig-launch-pi-3.sh";
    const marker = "OPENRIG_LAUNCH_PI_3";
    const pane = "[pi-runner] ERROR launch: No Pi credential for provider openai in this managed seat; the launch is refused before Pi starts.\n";
    const { result, payloads } = await runStartupScenario({
      runtime: "pi",
      piExitCode: 1,
      paneContent: pane,
      tmuxOverrides: {
        launchAnchor: vi.fn(() => anchor),
        launchMarker: vi.fn(() => marker),
        launchScreenReset: vi.fn(() => true),
        launchScriptConsumed: vi.fn(() => Promise.resolve(false)),
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=runner_exited]");
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain("[cause=");
  });

  it("F2 Stub reused pane: prior no seat login before current launch marker does not classify current silent/non-ERROR exit", async () => {
    const anchor = "/tmp/openrig-launch-stub-2.sh";
    const marker = "OPENRIG_LAUNCH_STUB_2";
    const pane = [
      "[stub-runner] ERROR no seat login",
      marker,
      "[stub-runner] EXITED code=137",
    ].join("\n");
    const { result, payloads } = await runStartupScenario({
      runtime: "stub",
      piExitCode: 137,
      paneContent: pane,
      tmuxOverrides: {
        launchAnchor: vi.fn(() => anchor),
        launchMarker: vi.fn(() => marker),
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=runner_exited]");
    expect(result.errors[0]).not.toContain("[cause=");
    expect(payloads[0]).not.toContain("[cause=");
  });

  it("F2 Pi reused pane: current-launch error AFTER marker IS classified cleanly", async () => {
    const anchor = "/tmp/openrig-launch-pi-4.sh";
    const marker = "OPENRIG_LAUNCH_PI_4";
    const pane = [
      "[pi-runner] ERROR unknown flag: --old",
      marker,
      "[pi-runner] ERROR launch: No Pi credential for provider openai in this managed seat; the launch is refused before Pi starts.",
    ].join("\n");
    const { result, payloads } = await runStartupScenario({
      runtime: "pi",
      piExitCode: 78,
      paneContent: pane,
      tmuxOverrides: {
        launchAnchor: vi.fn(() => anchor),
        launchMarker: vi.fn(() => marker),
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("[check=runner_exited]");
    expect(result.errors[0]).toContain("[cause=login_missing]");
    expect(payloads[0]).toContain("[cause=login_missing]");
  });
});
