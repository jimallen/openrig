// workspaces-ob79.5 Slices 5a + 5b + 5c: all CLI --json callers of getDaemonStatus/daemonStatusGuard
// propagate guided /healthz refusals (ob79 contract: one JSON document { ok: false, error, what_to_do, ... }
// on stdout, `what to do:` hint on stderr, non-zero exit, no follow-on daemon request). Human mode stays unchanged.
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonStatusGuard, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { seatCommand } from "../src/commands/seat.js";
import { localBundleClient, printBundleLinkError } from "../src/lib/bundle-source.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

const CLI_SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url));
const CLI_SRC_COMMANDS = fileURLToPath(new URL("../src/commands", import.meta.url));

const SLICE_5A_FILES = [
  "add.ts",
  "agent.ts",
  "archive.ts",
  "ask.ts",
  "bootstrap.ts",
  "broadcast.ts",
  "bundle.ts",
  "capture.ts",
  "chatroom.ts",
  "create.ts",
  "down.ts",
  "edge.ts",
  "env.ts",
  "expand.ts",
  "fork.ts",
  "grow.ts",
  "launch.ts",
  "project.ts",
] as const;

const SLICE_5B_FILES = [
  "provider.ts",
  "ps.ts",
  "queue.ts",
  "reconcile-session.ts",
  "release.ts",
  "remove.ts",
  "requirements.ts",
  "restore.ts",
  "rig-mode.ts",
  "rig.ts",
  "seat.ts",
  "shrink.ts",
  "skill.ts",
  "spec-source.ts",
  "stream.ts",
  "telemetry.ts",
  "terminal.ts",
  "transcript.ts",
  "unarchive.ts",
  "up.ts",
] as const;

const SLICE_5C_GUARD_FILES = [
  "auth.ts",
  "usage.ts",
  "view.ts",
  "watchdog.ts",
  "workflow.ts",
  "workspace.ts",
] as const;

const SLICE_5C_CUSTOM_FILES = [
  "commands/agent-image.ts",
  "commands/compact-plan.ts",
  "commands/compact.ts",
  "commands/context.ts",
  "commands/db.ts",
  "commands/health.ts",
  "commands/plugin.ts",
  "commands/restore-check.ts",
  "commands/scope.ts",
  "commands/specs.ts",
  "commands/start.ts",
  "commands/walk.ts",
  "commands/whoami.ts",
  "lib/bundle-source.ts",
] as const;

/** Documented non---json or non-refusal getDaemonStatus callers in packages/cli/src (72-caller full population). */
const DOCUMENTED_NON_JSON_OR_NON_REFUSAL_CALLERS = new Set([
  // Human-only commands (no --json option; human mode stays byte-identical per ob79 ruling)
  "commands/export.ts",
  "commands/import.ts",
  "commands/mcp.ts",
  "commands/package.ts",
  "commands/snapshot.ts",
  "commands/status.ts",
  "commands/ui.ts",
  // Only offline `validate` takes --json; daemon-backed `write` is human-only
  "commands/restore-packet.ts",
  // Deliberate non-gating callers (RULING 1ae863d2 / diagnostic bind-health read)
  "commands/send.ts",
  "commands/host.ts",
  // Non-command preflight / restart-notice probes
  "commands/config.ts",
  "commands/preflight.ts",
  "daemon-auto-start.ts",
  "system-preflight.ts",
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function filesCallingGetDaemonStatus(): string[] {
  const callers: string[] = [];
  for (const fullPath of walkTsFiles(CLI_SRC_ROOT)) {
    const rel = path.relative(CLI_SRC_ROOT, fullPath).split("\\").join("/");
    if (rel === "daemon-lifecycle.ts") continue;
    const sf = ts.createSourceFile(fullPath, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, true);
    const state = { calls: false };
    const visit = (node: ts.Node): void => {
      if (state.calls) return;
      if (ts.isIdentifier(node) && node.text === "getDaemonStatus") {
        // Ignore pure type-only imports (`import type ...`) or type references (`typeof getDaemonStatus` alone without runtime call)
        if (!ts.isImportSpecifier(node.parent) && !ts.isTypeQueryNode(node.parent)) state.calls = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (state.calls) callers.push(rel);
  }
  return callers;
}

function filePropagatesHealthRefusal(rel: string): boolean {
  const fullPath = path.join(CLI_SRC_ROOT, rel);
  const sf = ts.createSourceFile(fullPath, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, true);
  let propagated = false;
  const visit = (node: ts.Node): void => {
    if (propagated) return;
    if (
      ts.isIdentifier(node)
      && (node.text === "healthRefusal"
        || node.text === "reportGuidedHealthRefusal"
        || node.text === "GuidedHealthRefusalError"
        || node.text === "reportGuidedHealthRefusalError")
      && !ts.isImportSpecifier(node.parent)
    ) {
      propagated = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return propagated;
}

function findMissingJsonGuardCalls(files: readonly string[]): string[] {
  const missing: string[] = [];
  for (const file of files) {
    const fullPath = path.join(CLI_SRC_COMMANDS, file);
    const sourceText = readFileSync(fullPath, "utf8");
    const sf = ts.createSourceFile(fullPath, sourceText, ts.ScriptTarget.Latest, true);
    let callCount = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "daemonStatusGuard") {
        callCount += 1;
        const second = node.arguments[1];
        const hasJsonProp = second !== undefined
          && ts.isObjectLiteralExpression(second)
          && second.properties.some((prop) =>
            (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))
            && ts.isIdentifier(prop.name)
            && prop.name.text === "json");
        if (!hasJsonProp) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          missing.push(`${file}:${String(line + 1)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(callCount, `${file} should call daemonStatusGuard`).toBeGreaterThanOrEqual(1);
  }
  return missing;
}

const originalExitCode = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

describe("workspaces-ob79.5 Slice 5a: daemonStatusGuard --json guided health refusal contract", () => {
  it("daemonStatusGuard with { json: true } emits one ob79 refusal document on stdout, hint on stderr, and sets exitCode 1 when status.healthRefusal is present", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    process.exitCode = 0;

    expect(daemonStatusGuard({ state: "running", healthy: false, healthRefusal: { ...GUIDED_REFUSAL } }, { json: true })).toBe(false);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, ...GUIDED_REFUSAL });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    expect(process.exitCode).toBe(1);
  });

  it("negative controls: unguided/absent healthRefusal keeps existing JSON guard envelope, healthy returns true, and human mode stays unchanged", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });

    // Healthy passes through silently
    process.exitCode = 0;
    expect(daemonStatusGuard({ state: "running", healthy: true }, { json: true })).toBe(true);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);

    // Unguided refusal (missing what_to_do) falls back to ordinary JSON statusGuardMessage envelope
    expect(daemonStatusGuard({ state: "running", healthy: false, healthRefusal: { error: "denied" } }, { json: true })).toBe(false);
    expect(stdout).toHaveBeenCalledTimes(1);
    const parsed: unknown = JSON.parse(String(stdout.mock.calls[0]?.[0]));
    expect(typeof parsed === "object" && parsed !== null).toBe(true);
    if (typeof parsed !== "object" || parsed === null) throw new Error("expected object");
    expect(Reflect.get(parsed, "ok")).toBeUndefined();
    const errField: unknown = Reflect.get(parsed, "error");
    expect(typeof errField === "object" && errField !== null).toBe(true);
    if (typeof errField !== "object" || errField === null) throw new Error("expected error object");
    expect(String(Reflect.get(errField, "fact"))).toContain("Daemon did not respond");
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    // Human mode prints guided /healthz refusal + hint on stderr, empty stdout, exitCode 1 (workspaces-0c8n)
    stdout.mockClear();
    stderr.mockClear();
    process.exitCode = 0;
    expect(daemonStatusGuard({ state: "running", healthy: false, healthRefusal: { ...GUIDED_REFUSAL } })).toBe(false);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map((c) => String(c[0]))).toEqual([
      `Daemon healthz refused: ${GUIDED_REFUSAL.error}`,
      `what to do: ${GUIDED_REFUSAL.what_to_do}`,
    ]);
    expect(process.exitCode).toBe(1);

    // Human mode without guidance keeps generic 3-part stderr (no what to do:)
    stdout.mockClear();
    stderr.mockClear();
    process.exitCode = 0;
    expect(daemonStatusGuard({ state: "running", healthy: false, healthRefusal: { error: "denied" } })).toBe(false);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map((c) => String(c[0])).join("\n")).toContain("Daemon did not respond");
    expect(stderr.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("what to do:");
    expect(process.exitCode).toBe(1);
  });

  it("AST pin: every daemonStatusGuard call in the 18 Slice 5a command files forwards an options object with json", () => {
    expect(findMissingJsonGuardCalls(SLICE_5A_FILES)).toEqual([]);
  });

  it("AST pin: every daemonStatusGuard call in the 20 Slice 5b command files forwards an options object with json", () => {
    expect(findMissingJsonGuardCalls(SLICE_5B_FILES)).toEqual([]);
  });

  it("AST pin: every daemonStatusGuard call in the 5 Slice 5c guard command files forwards an options object with json", () => {
    expect(findMissingJsonGuardCalls(SLICE_5C_GUARD_FILES)).toEqual([]);
  });

  it("full 72-caller CLI AST census: every getDaemonStatus caller in packages/cli/src either propagates guided health refusals or is explicitly documented", () => {
    const callers = filesCallingGetDaemonStatus();
    expect(callers.length).toBeGreaterThanOrEqual(72);

    const guardSet = new Set([
      ...SLICE_5A_FILES.map((f) => `commands/${f}`),
      ...SLICE_5B_FILES.map((f) => `commands/${f}`),
      ...SLICE_5C_GUARD_FILES.map((f) => `commands/${f}`),
    ]);
    const customSet = new Set(["commands/daemon.ts", ...SLICE_5C_CUSTOM_FILES]);

    const uncategorized: string[] = [];
    const missingCustomPropagation: string[] = [];
    for (const rel of callers) {
      if (guardSet.has(rel)) continue;
      if (customSet.has(rel)) {
        if (!filePropagatesHealthRefusal(rel)) missingCustomPropagation.push(rel);
        continue;
      }
      if (DOCUMENTED_NON_JSON_OR_NON_REFUSAL_CALLERS.has(rel)) continue;
      uncategorized.push(rel);
    }
    expect(uncategorized).toEqual([]);
    expect(missingCustomPropagation).toEqual([]);
  });
});

interface CliRow {
  label: string;
  args: (fixturePath: string) => string[];
  appendJsonFlag?: boolean;
}

const SLICE_5A_CLI_ROWS: readonly CliRow[] = [
  { label: "add", args: (f) => ["add", "ob79", "dev1", f] },
  { label: "agent validate", args: (f) => ["agent", "validate", f] },
  { label: "archive", args: () => ["archive", "ob79"] },
  { label: "ask (direct)", args: () => ["ask", "seat@ob79", "hello"] },
  { label: "ask (--wake)", args: () => ["ask", "ob79", "hello", "--wake", "seat@ob79"] },
  { label: "bootstrap", args: (f) => ["bootstrap", f] },
  { label: "broadcast", args: () => ["broadcast", "hello", "--rig", "ob79"] },
  { label: "bundle history", args: () => ["bundle", "history"] },
  { label: "capture", args: () => ["capture", "seat@ob79"] },
  { label: "chatroom history", args: () => ["chatroom", "history", "ob79"] },
  { label: "create", args: () => ["create", "ob79"] },
  { label: "down", args: () => ["down", "ob79"] },
  { label: "edge list", args: () => ["edge", "list", "ob79"] },
  { label: "env status", args: () => ["env", "status", "ob79"] },
  { label: "expand", args: (f) => ["expand", "ob79", f] },
  { label: "fork", args: () => ["fork", "seat@ob79", "--rig", "ob79", "--pod", "dev1", "--member", "clone"] },
  { label: "grow", args: () => ["grow", "ob79", "impl2", "--pod", "dev1"] },
  { label: "launch", args: () => ["launch", "ob79", "dev1.impl"] },
  { label: "project list", args: () => ["project", "list"] },
];

describe("workspaces-ob79.5 Slice 5a: real built CLI child matrix on guided /healthz refusal", () => {
  it.each(SLICE_5A_CLI_ROWS)(
    "$label --json emits one ob79 refusal document, stderr hint, non-zero exit, and stops at GET /healthz (403)",
    async ({ args }) => {
      const daemon = await guidedRefusalDaemon({
        responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } },
      });
      try {
        const fixturePath = path.join(daemon.home, "spec.yaml");
        await writeFile(fixturePath, "name: ob79-agent\nversion: 1\n", "utf8");
        const result = await daemon.run(args(fixturePath));
        expect(daemon.requests).toEqual(["GET /healthz"]);
        expect(typeof result.exit).toBe("number");
        expect(result.exit).not.toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ ok: false, ...GUIDED_REFUSAL });
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it("agent validate --json also propagates a guided 200 /healthz refusal (healthzAnswerOf contract)", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: { "GET /healthz": { status: 200, body: { ok: true, ...GUIDED_REFUSAL } } },
    });
    try {
      const fixturePath = path.join(daemon.home, "agent.yaml");
      await writeFile(fixturePath, "name: ob79-agent\nversion: 1\n", "utf8");
      const result = await daemon.run(["agent", "validate", fixturePath]);
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expect(result.exit).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({ ok: false, ...GUIDED_REFUSAL });
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);
});

const SLICE_5B_CLI_ROWS: readonly CliRow[] = [
  { label: "provider status", args: () => ["provider", "status"] },
  { label: "provider accounts", args: () => ["provider", "accounts"] },
  { label: "provider precheck", args: () => ["provider", "precheck", "--seat", "seat@ob79", "--to-account", "acc1"] },
  { label: "provider switch", args: () => ["provider", "switch", "--seat", "seat@ob79", "--to-account", "acc1"] },
  { label: "ps", args: () => ["ps"] },
  { label: "queue list", args: () => ["queue", "list"] },
  { label: "queue list (-o json)", args: () => ["queue", "list", "-o", "json"], appendJsonFlag: false },
  { label: "queue create", args: () => ["queue", "create", "--destination", "seat@ob79", "--body", "hello"] },
  { label: "queue create (--host remote)", args: () => ["queue", "create", "--destination", "seat@ob79", "--host", "remote", "--body", "hello"] },
  { label: "queue claim", args: () => ["queue", "claim", "qitem-1"] },
  { label: "reconcile-session", args: () => ["reconcile-session", "seat@ob79"] },
  { label: "release", args: () => ["release", "ob79"] },
  { label: "remove", args: () => ["remove", "ob79", "dev1.impl"] },
  { label: "requirements", args: (f) => ["requirements", f] },
  { label: "restore status", args: () => ["restore", "status", "1", "--rig", "ob79"] },
  { label: "mode show (rig-mode.ts)", args: () => ["mode", "show"] },
  { label: "spec show (rig.ts)", args: () => ["spec", "show", "ob79"] },
  { label: "spec preflight (rig.ts)", args: (f) => ["spec", "preflight", f] },
  { label: "seat held-messages (guardRequest)", args: () => ["seat", "held-messages", "seat@ob79"] },
  { label: "seat queued", args: () => ["seat", "queued", "seat@ob79"] },
  { label: "seat unrepresented", args: () => ["seat", "unrepresented"] },
  { label: "seat unplaced", args: () => ["seat", "unplaced"] },
  { label: "seat status", args: () => ["seat", "status", "seat@ob79"] },
  { label: "seat switch-client", args: () => ["seat", "switch-client", "seat@ob79"] },
  { label: "seat clear-attention", args: () => ["seat", "clear-attention", "seat@ob79"] },
  { label: "seat continue (runLifecycleVerb)", args: () => ["seat", "continue", "seat@ob79"] },
  { label: "seat effort", args: () => ["seat", "effort", "seat@ob79"] },
  { label: "seat renewals", args: () => ["seat", "renewals", "seat@ob79"] },
  { label: "seat cancel-renewal", args: () => ["seat", "cancel-renewal", "ren-1"] },
  { label: "seat handover (runSeatHandover)", args: () => ["seat", "handover", "seat@ob79", "--reason", "context-wall"] },
  { label: "shrink", args: () => ["shrink", "ob79", "dev1"] },
  { label: "skill audit", args: () => ["skill", "audit"] },
  { label: "spec-source show", args: () => ["spec-source", "show", "ob79"] },
  { label: "spec-source set", args: (f) => ["spec-source", "set", "ob79", f] },
  { label: "stream list", args: () => ["stream", "list"] },
  { label: "telemetry events", args: () => ["telemetry", "events"] },
  { label: "terminal status", args: () => ["terminal", "status"] },
  { label: "transcript", args: () => ["transcript", "seat@ob79"] },
  { label: "unarchive", args: () => ["unarchive", "ob79"] },
  { label: "up", args: (f) => ["up", f] },
];

describe("workspaces-ob79.5 Slice 5b: real built CLI child matrix on guided /healthz refusal", () => {
  it.each(SLICE_5B_CLI_ROWS)(
    "$label emits one ob79 refusal document, stderr hint, non-zero exit, and stops at GET /healthz (403)",
    async ({ args, appendJsonFlag }) => {
      const daemon = await guidedRefusalDaemon({
        responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } },
      });
      try {
        const fixturePath = path.join(daemon.home, "spec.yaml");
        await writeFile(fixturePath, "name: ob79-rig\nversion: 1\n", "utf8");
        const result = await daemon.run(args(fixturePath), undefined, appendJsonFlag === false ? { json: false } : undefined);
        expect(daemon.requests).toEqual(["GET /healthz"]);
        expect(typeof result.exit).toBe("number");
        expect(result.exit).not.toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ ok: false, ...GUIDED_REFUSAL });
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it("seat set-resume-token --json propagates a guided /healthz refusal without invoking the daemon client", async () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const clientFactory = vi.fn();
    const lifecycleDeps: LifecycleDeps = {
      spawn: vi.fn(),
      fetch: vi.fn(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({ ...GUIDED_REFUSAL }) })),
      fetchListenerHealth: vi.fn(() => Promise.reject(new Error("unexpected listener health probe"))),
      kill: vi.fn(() => true),
      readFile: vi.fn((p: string) => p.endsWith("daemon.json") ? JSON.stringify({ pid: 4242, port: 7433 }) : null),
      writeFile: vi.fn(),
      removeFile: vi.fn(),
      exists: vi.fn((p: string) => p.endsWith("daemon.json")),
      mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 0),
      isProcessAlive: vi.fn(() => true),
      sleep: () => Promise.resolve(),
      homeDir: "/tmp/ob79-seat-token-home",
    };
    process.exitCode = 0;
    const cmd = seatCommand({
      lifecycleDeps,
      clientFactory,
      readStdin: () => Promise.resolve("tok-123\n"),
    });
    await cmd.parseAsync(["node", "seat", "set-resume-token", "seat@ob79", "--token-stdin", "--reason", "operator-fix", "--json"]);
    expect(clientFactory).not.toHaveBeenCalled();
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, ...GUIDED_REFUSAL });
    expect(stderr).toHaveBeenCalledWith(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    expect(process.exitCode).toBe(1);
  });
});

const SLICE_5C_CLI_ROWS: readonly CliRow[] = [
  { label: "usage top", args: () => ["usage", "top"] },
  { label: "view list", args: () => ["view", "list"] },
  { label: "watchdog list", args: () => ["watchdog", "list"] },
  { label: "workflow list", args: () => ["workflow", "list"] },
  { label: "workspace doctor", args: () => ["workspace", "doctor"] },
  { label: "agent-image list", args: () => ["agent-image", "list"] },
  { label: "context list", args: () => ["context", "list"] },
  { label: "db prune --dry-run", args: () => ["db", "prune", "--dry-run"] },
  { label: "health", args: () => ["health"] },
  { label: "plugin list", args: () => ["plugin", "list"] },
  { label: "specs ls", args: () => ["specs", "ls"] },
  { label: "walk (--through file)", args: (f) => ["walk", "seat@ob79", "--through", f] },
  { label: "walk (--through-profile)", args: () => ["walk", "seat@ob79", "--through-profile", "packs/ob79", "--situation", "fresh"] },
  { label: "compact-plan", args: () => ["compact-plan"] },
  { label: "compact", args: () => ["compact", "seat@ob79"] },
  { label: "restore-check", args: () => ["restore-check"] },
  { label: "start", args: () => ["start"] },
  { label: "whoami", args: () => ["whoami"] },
];

describe("workspaces-ob79.5 Slice 5c: remaining CLI --json commands + bundle-source on guided /healthz refusal", () => {
  it.each(SLICE_5C_CLI_ROWS)(
    "$label emits one ob79 refusal document, stderr hint, non-zero exit, and stops at GET /healthz (403)",
    async ({ args }) => {
      const daemon = await guidedRefusalDaemon({
        responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } },
      });
      try {
        const fixturePath = path.join(daemon.home, "piece.md");
        await writeFile(fixturePath, "name: ob79-piece\n", "utf8");
        const result = await daemon.run(args(fixturePath));
        expect(daemon.requests).toEqual(["GET /healthz"]);
        expect(typeof result.exit).toBe("number");
        expect(result.exit).not.toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ ok: false, ...GUIDED_REFUSAL });
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await daemon.close();
      }
    },
    20_000,
  );

  it("scope slice approve --json emits one ob79 refusal document, stderr hint, non-zero exit, and stops at GET /healthz (403)", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: { "GET /healthz": { status: 403, body: GUIDED_REFUSAL } },
    });
    try {
      const workspaceDir = path.join(daemon.home, "ws");
      const sliceDir = path.join(workspaceDir, "missions", "m1", "slices", "01-test");
      await mkdir(sliceDir, { recursive: true });
      await writeFile(path.join(workspaceDir, "missions", "m1", "SPEC.md"), "---\nstatus: active\n---\n# Mission 1\n", "utf8");
      await writeFile(path.join(sliceDir, "SPEC.md"), "---\nstatus: active\n---\n# Slice 1\n", "utf8");
      const result = await daemon.run(["scope", "--workspace", workspaceDir, "slice", "approve", "01-test", "--mission", "m1"]);
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expect(typeof result.exit).toBe("number");
      expect(result.exit).not.toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ ok: false, ...GUIDED_REFUSAL });
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  }, 20_000);

  it("lib/bundle-source localBundleClient + printBundleLinkError propagates guided /healthz refusal in both --json and human modes", async () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const clientFactory = vi.fn();
    const lifecycleDeps: LifecycleDeps = {
      spawn: vi.fn(),
      fetch: vi.fn(() => Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({ ...GUIDED_REFUSAL }) })),
      fetchListenerHealth: vi.fn(() => Promise.reject(new Error("unexpected listener health probe"))),
      kill: vi.fn(() => true),
      readFile: vi.fn((p: string) => p.endsWith("daemon.json") ? JSON.stringify({ pid: 4242, port: 7433 }) : null),
      writeFile: vi.fn(),
      removeFile: vi.fn(),
      exists: vi.fn((p: string) => p.endsWith("daemon.json")),
      mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 0),
      isProcessAlive: vi.fn(() => true),
      sleep: () => Promise.resolve(),
      homeDir: "/tmp/ob79-bundle-source-home",
    };

    let caught: unknown;
    try {
      await localBundleClient({ lifecycleDeps, clientFactory });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(clientFactory).not.toHaveBeenCalled();

    process.exitCode = 0;
    printBundleLinkError(caught, true);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, ...GUIDED_REFUSAL });
    expect(stderr).toHaveBeenCalledWith(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    expect(process.exitCode).toBe(1);

    stdout.mockClear();
    stderr.mockClear();
    process.exitCode = 0;
    printBundleLinkError(caught, false);
    expect(stdout).not.toHaveBeenCalled();
    const humanStderr = stderr.mock.calls.map((c) => String(c[0])).join("\n");
    expect(humanStderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    expect(humanStderr).not.toContain("verified local daemon");
    expect(process.exitCode).toBe(1);
  });
});
