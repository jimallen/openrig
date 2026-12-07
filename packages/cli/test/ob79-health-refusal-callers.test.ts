// workspaces-ob79.5 Slice 5a: CLI --json callers of getDaemonStatus/daemonStatusGuard propagate guided
// /healthz refusals (ob79 contract: one JSON document { ok: false, error, what_to_do, ... } on stdout,
// `what to do:` hint on stderr, non-zero exit, no follow-on daemon request). Human mode stays unchanged.
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonStatusGuard } from "../src/daemon-lifecycle.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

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

const originalExitCode = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

describe("workspaces-ob79.5 Slice 5a: daemonStatusGuard --json guided health refusal contract", () => {
  it("daemonStatusGuard with { json: true } emits one ob79 refusal document on stdout, hint on stderr, and sets exitCode 1 when status.healthRefusal is present", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = 0;

    expect(daemonStatusGuard({ state: "running", healthy: false, healthRefusal: { ...GUIDED_REFUSAL } }, { json: true })).toBe(false);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({ ok: false, ...GUIDED_REFUSAL });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    expect(process.exitCode).toBe(1);
  });

  it("negative controls: unguided/absent healthRefusal keeps existing JSON guard envelope, healthy returns true, and human mode stays unchanged", () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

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

    // Human mode stays unchanged (stderr 3-part, empty stdout)
    stdout.mockClear();
    stderr.mockClear();
    process.exitCode = 0;
    expect(daemonStatusGuard({ state: "running", healthy: false, healthRefusal: { ...GUIDED_REFUSAL } })).toBe(false);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalled();
    expect(stderr.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("what to do:");
    expect(process.exitCode).toBe(1);
  });

  it("AST pin: every daemonStatusGuard call in the 18 Slice 5a command files forwards an options object with json", () => {
    const missing: string[] = [];
    for (const file of SLICE_5A_FILES) {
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
            missing.push(`${file}:${line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      expect(callCount, `${file} should call daemonStatusGuard`).toBeGreaterThanOrEqual(1);
    }
    expect(missing).toEqual([]);
  });
});

interface CliRow {
  label: string;
  args: (fixturePath: string) => string[];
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
