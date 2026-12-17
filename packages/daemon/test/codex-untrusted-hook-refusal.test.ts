import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { codexSeatHomePath, type CodexSeatHomeFs } from "../src/domain/provider/codex/codex-seat-home.js";
import type { CodexConfigWritePolicy } from "../src/domain/provider/codex/codex-config-write-policy.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { deriveSessionName, sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SuccessorSessionLauncher } from "../src/domain/successor-session-launcher.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { secondDaemonPolicyFor } from "./helpers/codex-shared-config-fixture.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";

const sha = (json: string): string => `sha256:${createHash("sha256").update(json, "utf8").digest("hex")}`;
const BASH_GUARD_HASH = sha('{"event_name":"pre_tool_use","hooks":[{"async":false,"command":"/opt/bash-guard","timeout":5,"type":"command"}],"matcher":"Bash"}');
const STALE_HASH = sha('{"event_name":"pre_tool_use","hooks":[{"async":false,"command":"/opt/bash-guard-old","timeout":5,"type":"command"}],"matcher":"Bash"}');

const PRE_TOOL_USE_HOOK = `[[hooks.PreToolUse]]
matcher = "Bash"

[[hooks.PreToolUse.hooks]]
type = "command"
command = "/opt/bash-guard"
timeout = 5

`;

const MANAGED_ACTIVITY_HOOKS = `# BEGIN OPENRIG MANAGED ACTIVITY HOOKS
[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = 'node "/opt/openrig/codex-activity-relay.cjs"'
timeout = 5

[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = 'node "/opt/openrig/codex-activity-relay.cjs"'
timeout = 5

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = 'node "/opt/openrig/codex-activity-relay.cjs"'
timeout = 5

[[hooks.PermissionRequest]]
[[hooks.PermissionRequest.hooks]]
type = "command"
command = 'node "/opt/openrig/codex-activity-relay.cjs"'
timeout = 5
# END OPENRIG MANAGED ACTIVITY HOOKS
`;

const trustEntry = (key: string, hash: string, extra = ""): string =>
  `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n${extra}`;

describe("workspaces-vax30: Codex launch refuses untrusted user hooks instead of spawning a blocked pane", () => {
  let tmp: string;
  let openrigHome: string;
  let sharedCodex: string;
  let sharedConfig: string;
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vax30-codex-hook-")));
    openrigHome = path.join(tmp, ".openrig");
    sharedCodex = path.join(tmp, ".codex");
    await fs.mkdir(sharedCodex, { recursive: true });
    sharedConfig = path.join(sharedCodex, "config.toml");
    await fs.writeFile(sharedConfig, "");
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  function makeNodeLauncher(
    createSession: ReturnType<typeof vi.fn<TmuxAdapter["createSession"]>>,
    policy?: CodexConfigWritePolicy,
  ) {
    const tmuxAdapter = stubOf<TmuxAdapter>({
      createSession,
      listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: tmp, width: 80, height: 24, active: true }]),
    });
    return composeNodeLauncher(composedRigRepo, {
      cwdFs: nodeCwdFs,
      projectRigFiles: nodeProjectRigFiles,
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      launchGenerations: testLaunchGenerations(db),
      host: fixedHostEnvironment({ homeDir: tmp, openrigHome }),
      credentialFiles: TMP_CREDENTIAL_FILES,
      codexSeatHomeFs: nodeCodexSeatHomeFs,
      clock: systemClock,
      sessionRegistry,
      sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      tmuxAdapter,
      sessionEnv: { OPENRIG_HOME: openrigHome, CODEX_HOME: sharedCodex },
      ...(policy ? { codexConfigWritePolicy: policy } : {}),
      db,
    });
  }

  function makeSuccessorLauncher(
    respawnPane: ReturnType<typeof vi.fn<TmuxAdapter["respawnPane"]>>,
    signalPaneProcess: ReturnType<typeof vi.fn<TmuxAdapter["signalPaneProcess"]>>,
  ) {
    const tmux = stubOf<TmuxAdapter>({
      createSession: vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve({ ok: true })),
      listPanes: vi.fn<TmuxAdapter["listPanes"]>(() => Promise.resolve([{ id: "%7", index: 0, cwd: tmp, width: 80, height: 24, active: true }])),
      killSession: vi.fn<TmuxAdapter["killSession"]>(() => Promise.resolve({ ok: true })),
      respawnPane,
      holdPane: vi.fn<TmuxAdapter["holdPane"]>(() => Promise.resolve({ ok: true })),
      signalPaneProcess,
      isPaneDead: vi.fn<TmuxAdapter["isPaneDead"]>(() => Promise.resolve(true)),
      getDefaultShell: vi.fn<TmuxAdapter["getDefaultShell"]>(() => Promise.resolve("/bin/zsh")),
      getPaneCommand: vi.fn<TmuxAdapter["getPaneCommand"]>(() => Promise.resolve("zsh")),
      capturePaneContent: vi.fn<TmuxAdapter["capturePaneContent"]>(() => Promise.resolve("")),
    });
    const fakeAdapter = stubOf<RuntimeAdapter>({
      runtime: "codex",
      launchHarness: vi.fn<RuntimeAdapter["launchHarness"]>(() => Promise.resolve({ ok: true, resumeToken: "codex-thread-xyz", resumeType: "codex_id" })),
      checkReady: vi.fn<RuntimeAdapter["checkReady"]>(() => Promise.resolve({ ready: true })),
    });
    return new SuccessorSessionLauncher(tmux, new SqliteDiscoveryRepository(db), { monotonicClock: { nowMs: () => Date.now() },
      host: launchHostOf(),
      credentialFiles: TMP_CREDENTIAL_FILES,
      codexSeatHomeFs: nodeCodexSeatHomeFs,
      clock: systemClock,
      sessionEnv: { OPENRIG_HOME: openrigHome, HOME: tmp, CODEX_HOME: sharedCodex },
      newId: () => "01VAX30",
      runtimeAdapters: { codex: fakeAdapter },
      readinessTimeoutMs: 50,
      seatCwdFault: () => null,
      sleep: () => Promise.resolve(undefined),
      exitPollMs: 1,
      exitTimeoutMs: 5,
    });
  }

  it("refuses launch with codex_hook_untrusted when a user PreToolUse hook has no canonical trust entry, without creating a session or fabricating trust", async () => {
    await fs.writeFile(sharedConfig, PRE_TOOL_USE_HOOK);
    const before = await fs.readFile(sharedConfig, "utf-8");
    const rig = rigRepo.createRig("vax30");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("PreToolUse[0][0]");
      expect(result.message).toContain("pre_tool_use:0:0");
      expect(result.message).toContain("/opt/bash-guard");
      expect(result.message).toContain("missing_canonical_trust");
      expect(result.message).toContain(sharedConfig);
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(before);
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
  });

  it("refuses launch with stale_canonical_trust when the canonical hash does not match the current hook definition", async () => {
    const content = PRE_TOOL_USE_HOOK + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, STALE_HASH);
    await fs.writeFile(sharedConfig, content);
    const rig = rigRepo.createRig("vax30-stale");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("PreToolUse[0][0]");
      expect(result.message).toContain("/opt/bash-guard");
      expect(result.message).toContain("stale_canonical_trust");
      expect(result.message).toContain(sharedConfig);
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(content);
  });

  it("refuses launch with unmodelled_hook_field when a hook carries a field OpenRig cannot hash", async () => {
    const oddHook = `${PRE_TOOL_USE_HOOK.trimEnd()}\nsomeFutureField = true\n\n`;
    const content = oddHook + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH);
    await fs.writeFile(sharedConfig, content);
    const rig = rigRepo.createRig("vax30-odd");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("PreToolUse[0][0]");
      expect(result.message).toContain("/opt/bash-guard");
      expect(result.message).toContain("unmodelled_hook_field");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(content);
  });

  it("never widens trust from another seat's key: seat A trusted locally lets seat A launch, while seat B refuses", async () => {
    const rig = rigRepo.createRig("vax30-widen");
    rigRepo.addNode(rig.id, mintLogicalId("seat-a"), { role: "qa", runtime: "codex", cwd: tmp });
    rigRepo.addNode(rig.id, mintLogicalId("seat-b"), { role: "qa", runtime: "codex", cwd: tmp });
    const seatASession = deriveSessionName(rig.name, mintLogicalId("seat-a"));
    const seatAConfig = path.join(codexSeatHomePath(openrigHome, seatASession), "config.toml");
    const content = PRE_TOOL_USE_HOOK + trustEntry(`${seatAConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH);
    await fs.writeFile(sharedConfig, content);

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const launcher = makeNodeLauncher(createSession);

    const seatBResult = await launcher.launchNode(rig.id, mintLogicalId("seat-b"));
    expect(seatBResult.ok).toBe(false);
    if (!seatBResult.ok) {
      expect(seatBResult.code).toBe("codex_hook_untrusted");
      expect(seatBResult.message).toContain("missing_canonical_trust");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(content);

    const seatAResult = await launcher.launchNode(rig.id, mintLogicalId("seat-a"));
    expect(seatAResult.ok).toBe(true);
    expect(createSession).toHaveBeenCalledOnce();
  });

  it("refuses with mirror_write_rejected when canonical trust exists but the mirror guard refuses writing the seat record", async () => {
    const rig = rigRepo.createRig("vax30-reject");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });
    const seatSession = deriveSessionName(rig.name, mintLogicalId("verify-qa2"));
    const seatKey = path.join(codexSeatHomePath(openrigHome, seatSession), "config.toml");
    const content = `junk = '''\n[hooks.state.${JSON.stringify(`${seatKey}:pre_tool_use:0:0`)}]\n'''\n\n`
      + PRE_TOOL_USE_HOOK
      + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH);
    await fs.writeFile(sharedConfig, content);

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("mirror_write_rejected");
      expect(result.message).toContain("PreToolUse[0][0]");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(content);
  });

  it("CONTROL: canonically trusted user PreToolUse hook mirrors to the seat key and launches", async () => {
    await fs.writeFile(sharedConfig, PRE_TOOL_USE_HOOK + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH));
    const rig = rigRepo.createRig("vax30-ok");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(true);
    expect(createSession).toHaveBeenCalledOnce();
    const seatSession = deriveSessionName(rig.name, mintLogicalId("verify-qa2"));
    const seatKey = path.join(codexSeatHomePath(openrigHome, seatSession), "config.toml");
    expect(await fs.readFile(sharedConfig, "utf-8")).toContain(`${seatKey}:pre_tool_use:0:0`);
  });

  it("CONTROL: canonically trusted hook with enabled = false mirrors disabled and launches", async () => {
    await fs.writeFile(sharedConfig, PRE_TOOL_USE_HOOK + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH, "enabled = false\n"));
    const rig = rigRepo.createRig("vax30-disabled");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(true);
    expect(createSession).toHaveBeenCalledOnce();
  });

  it("CONTROL: OpenRig's 4 managed activity hooks pass without canonical trust", async () => {
    await fs.writeFile(sharedConfig, MANAGED_ACTIVITY_HOOKS);
    const rig = rigRepo.createRig("vax30-managed");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(true);
    expect(createSession).toHaveBeenCalledOnce();
  });

  it("CONTROL (OF-183): a second daemon forbidden from writing host config leaves it byte-identical and launches", async () => {
    const content = PRE_TOOL_USE_HOOK + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH);
    await fs.writeFile(sharedConfig, content);
    const rig = rigRepo.createRig("vax30-of183");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const policy = secondDaemonPolicyFor({
      root: tmp,
      hostHome: tmp,
      codexHome: sharedCodex,
      config: sharedConfig,
      scratchOpenrigHome: openrigHome,
      cleanup: () => undefined,
    });
    const result = await makeNodeLauncher(createSession, policy).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(true);
    expect(createSession).toHaveBeenCalledOnce();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(content);
  });

  it("SuccessorSessionLauncher refuses handover with codex_hook_untrusted before touching the retiree", async () => {
    await fs.writeFile(sharedConfig, PRE_TOOL_USE_HOOK);
    const before = await fs.readFile(sharedConfig, "utf-8");
    const respawnPane = vi.fn<TmuxAdapter["respawnPane"]>(() => Promise.resolve({ ok: true }));
    const signalPaneProcess = vi.fn<TmuxAdapter["signalPaneProcess"]>(() => Promise.resolve({ ok: true }));

    const beforeReplacement = vi.fn();

    const result = await makeSuccessorLauncher(respawnPane, signalPaneProcess).createSuccessor({
      node: { id: mintNodeId("node-vax30"), runtime: "codex", cwd: tmp },
      departingSessionName: mintSessionName("verify-qa2@vax30"),
      beforeReplacement,
    });

    expect(result).toMatchObject({
      ok: false,
      code: "codex_hook_untrusted",
      step: "resolve_pane",
      replacementStarted: false,
    });
    if (!result.ok) {
      expect(result.message).toContain("PreToolUse[0][0]");
      expect(result.message).toContain("/opt/bash-guard");
      expect(result.message).toContain("missing_canonical_trust");
      expect(result.message).toContain(sharedConfig);
    }
    expect(beforeReplacement).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(before);
  });

  it("refuses non-command hooks with unmodelled_hook_field and formats them without crashing", async () => {
    const promptHook = '[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[[hooks.PreToolUse.hooks]]\ntype = "prompt"\nprompt = "check this"\n';
    await fs.writeFile(sharedConfig, promptHook);
    const rig = rigRepo.createRig("vax30-noncmd");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("PreToolUse[0][0]");
      expect(result.message).toContain("(non-command hook)");
      expect(result.message).toContain("unmodelled_hook_field");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(promptHook);
  });

  it("names only untrusted user hooks when OpenRig managed activity hooks sit in the same config, and leaves config.toml byte-identical", async () => {
    const before = `${PRE_TOOL_USE_HOOK}\n${MANAGED_ACTIVITY_HOOKS}`;
    await fs.writeFile(sharedConfig, before);
    const rig = rigRepo.createRig("vax30-mixed");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("1 untrusted Codex hook");
      expect(result.message).toContain("PreToolUse[0][0]");
      expect(result.message).toContain("/opt/bash-guard");
      expect(result.message).not.toContain("SessionStart");
      expect(result.message).not.toContain("PermissionRequest");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(before);
  });

  it("dotfiles symlink: refuses when trust is only under the unresolved ~/.codex path, naming the real target path", async () => {
    const dotfilesDir = path.join(tmp, "dotfiles");
    const realConfig = path.join(dotfilesDir, "codex.toml");
    await fs.mkdir(dotfilesDir, { recursive: true });
    await fs.rm(sharedConfig);
    const content = PRE_TOOL_USE_HOOK + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH);
    await fs.writeFile(realConfig, content);
    await fs.symlink(realConfig, sharedConfig);
    const realResolved = await fs.realpath(realConfig);

    const rig = rigRepo.createRig("vax30-dot");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });
    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("missing_canonical_trust");
      expect(result.message).toContain(realResolved);
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(realResolved, "utf-8")).toBe(content);
  });

  it("refuses with unmodelled_hook_field when a group table carries an unmodelled field, and never mirrors stale trust", async () => {
    const oddGroup = '[[hooks.PreToolUse]]\nmatcher = "Bash"\nsomeFutureGroupField = true\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "/opt/bash-guard"\ntimeout = 5\n\n';
    const content = oddGroup + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH);
    await fs.writeFile(sharedConfig, content);
    const rig = rigRepo.createRig("vax30-odd-grp");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const result = await makeNodeLauncher(createSession).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("PreToolUse[0][0]");
      expect(result.message).toContain("unmodelled_hook_field");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(content);
  });

  it("fails closed with mirror_write_rejected when writing mirrored trust throws EACCES/EROFS", async () => {
    const content = PRE_TOOL_USE_HOOK + trustEntry(`${sharedConfig}:pre_tool_use:0:0`, BASH_GUARD_HASH);
    await fs.writeFile(sharedConfig, content);
    const rig = rigRepo.createRig("vax30-eacces");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const tmuxAdapter = stubOf<TmuxAdapter>({
      createSession,
      listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: tmp, width: 80, height: 24, active: true }]),
    });
    const failingWriteFs: CodexSeatHomeFs = {
      ...nodeCodexSeatHomeFs,
      guardedFiles: {
        ...nodeCodexSeatHomeFs.guardedFiles,
        createExclusive: () => {
          throw new Error("EACCES: permission denied");
        },
      },
    };
    const launcher = composeNodeLauncher(composedRigRepo, {
      cwdFs: nodeCwdFs,
      projectRigFiles: nodeProjectRigFiles,
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      launchGenerations: testLaunchGenerations(db),
      host: fixedHostEnvironment({ homeDir: tmp, openrigHome }),
      credentialFiles: TMP_CREDENTIAL_FILES,
      codexSeatHomeFs: failingWriteFs,
      sessionRegistry,
      sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      tmuxAdapter,
      sessionEnv: { OPENRIG_HOME: openrigHome, CODEX_HOME: sharedCodex },
      db,
    });
    const result = await launcher.launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("mirror_write_rejected");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(content);
  });

  it("OF-183 second daemon still refuses genuinely untrusted hooks while leaving host config byte-identical", async () => {
    await fs.writeFile(sharedConfig, PRE_TOOL_USE_HOOK);
    const before = await fs.readFile(sharedConfig, "utf-8");
    const rig = rigRepo.createRig("vax30-of183-u");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa2"), { role: "qa", runtime: "codex", cwd: tmp });

    const createSession = vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve<TmuxResult>({ ok: true }));
    const policy = secondDaemonPolicyFor({
      root: tmp,
      hostHome: tmp,
      codexHome: sharedCodex,
      config: sharedConfig,
      scratchOpenrigHome: openrigHome,
      cleanup: () => undefined,
    });
    const result = await makeNodeLauncher(createSession, policy).launchNode(rig.id, mintLogicalId("verify-qa2"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("codex_hook_untrusted");
      expect(result.message).toContain("missing_canonical_trust");
    }
    expect(createSession).not.toHaveBeenCalled();
    expect(await fs.readFile(sharedConfig, "utf-8")).toBe(before);
  });
});
