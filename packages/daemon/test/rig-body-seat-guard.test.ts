// workspaces-q0ygw.6: RigBodySeatGuard puts a graph exec step to the seat's own rig-body guard (the asset this daemon ships, the
// script the Bash PreToolUse hook runs) exactly as the hook puts a direct Bash command, and fails closed when it cannot ask.
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { claudeRigBodyGuardScriptPath } from "../src/adapters/claude-rig-body-guard.js";
import { RigBodySeatGuard, posixCommandLine, posixWord } from "../src/adapters/rig-body-seat-guard.js";
import * as surface from "../src/seat-guard-surface.js";

const real = new RigBodySeatGuard();
const hook = createRequire(import.meta.url)(claudeRigBodyGuardScriptPath()) as { hookDecision: (raw: string) => { output: unknown } };
const hookRefuses = (command: string): boolean => hook.hookDecision(JSON.stringify({ tool_name: "Bash", tool_input: { command } })).output !== null;

describe("RigBodySeatGuard over the shipped rig-body guard", () => {
  it("loads the guard asset this daemon ships", () => {
    expect(existsSync(claudeRigBodyGuardScriptPath())).toBe(true);
  });

  const refused: { name: string; argv: string[]; rule: RegExp }[] = [
    { name: "pkill -f", argv: ["/usr/bin/pkill", "-f", "a[b]c"], rule: /pkill/i },
    { name: "pkill by name", argv: ["pkill", "sleep"], rule: /pkill/i },
    { name: "killall", argv: ["/usr/bin/killall", "sleep"], rule: /killall/i },
    { name: "a process-group kill", argv: ["/usr/bin/kill", "-9", "--", "-4242"], rule: /group|kill/i },
    { name: "sh -c wrapping pkill -f", argv: ["/bin/sh", "-c", "pkill -f x"], rule: /pkill/i },
    { name: "env wrapping pkill -f", argv: ["/usr/bin/env", "pkill", "-f", "x"], rule: /pkill/i },
    { name: "git without core.hooksPath=/dev/null", argv: ["/usr/bin/git", "-C", "/tmp/r", "commit", "-m", "m"], rule: /hooksPath/ },
  ];
  for (const c of refused) {
    it(`refuses ${c.name} with the guard's own reason, as the hook refuses the same command typed directly`, async () => {
      const verdict = await real.verdictOn(c.argv);
      expect(verdict.kind).toBe("refused");
      if (verdict.kind === "refused") expect(verdict.reason).toMatch(c.rule);
      expect(hookRefuses(posixCommandLine(c.argv))).toBe(true);
    });
  }

  const allowed: { name: string; argv: string[] }[] = [
    { name: "a harmless program", argv: ["/usr/bin/true"] },
    { name: "a kill by pid", argv: ["/usr/bin/kill", "4242"] },
    { name: "git with core.hooksPath=/dev/null", argv: ["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-C", "/tmp/r", "status"] },
    { name: "text that only mentions a kill", argv: ["/usr/bin/echo", "pkill -f x"] },
    { name: "an argument with a single quote", argv: ["/usr/bin/printf", "%s", "it's fine"] },
  ];
  for (const c of allowed) {
    it(`allows ${c.name}`, async () => {
      expect(await real.verdictOn(c.argv)).toEqual({ kind: "allowed" });
    });
  }

  it("quotes every argument so the guard reads the argv back unchanged", () => {
    expect(posixWord("it's")).toBe(`'it'"'"'s'`);
    expect(posixCommandLine(["/bin/sh", "-c", "a b"])).toBe(`'/bin/sh' '-c' 'a b'`);
  });

  it("exposes the adapter on the narrow seat-guard surface", () => {
    expect(surface.RigBodySeatGuard).toBe(RigBodySeatGuard);
    expect(surface.posixCommandLine).toBe(posixCommandLine);
  });
});

describe("RigBodySeatGuard fails closed", () => {
  const harmless = ["/usr/bin/true"];
  it("refuses every step when the guard script cannot be loaded", async () => {
    const guard = new RigBodySeatGuard("/nonexistent/rig-body-guard.cjs", () => { throw new Error("ENOENT: no such file"); });
    const verdict = await guard.verdictOn(harmless);
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") expect(verdict.reason).toMatch(/could not be loaded.*ENOENT.*refused while the guard is unavailable/);
  });

  it("refuses when the loaded module has no hookDecision", async () => {
    const verdict = await new RigBodySeatGuard("/x.cjs", () => ({ check: () => ({ block: false }) })).verdictOn(harmless);
    expect(verdict).toMatchObject({ kind: "refused" });
  });

  it("refuses when hookDecision throws", async () => {
    const verdict = await new RigBodySeatGuard("/x.cjs", () => ({ hookDecision: () => { throw new Error("boom"); } })).verdictOn(harmless);
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") expect(verdict.reason).toMatch(/boom/);
  });

  it("refuses an answer it does not read, and allows only an explicit null output", async () => {
    const answering = (answer: unknown) => new RigBodySeatGuard("/x.cjs", () => ({ hookDecision: () => answer })).verdictOn(harmless);
    expect(await answering(undefined)).toMatchObject({ kind: "refused" });
    expect(await answering({})).toMatchObject({ kind: "refused" });
    expect(await answering({ output: { hookSpecificOutput: { permissionDecision: "allow" } } })).toMatchObject({ kind: "refused" });
    expect(await answering({ output: null })).toEqual({ kind: "allowed" });
    expect(await answering({ output: { hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } } })).toEqual({ kind: "refused", reason: "no" });
  });

  it("refuses an empty argv", async () => {
    expect(await real.verdictOn([])).toMatchObject({ kind: "refused" });
  });

  it("hands the guard the Bash hook event for the step's command line", async () => {
    const seen: string[] = [];
    await new RigBodySeatGuard("/x.cjs", () => ({ hookDecision: (raw: string) => { seen.push(raw); return { output: null }; } })).verdictOn(["/bin/echo", "a b"]);
    expect(seen.map((raw) => JSON.parse(raw) as unknown)).toEqual([{ tool_name: "Bash", tool_input: { command: `'/bin/echo' 'a b'` } }]);
  });
});
