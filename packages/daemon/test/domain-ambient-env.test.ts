import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNodeHostEnvironment } from "../src/adapters/node-host-environment.js";
import { seatRestartEnv } from "../src/domain/seat-restart-env.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

/**
 * workspaces-egy6.13 (F015, HEX-005): the domain does not read the process environment for the OpenRig home or the ambient switches the finding named.
 * The home is one rule, in one place (the node host adapter); the other values are read once at the composition root and handed in.
 */
afterEach(() => { vi.unstubAllEnvs(); });

const DOMAIN = path.resolve(import.meta.dirname, "../src/domain");

function domainFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? domainFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}
/** The file's source with line comments and block comments removed, so a sentence naming an environment variable is not a read of it. */
function code(file: string): string {
  return readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => line.replace(/(^|\s)\/\/.*$/, "")).join("\n");
}
const reads = (file: string) => (code(file).match(/process\.env/g) ?? []).length;

describe("the node host adapter is the one OpenRig-home rule", () => {
  const home = () => createNodeHostEnvironment(() => "tmux").openrigHome();
  it("OPENRIG_HOME wins", () => {
    vi.stubEnv("OPENRIG_HOME", "/from/openrig-home"); vi.stubEnv("RIGGED_HOME", "/from/rigged-home");
    expect(home()).toBe("/from/openrig-home");
  });
  it("RIGGED_HOME is the legacy name, used when OPENRIG_HOME is empty", () => {
    vi.stubEnv("OPENRIG_HOME", ""); vi.stubEnv("RIGGED_HOME", "/from/rigged-home");
    expect(home()).toBe("/from/rigged-home");
  });
  it("neither set: <home>/.openrig", () => {
    vi.stubEnv("OPENRIG_HOME", ""); vi.stubEnv("RIGGED_HOME", "");
    expect(home()).toMatch(/\.openrig$/);
  });
});

describe("a home-dependent domain operation answers the host's home, whatever the process environment names", () => {
  it("seatRestartEnv puts the shim under the host's home, with OPENRIG_HOME and RIGGED_HOME naming other places", () => {
    vi.stubEnv("OPENRIG_HOME", "/env-only/openrig"); vi.stubEnv("RIGGED_HOME", "/env-only/rigged");
    const env = seatRestartEnv({}, { sessionEnv: { PATH: "/usr/bin" }, runtimeSessionEnv: {}, runtimeOf: () => undefined, host: fixedHostEnvironment({ openrigHome: "/host/openrig-home" }) });
    expect(env["PATH"] ?? "").toContain("/host/openrig-home");
    expect(env["PATH"] ?? "").not.toContain("/env-only");
  });
  it("a seat's own OPENRIG_HOME still wins over the host's", () => {
    const env = seatRestartEnv({}, { sessionEnv: { PATH: "/usr/bin", OPENRIG_HOME: "/seat/own-home" }, runtimeSessionEnv: {}, runtimeOf: () => undefined, host: fixedHostEnvironment({ openrigHome: "/host/openrig-home" }) });
    expect(env["PATH"] ?? "").toContain("/seat/own-home");
  });
});

describe("the compaction enforcer takes the host's OpenRig home when none is passed", () => {
  it("its first preparation prompt names a restore map under the host's home", async () => {
    const hostHome = mkdtempSync(path.join(tmpdir(), "ambient-enforcer-")); vi.stubEnv("OPENRIG_HOME", "/env-only/openrig"); vi.stubEnv("RIGGED_HOME", "/env-only/rigged");
    const policy = { enabled: true, thresholdPercent: 80, preCompactInstruction: "prep", compactInstruction: "", messageInline: "", messageFilePath: "", postRestoreAuditInstruction: "audit" };
    const send = vi.fn(async () => ({ ok: true }));
    const enforcer = new ClaudeCompactionEnforcer({ resolveClaudeCompactionPolicy: () => policy } as unknown as SettingsStore, { send, waitUntilIdle: async () => ({ ok: true, activity: { state: "idle", reason: "fixture", evidenceSource: "fixture" }, waitedMs: 0, attempts: 1 }) } as unknown as SessionTransport, fixedHostEnvironment({ openrigHome: hostHome }), { manualPrepWaitMs: 1, sleep: async () => {}, resolveOccupantGeneration: () => "g" });
    await enforcer.maybeAutoCompact({ sessionName: "claude-seat@rig", runtime: "claude-code", usedPercentage: 90 });
    const sent = (send.mock.calls as unknown as Array<[string, string]>).map((c) => c[1]).join("\n");
    try {
      expect(sent).toContain(`${hostHome}/compaction/preparation/`);
      expect(sent).not.toContain("/env-only");
    } finally { rmSync(hostHome, { recursive: true, force: true }); }
  });
});

describe("the named domain sites read no process environment", () => {
  const SITES = [
    "projection-planner.ts", "claude-compaction-enforcer.ts", "node-launcher.ts", "seat-restart-env.ts",
    "workflow-guidance.ts", "workflow-projector.ts", "queue-wake-ladder.ts", "view-projector.ts",
  ];
  it.each(SITES)("%s", (name) => { expect(reads(path.join(DOMAIN, name))).toBe(0); });

  it("codex-seat-home.ts keeps exactly one read, CODEX_HOME_DEFAULT (a different switch, a follow-up), and no OpenRig-home read", () => {
    const file = path.join(DOMAIN, "codex-seat-home.ts");
    expect(reads(file)).toBe(1);
    expect(code(file)).not.toMatch(/process\.env\[?["'.]*(OPENRIG_HOME|RIGGED_HOME)/);
  });

  it("control: the population is the whole domain tree, and the census can see a read (other domain files do read the environment)", () => {
    const files = domainFiles(DOMAIN);
    expect(files.length).toBeGreaterThan(200);
    expect(files.filter((f) => reads(f) > 0).length).toBeGreaterThan(10);
  });

  it("no named site imports the frozen-at-load OPENRIG_HOME constant", () => {
    for (const name of SITES) expect(code(path.join(DOMAIN, name)), name).not.toMatch(/\bOPENRIG_HOME\b\s*[,}]/);
  });
});

describe("the composition roots read each ambient switch once and hand it in", () => {
  /** The text of each argument list of `new <name>(...)` / `<name>(...)` in the file, and the text of every object literal property of that name inside it. */
  function argumentTexts(file: string, name: string): string[] {
    const source = ts.createSourceFile(file, readFileSync(path.resolve(import.meta.dirname, "../src", file), "utf8"), ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(source) === name) found.push((node.arguments ?? []).map((a) => a.getText(source)).join(", "));
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }
  it("startup.ts hands the wake-suspend override to the queue repository", () => {
    const calls = argumentTexts("startup.ts", "QueueRepository");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("wakeSuspendOverride: process.env[WAKE_SUSPEND_OVERRIDE_ENV]");
  });
  it("startup.ts hands the fixtures switch to the view projector", () => {
    const calls = argumentTexts("startup.ts", "ViewProjector");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('includeFixtures: process.env.OPENRIG_VIEW_INCLUDE_FIXTURES === "1"');
  });
  it("startup.ts hands the OpenRig home and the step-advance hold to the workflow runtime", () => {
    const calls = argumentTexts("startup.ts", "WorkflowRuntime");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("ambient: { openrigHome: process.env.OPENRIG_HOME");
    expect(calls[0]).toContain("txnHoldMs: Number(process.env.OPENRIG_TEST_WF_TXN_HOLD_MS ?? 0)");
  });
  it("the wake tick in index.ts hands the override to the ladder on every tick", () => {
    const text = readFileSync(path.resolve(import.meta.dirname, "../src/index.ts"), "utf8");
    expect(text).toContain("wakeSuspendOverride: process.env[WAKE_SUSPEND_OVERRIDE_ENV]");
  });
});
