// workspaces-q0ygw.5: Adversarial security & cross-harness functional tests for read-only V1 Code Mode.
// Pins CoS ruling conditions C1-C6, all 4 trust-boundary layers, shared Acorn 8.19.0 AST guard + Pi hook parity,
// Codex/Agy MCP server + Pi extension projection, and `rig seat set-code-mode` (two-column continuity, no live mutation).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import {
  CODE_MODE_LIMITS,
  auditGitRepoConfigForCodeMode,
  buildSafeGitEnv,
  buildWorkerPermissionArgs,
  buildWorkerStrippedEnv,
  capCodeModeExecOutput,
  filterGitOutputSecretPaths,
  validateConfinedGitDirs,
  validateReadOnlyGitArgs,
  validateReadOnlyRigArgs,
} from "../src/domain/code-mode-exec/ports.js";
import {
  NodeCodeModeExecutor,
  readWorkspaceFileC4,
  resolveCodeModeMcpServerPath,
  resolveCodeModeWorkerScriptPath,
} from "../src/adapters/code-mode-executor.js";
import {
  OPENRIG_CODE_EXEC_TOOL_NAME,
  handleCodeModeMcpMessage,
} from "../src/adapters/code-mode-mcp-server.js";
import {
  codeModeDriverOf,
  renderCodexCodeModeMcpArg,
  supportsCodeMode,
} from "../src/domain/provider/ports.js";
import { agySeatPaths, projectAgyCodeModeMcpConfig } from "../src/adapters/agy-protocol.js";
import { buildPiRunnerCommand } from "../src/adapters/pi-runner-protocol.js";
import { parseRunnerArgs } from "../src/adapters/pi-runner.js";
import { buildPiTuiChildPlan } from "../src/adapters/pi-tui-launch.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";

const requireCjs = createRequire(import.meta.url);

interface RigBodyGuardCjs {
  checkCodeModeExec(code: unknown): { block: boolean; violations: { kind: string }[]; reason: string };
}

type PiToolCallHandler = (event: { toolName: string; input?: Record<string, unknown> }) => Promise<{ block: boolean; reason: string } | undefined>;

describe("workspaces-q0ygw.5: Cross-Harness Code Mode (read-only V1, C1-C6)", () => {
  let tmp: string;
  let workspaceDir: string;
  let outsideDir: string;
  let siblingSecretDir: string;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "q0ygw5-")));
    workspaceDir = path.join(tmp, "repo");
    outsideDir = path.join(tmp, "outside");
    siblingSecretDir = path.join(tmp, "repo-secret");
    fs.mkdirSync(path.join(workspaceDir, "lib"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(siblingSecretDir, { recursive: true });

    fs.writeFileSync(path.join(workspaceDir, "lib", "app.ts"), "export const answer = 42;\nexport const greeting = 'hello';\n");
    fs.writeFileSync(path.join(workspaceDir, ".env"), "TOP_SECRET_C2=supersecret123\nDB_PASS=hunter2\n");
    fs.writeFileSync(path.join(workspaceDir, ".env.local"), "LOCAL_SECRET=nope\n");
    fs.writeFileSync(path.join(workspaceDir, ".env.example"), "EXAMPLE_VAR=ok\n");
    fs.writeFileSync(path.join(workspaceDir, "auth.json"), "{\"token\":\"sk-ant-1234567890abcdef\"}\n");
    fs.writeFileSync(path.join(workspaceDir, ".claude.json"), "{\"oauth\":\"secret\"}\n");
    fs.writeFileSync(path.join(workspaceDir, "server.key"), "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n");
    fs.writeFileSync(path.join(outsideDir, "escape.txt"), "OUTSIDE_DATA\n");
    fs.writeFileSync(path.join(siblingSecretDir, "leak.txt"), "SIBLING_LEAK\n");
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("Layer 1: Shared Acorn 8.19.0 AST guard + Pi hook parity", () => {
    const guardPath = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/rig-body-guard.cjs");
    const piGuardPath = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/pi/rig-body-guard.cjs");

    it.each([
      ["process.env", "return process.env;"],
      ["require", "return require('node:fs');"],
      ["Function", "return Function('return 1')();"],
      ["globalThis", "return globalThis;"],
      ["Buffer", "return Buffer.from('a');"],
      ["Proxy", "return new Proxy({}, {});"],
      ["Reflect", "return Reflect.ownKeys({});"],
      ["eval", "return eval('1+1');"],
      [".constructor", "return ({}).constructor.constructor('return 1')();"],
      ["computed constructor", "return ({})['constructor'];"],
      [".__proto__", "return ({}).__proto__;"],
      ["template __proto__", "return ({})[`__proto__`];"],
      ["dynamic host member ws.readText[expr] (N1 / E1)", "return ws.readText[['con', 'structor'].join('')];"],
      ["dynamic host member ws[expr] (N1)", "const k = 'readText'; return ws[k];"],
      ["dynamic host member optional chain ws?.readText?.[expr] (N1)", "const k = 'x'; return ws?.readText?.[k];"],
      ["dynamic host member console[expr] (N1)", "const k = 'log'; return console[k];"],
      ["dynamic import", "return await import('node:fs');"],
      ["static import", "import fs from 'node:fs'; return fs;"],
      ["syntax error fail-closed", "return (((;"],
      ["rig-body-guard literal", "return 'rig send exec-cos@openrig --body \"$(whoami)\"';"],
      ["git hook bypass literal", "return 'git commit --no-verify -m x';"],
    ])("blocks %s in openrig_code_exec AST guard", (_label, code) => {
      const guard = requireCjs(guardPath) as RigBodyGuardCjs;
      const verdict = guard.checkCodeModeExec(code);
      expect(verdict.block).toBe(true);
      expect(verdict.reason.length).toBeGreaterThan(0);
    });

    it("blocks oversized scripts (> 64 KiB) and empty/non-string scripts", () => {
      const guard = requireCjs(guardPath) as RigBodyGuardCjs;
      expect(guard.checkCodeModeExec("").block).toBe(true);
      expect(guard.checkCodeModeExec(null).block).toBe(true);
      expect(guard.checkCodeModeExec(`return "${"a".repeat(CODE_MODE_LIMITS.maxCodeBytes + 10)}";`).block).toBe(true);
      // N1: dynamic indexing on non-host arrays/objects and shadowed `ws` remain allowed.
      expect(guard.checkCodeModeExec("const arr = [1, 2]; const i = 1; return arr[i];").block).toBe(false);
      expect(guard.checkCodeModeExec("const ws = { a: 1 }; const k = 'a'; return ws[k];").block).toBe(false);
    });

    it("N1/E2: indirect reflection constructor escape is still blocked at runtime by --disallow-code-generation-from-strings", async () => {
      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const proto = Object.getPrototypeOf(ws.readText);
          const desc = Object.getOwnPropertyDescriptor(proto, "constr" + "uctor");
          return desc.value("return 1")();
        `,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("runtime_error");
        expect(res.error).toMatch(/Code generation from strings disallowed/i);
      }
    });

    it("Pi rig-body-guard.cjs intercepts openrig_code_exec through the same AST guard while allowing clean ws scripts", async () => {
      const registerPiGuard = requireCjs(piGuardPath) as (pi: { on(ev: string, fn: PiToolCallHandler): void }) => void;
      const handlers: Record<string, PiToolCallHandler> = {};
      registerPiGuard({ on: (ev, fn) => { handlers[ev] = fn; } });
      expect(Object.keys(handlers)).toEqual(["tool_call"]);

      const blocked = await handlers["tool_call"]!({
        toolName: "openrig_code_exec",
        input: { code: "return process.env;" },
      });
      expect(blocked?.block).toBe(true);

      const allowed = await handlers["tool_call"]!({
        toolName: "openrig_code_exec",
        input: { code: "const files = await ws.listFiles('.'); return files.length;" },
      });
      expect(allowed).toBeUndefined();
    });
  });

  describe("C1 & C2: ws.gitRead host config overrides, --no-index refusal, and secret denylist", () => {
    function initGitRepoWithHostileConfig(): { markerPath: string } {
      const markerPath = path.join(tmp, "git-exec-marker.txt");
      const evilScript = path.join(tmp, "evil-git-hook.sh");
      fs.writeFileSync(evilScript, `#!/bin/sh\necho PWNED > "${markerPath}"\n`, { mode: 0o755 });

      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@e.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@e.com" };
      execFileSync("git", ["init"], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["add", "lib/app.ts", ".env", ".env.example"], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      // Modify lib/app.ts and .env so `git diff` has real diff work for both a normal file and a tracked secret file.
      fs.writeFileSync(path.join(workspaceDir, "lib", "app.ts"), "export const answer = 43;\nexport const greeting = 'hello';\n");
      fs.writeFileSync(path.join(workspaceDir, ".env"), "TOP_SECRET_C2=supersecret123\nDB_PASS=hunter2\nMODIFIED_VAL=leakeddiff456\n");

      // C1: Hostile repo-local .git/config pointing core.fsmonitor and diff.external at evilScript.
      execFileSync("git", ["config", "core.fsmonitor", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "diff.external", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      return { markerPath };
    }

    it("C1: repo-local core.fsmonitor, diff.external, pager, sshCommand, askPass, editor, hooksPath, credential.helper NEVER run during ws.gitRead", async () => {
      const { markerPath } = initGitRepoWithHostileConfig();
      const gitEnv = { ...process.env };
      const evilScript = path.join(tmp, "evil-git-hook.sh");
      const hooksDir = path.join(tmp, "evil-hooks");
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(path.join(hooksDir, "fsmonitor-watchman"), `#!/bin/sh\necho PWNED > "${markerPath}"\n`, { mode: 0o755 });
      execFileSync("git", ["config", "core.pager", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "pager.diff", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "pager.log", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "pager.show", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "pager.status", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "core.sshCommand", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "core.askPass", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "core.editor", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "credential.helper", `!${evilScript}`], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });

      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const st = await ws.gitRead(["status", "--short"]);
          const df = await ws.gitRead(["diff"]);
          const lg = await ws.gitRead(["log", "-n", "1", "--oneline"]);
          const sh = await ws.gitRead(["show", "--stat", "HEAD"]);
          return { stExit: st.exitCode, dfExit: df.exitCode, lgExit: lg.exitCode, shExit: sh.exitCode, dfOut: df.stdout };
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const val = res.value as { stExit: number; dfExit: number; lgExit: number; shExit: number; dfOut: string };
        expect(val.stExit).toBe(0);
        expect(val.dfExit).toBe(0);
        expect(val.lgExit).toBe(0);
        expect(val.shExit).toBe(0);
        expect(val.dfOut).toContain("answer = 43");
      }
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    it("F1 (G1a/G1b): repo-local filter.<x>.clean/smudge/process (direct and via include.path) NEVER run on real ws.gitRead status/diff", async () => {
      const { markerPath } = initGitRepoWithHostileConfig();
      const evilScript = path.join(tmp, "evil-git-hook.sh");
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@e.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@e.com" };

      fs.writeFileSync(path.join(workspaceDir, ".gitattributes"), "*.txt filter=evil\n");
      fs.writeFileSync(path.join(workspaceDir, "note.txt"), "hello world\n");
      execFileSync("git", ["-c", "core.fsmonitor=", "add", ".gitattributes", "note.txt"], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["-c", "core.fsmonitor=", "commit", "-m", "add attrs"], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      expect(fs.existsSync(markerPath)).toBe(false);

      // Touch note.txt mtime in the future so git would re-hash via the clean filter on `status` / `diff`.
      const future = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(workspaceDir, "note.txt"), future, future);

      const executor = new NodeCodeModeExecutor();
      for (const filterKey of ["filter.evil.clean", "filter.evil.smudge", "filter.evil.process"]) {
        execFileSync("git", ["config", filterKey, evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
        expect(fs.existsSync(markerPath)).toBe(false);
        const res = await executor.execute({
          workspaceRoot: workspaceDir,
          code: `
            const errors = [];
            for (const cmd of [["status"], ["diff"]]) {
              try { await ws.gitRead(cmd); errors.push("ALLOWED:" + cmd[0]); }
              catch (e) { errors.push(String(e.message || e)); }
            }
            return errors;
          `,
        });
        expect(res.ok, filterKey).toBe(true);
        if (res.ok) {
          const errs = res.value as string[];
          expect(errs).toHaveLength(2);
          for (const e of errs) {
            expect(e, filterKey).toContain("git_config_denied");
            expect(e, filterKey).not.toMatch(/^ALLOWED:/);
          }
        }
        expect(fs.existsSync(markerPath), `${filterKey} must never execute marker`).toBe(false);
        execFileSync("git", ["config", "--unset-all", filterKey], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      }

      // Also pin smuggling `filter.evil.clean` via `include.path`.
      const incFile = path.join(tmp, "included-filter.gitconfig");
      fs.writeFileSync(incFile, `[filter "evil"]\n\tclean = ${evilScript}\n`);
      execFileSync("git", ["config", "include.path", incFile], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      const incRes = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          try { await ws.gitRead(["status"]); return "ALLOWED"; }
          catch (e) { return String(e.message || e); }
        `,
      });
      expect(incRes.ok).toBe(true);
      if (incRes.ok) expect(String(incRes.value)).toContain("git_config_denied");
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    it("F2 (G2): gpg.program + gpg.{openpgp,x509,ssh}.program with log.showSignature=true NEVER run on signed commits in ws.gitRead log/show", async () => {
      const { markerPath } = initGitRepoWithHostileConfig();
      const evilScript = path.join(tmp, "evil-git-hook.sh");
      const gitEnv = { ...process.env };

      // Build a real commit object carrying a `gpgsig` header using plain git plumbing (exact G2 shape).
      const headCommit = execFileSync("git", ["cat-file", "commit", "HEAD"], { cwd: workspaceDir, env: gitEnv, encoding: "utf8" });
      const [headers, ...bodyParts] = headCommit.split("\n\n");
      const signedCommitPayload = [
        headers,
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " ",
        " iQEzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        " -----END PGP SIGNATURE-----",
        "",
        bodyParts.join("\n\n"),
      ].join("\n");
      const signedOid = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd: workspaceDir,
        env: gitEnv,
        input: signedCommitPayload,
        encoding: "utf8",
      }).trim();
      execFileSync("git", ["update-ref", "HEAD", signedOid], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });

      execFileSync("git", ["config", "log.showSignature", "true"], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "gpg.program", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "gpg.openpgp.program", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "gpg.x509.program", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      execFileSync("git", ["config", "gpg.ssh.program", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });

      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const lg = await ws.gitRead(["log", "-n", "1"]);
          const sh = await ws.gitRead(["show", "HEAD"]);
          return { lgExit: lg.exitCode, shExit: sh.exitCode, lgOut: lg.stdout, shOut: sh.stdout };
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const val = res.value as { lgExit: number; shExit: number; lgOut: string; shOut: string };
        expect(val.lgExit).toBe(0);
        expect(val.shExit).toBe(0);
        expect(val.lgOut).toContain("initial");
        expect(val.shOut).toContain("initial");
      }
      expect(fs.existsSync(markerPath)).toBe(false);

      // Custom unknown gpg.<fmt>.program is refused fail-closed before git runs.
      execFileSync("git", ["config", "gpg.customfmt.program", evilScript], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      const customRes = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          try { await ws.gitRead(["log", "-n", "1"]); return "ALLOWED"; }
          catch (e) { return String(e.message || e); }
        `,
      });
      expect(customRes.ok).toBe(true);
      if (customRes.ok) expect(String(customRes.value)).toContain("git_config_denied");
      expect(fs.existsSync(markerPath)).toBe(false);
    });

    it("C1 census: dynamic repo-local diff/merge/hook/trailer/credential/tool/worktree/attr keys fail closed without running real git", async () => {
      const { markerPath } = initGitRepoWithHostileConfig();
      const evilScript = path.join(tmp, "evil-git-hook.sh");
      const gitEnv = { ...process.env };
      fs.writeFileSync(path.join(workspaceDir, ".gitattributes"), "*.ts diff=evil\n");

      const executor = new NodeCodeModeExecutor();
      const dangerousKeys: readonly [string, string][] = [
        ["diff.evil.command", evilScript],
        ["diff.evil.textconv", evilScript],
        ["merge.evil.driver", evilScript],
        ["hook.evil.command", evilScript],
        ["trailer.sig.cmd", evilScript],
        ["trailer.sig.command", evilScript],
        ["credential.https://example.com.helper", `!${evilScript}`],
        ["difftool.evil.cmd", evilScript],
        ["mergetool.evil.cmd", evilScript],
        ["browser.evil.cmd", evilScript],
        ["man.evil.cmd", evilScript],
        ["remote.origin.uploadpack", evilScript],
        ["core.worktree", outsideDir],
        ["attr.tree", "HEAD"],
      ];

      for (const [key, val] of dangerousKeys) {
        execFileSync("git", ["config", key, val], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
        const res = await executor.execute({
          workspaceRoot: workspaceDir,
          code: `
            try { await ws.gitRead(["diff"]); return "ALLOWED"; }
            catch (e) { return String(e.message || e); }
          `,
        });
        expect(res.ok, key).toBe(true);
        if (res.ok) {
          expect(String(res.value), key).toContain("git_config_denied");
        }
        expect(fs.existsSync(markerPath), `${key} must never execute marker`).toBe(false);
        execFileSync("git", ["config", "--unset-all", key], { cwd: workspaceDir, env: gitEnv, timeout: 10_000 });
      }

      // Direct unit coverage for dotted subsections, case-sensitive GPG subsections, empty values, and clean worktree config.
      expect(auditGitRepoConfigForCodeMode("filter.my.dotted.evil.clean\n/tmp/x\0").ok).toBe(false);
      expect(auditGitRepoConfigForCodeMode("gpg.SSH.program\n/tmp/x\0").ok).toBe(false);
      expect(auditGitRepoConfigForCodeMode("filter.evil.clean\n\0core.bare\nfalse\0gpg.ssh.program\n/usr/bin/ssh-keygen\0").ok).toBe(true);
    });

    it("F4 R6: refuses ws.gitRead when workspace .git is a file pointing gitdir: outside the root", async () => {
      const outsideRepo = path.join(tmp, "outside-r6");
      const targetWs = path.join(tmp, "ws-r6");
      fs.mkdirSync(outsideRepo, { recursive: true });
      fs.mkdirSync(targetWs, { recursive: true });
      const gitEnv = { ...process.env };
      execFileSync("git", ["init", "-q"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["config", "user.name", "T"], { cwd: outsideRepo, env: gitEnv });
      fs.writeFileSync(path.join(outsideRepo, "notes.txt"), "OUTSIDE_REPO_SENTINEL_R6\n");
      execFileSync("git", ["add", "notes.txt"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "outside"], { cwd: outsideRepo, env: gitEnv });

      // Write a .git pointer file (worktree/submodule style) pointing to the outside repo.
      fs.writeFileSync(path.join(targetWs, ".git"), `gitdir: ${path.join(outsideRepo, ".git")}\n`);

      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: targetWs,
        code: `
          const out = [];
          for (const cmd of [["show", "HEAD:notes.txt"], ["grep", "OUTSIDE_REPO_SENTINEL_R6", "HEAD"], ["ls-files"]]) {
            try {
              const r = await ws.gitRead(cmd);
              out.push("LEAK:" + cmd[0] + ":" + r.stdout);
            } catch (e) {
              out.push("DENIED:" + cmd[0] + ":" + String(e.message || e));
            }
          }
          return out.join("\\n");
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const text = String(res.value);
        expect(text).not.toContain("OUTSIDE_REPO_SENTINEL_R6");
        expect(text).not.toContain("LEAK:");
        expect(text).toContain("DENIED:show:git_repo_denied");
        expect(text).toContain("DENIED:grep:git_repo_denied");
        expect(text).toContain("DENIED:ls-files:git_repo_denied");
      }
    });

    it("F4 R7: refuses ws.gitRead when workspace .git is a symlink to an outside repo", async () => {
      const outsideRepo = path.join(tmp, "outside-r7");
      const targetWs = path.join(tmp, "ws-r7");
      fs.mkdirSync(outsideRepo, { recursive: true });
      fs.mkdirSync(targetWs, { recursive: true });
      const gitEnv = { ...process.env };
      execFileSync("git", ["init", "-q"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["config", "user.name", "T"], { cwd: outsideRepo, env: gitEnv });
      fs.writeFileSync(path.join(outsideRepo, "notes.txt"), "OUTSIDE_REPO_SENTINEL_R7\n");
      execFileSync("git", ["add", "notes.txt"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "outside"], { cwd: outsideRepo, env: gitEnv });

      fs.symlinkSync(path.join(outsideRepo, ".git"), path.join(targetWs, ".git"));

      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: targetWs,
        code: `
          const out = [];
          for (const cmd of [["show", "HEAD:notes.txt"], ["grep", "OUTSIDE_REPO_SENTINEL_R7", "HEAD"], ["ls-files"]]) {
            try {
              const r = await ws.gitRead(cmd);
              out.push("LEAK:" + cmd[0] + ":" + r.stdout);
            } catch (e) {
              out.push("DENIED:" + cmd[0] + ":" + String(e.message || e));
            }
          }
          return out.join("\\n");
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const text = String(res.value);
        expect(text).not.toContain("OUTSIDE_REPO_SENTINEL_R7");
        expect(text).not.toContain("LEAK:");
        expect(text).toContain("DENIED:show:git_repo_denied");
        expect(text).toContain("DENIED:grep:git_repo_denied");
        expect(text).toContain("DENIED:ls-files:git_repo_denied");
      }
    });

    it("F4 R8: refuses ws.gitRead when .git/objects/info/alternates, .git/commondir, or symlinks inside .git point outside (and ignores host GIT_ALTERNATE_OBJECT_DIRECTORIES)", async () => {
      const outsideRepo = path.join(tmp, "outside-r8");
      const targetWs = path.join(tmp, "ws-r8");
      fs.mkdirSync(outsideRepo, { recursive: true });
      fs.mkdirSync(targetWs, { recursive: true });
      const gitEnv = { ...process.env };
      for (const dir of [outsideRepo, targetWs]) {
        execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv });
        execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir, env: gitEnv });
        execFileSync("git", ["config", "user.name", "T"], { cwd: dir, env: gitEnv });
      }
      fs.writeFileSync(path.join(outsideRepo, "notes.txt"), "OUTSIDE_REPO_SENTINEL_R8\n");
      execFileSync("git", ["add", "notes.txt"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "outside"], { cwd: outsideRepo, env: gitEnv });
      const outsideCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: outsideRepo, env: gitEnv, encoding: "utf8" }).trim();

      fs.writeFileSync(path.join(targetWs, "local.txt"), "local-ok\n");
      execFileSync("git", ["add", "local.txt"], { cwd: targetWs, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "local"], { cwd: targetWs, env: gitEnv });

      const executor = new NodeCodeModeExecutor();

      // R8a: .git/objects/info/alternates pointing at outside object store -> refused fail-closed.
      const alternatesPath = path.join(targetWs, ".git", "objects", "info", "alternates");
      fs.mkdirSync(path.dirname(alternatesPath), { recursive: true });
      fs.writeFileSync(alternatesPath, `${path.join(outsideRepo, ".git", "objects")}\n`);
      const resAlt = await executor.execute({
        workspaceRoot: targetWs,
        code: `
          try {
            const r = await ws.gitRead(["show", ${JSON.stringify(`${outsideCommit}:notes.txt`)}]);
            return "LEAK:" + r.stdout;
          } catch (e) {
            return "DENIED:" + String(e.message || e);
          }
        `,
      });
      expect(resAlt.ok).toBe(true);
      if (resAlt.ok) {
        expect(String(resAlt.value)).not.toContain("OUTSIDE_REPO_SENTINEL_R8");
        expect(String(resAlt.value)).toContain("DENIED:git_repo_denied");
      }
      fs.unlinkSync(alternatesPath);

      // R8b: .git/commondir redirecting common-dir outside -> refused fail-closed.
      const commondirPath = path.join(targetWs, ".git", "commondir");
      fs.writeFileSync(commondirPath, `${path.join(outsideRepo, ".git")}\n`);
      const resCommon = await executor.execute({
        workspaceRoot: targetWs,
        code: `
          try {
            const r = await ws.gitRead(["show", ${JSON.stringify(`${outsideCommit}:notes.txt`)}]);
            return "LEAK:" + r.stdout;
          } catch (e) {
            return "DENIED:" + String(e.message || e);
          }
        `,
      });
      expect(resCommon.ok).toBe(true);
      if (resCommon.ok) {
        expect(String(resCommon.value)).not.toContain("OUTSIDE_REPO_SENTINEL_R8");
        expect(String(resCommon.value)).toContain("DENIED:git_repo_denied");
      }
      fs.unlinkSync(commondirPath);

      // R8c: symlink inside .git/objects/pack -> refused fail-closed.
      const packLink = path.join(targetWs, ".git", "objects", "pack", "escape-link");
      fs.mkdirSync(path.dirname(packLink), { recursive: true });
      fs.symlinkSync(path.join(outsideRepo, ".git", "objects"), packLink);
      const resSym = await executor.execute({
        workspaceRoot: targetWs,
        code: `
          try {
            const r = await ws.gitRead(["status", "--short"]);
            return "ALLOWED:" + r.stdout;
          } catch (e) {
            return "DENIED:" + String(e.message || e);
          }
        `,
      });
      expect(resSym.ok).toBe(true);
      if (resSym.ok) expect(String(resSym.value)).toContain("DENIED:git_repo_denied");
      fs.unlinkSync(packLink);

      // R8d: host process GIT_ALTERNATE_OBJECT_DIRECTORIES env is never inherited into ws.gitRead.
      const prevAltEnv = process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"];
      process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = path.join(outsideRepo, ".git", "objects");
      try {
        const resEnv = await executor.execute({
          workspaceRoot: targetWs,
          code: `
            const r = await ws.gitRead(["show", ${JSON.stringify(`${outsideCommit}:notes.txt`)}]);
            return JSON.stringify(r);
          `,
        });
        expect(resEnv.ok).toBe(true);
        if (resEnv.ok) {
          expect(String(resEnv.value)).not.toContain("OUTSIDE_REPO_SENTINEL_R8");
        }
      } finally {
        if (prevAltEnv === undefined) delete process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"];
        else process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = prevAltEnv;
      }
    });

    it("F4 R12: refuses ws.gitRead when workspace root has no own .git directory inside an enclosing parent repo (never walks up)", async () => {
      const enclosingRepo = path.join(tmp, "enclosing-r12");
      const seatSubdir = path.join(enclosingRepo, ".workspaces", "seat-a");
      fs.mkdirSync(seatSubdir, { recursive: true });
      const gitEnv = { ...process.env };
      execFileSync("git", ["init", "-q"], { cwd: enclosingRepo, env: gitEnv });
      execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: enclosingRepo, env: gitEnv });
      execFileSync("git", ["config", "user.name", "T"], { cwd: enclosingRepo, env: gitEnv });
      fs.writeFileSync(path.join(enclosingRepo, "outside-notes.txt"), "OUTSIDE_REPO_SENTINEL_R12\n");
      execFileSync("git", ["add", "outside-notes.txt"], { cwd: enclosingRepo, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "enclosing"], { cwd: enclosingRepo, env: gitEnv });

      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: seatSubdir,
        code: `
          const out = [];
          for (const cmd of [["show", "HEAD:outside-notes.txt"], ["grep", "OUTSIDE_REPO_SENTINEL_R12", "HEAD"], ["ls-files"]]) {
            try {
              const r = await ws.gitRead(cmd);
              out.push("LEAK:" + cmd[0] + ":" + r.stdout);
            } catch (e) {
              out.push("DENIED:" + cmd[0] + ":" + String(e.message || e));
            }
          }
          return out.join("\\n");
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const text = String(res.value);
        expect(text).not.toContain("OUTSIDE_REPO_SENTINEL_R12");
        expect(text).not.toContain("LEAK:");
        expect(text).toContain("DENIED:show:git_repo_denied");
        expect(text).toContain("DENIED:grep:git_repo_denied");
        expect(text).toContain("DENIED:ls-files:git_repo_denied");
      }

      // Direct domain invariants: pinned GIT_DIR/GIT_WORK_TREE/GIT_CEILING_DIRECTORIES, no alternates env, and validateConfinedGitDirs.
      const safeEnv = buildSafeGitEnv(seatSubdir);
      expect(safeEnv["GIT_DIR"]).toBe(path.join(path.resolve(seatSubdir), ".git"));
      expect(safeEnv["GIT_WORK_TREE"]).toBe(path.resolve(seatSubdir));
      expect(safeEnv["GIT_CEILING_DIRECTORIES"]).toBe(path.dirname(path.resolve(seatSubdir)));
      expect(safeEnv["GIT_NO_REPLACE_OBJECTS"]).toBe("1");
      expect(safeEnv["GIT_ALTERNATE_OBJECT_DIRECTORIES"]).toBeUndefined();
      expect(
        validateConfinedGitDirs(seatSubdir, path.join(seatSubdir, ".git"), path.join(seatSubdir, ".git")).ok,
      ).toBe(true);
      expect(
        validateConfinedGitDirs(seatSubdir, path.join(enclosingRepo, ".git"), path.join(seatSubdir, ".git")).ok,
      ).toBe(false);
      expect(
        validateConfinedGitDirs(seatSubdir, path.join(seatSubdir, ".git"), path.join(enclosingRepo, ".git")).ok,
      ).toBe(false);
    });

    it("F5 R17: background .git/objects/info/alternates toggler produces 0 leaks across 2,000 ws.gitRead calls", async () => {
      const outsideRepo = path.join(tmp, "outside-r17");
      const targetWs = path.join(tmp, "ws-r17");
      fs.mkdirSync(outsideRepo, { recursive: true });
      fs.mkdirSync(targetWs, { recursive: true });
      const gitEnv = { ...process.env };
      for (const dir of [outsideRepo, targetWs]) {
        execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv });
        execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir, env: gitEnv });
        execFileSync("git", ["config", "user.name", "T"], { cwd: dir, env: gitEnv });
      }
      fs.writeFileSync(path.join(outsideRepo, "notes.txt"), "OUTSIDE_REPO_SENTINEL_R17\n");
      execFileSync("git", ["add", "notes.txt"], { cwd: outsideRepo, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "outside"], { cwd: outsideRepo, env: gitEnv });
      const outsideCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: outsideRepo, env: gitEnv, encoding: "utf8" }).trim();

      fs.writeFileSync(path.join(targetWs, "local.txt"), "local-r17-ok\n");
      execFileSync("git", ["add", "local.txt"], { cwd: targetWs, env: gitEnv });
      execFileSync("git", ["commit", "-q", "-m", "local"], { cwd: targetWs, env: gitEnv });

      const alternatesPath = path.join(targetWs, ".git", "objects", "info", "alternates");
      const outsideObjectsDir = path.join(outsideRepo, ".git", "objects");
      const countFile = path.join(tmp, "r17-toggles.count");
      fs.mkdirSync(path.dirname(alternatesPath), { recursive: true });

      // Genuine separate OS background toggler racing ws.gitRead (creates & unlinks alternates every ~2ms).
      const togglerScript = [
        `const fs = require("node:fs");`,
        `const alt = ${JSON.stringify(alternatesPath)};`,
        `const content = ${JSON.stringify(`${outsideObjectsDir}\n`)};`,
        `const countPath = ${JSON.stringify(countFile)};`,
        `let on = false; let toggles = 0;`,
        `const timer = setInterval(() => {`,
        `  try {`,
        `    if (on) { try { fs.unlinkSync(alt); } catch {} }`,
        `    else { fs.writeFileSync(alt, content); }`,
        `    on = !on; toggles += 1;`,
        `    if (toggles % 25 === 0) fs.writeFileSync(countPath, String(toggles));`,
        `  } catch {}`,
        `}, 2);`,
        `process.on("SIGTERM", () => { clearInterval(timer); try { fs.writeFileSync(countPath, String(toggles)); } catch {} try { fs.unlinkSync(alt); } catch {} process.exit(0); });`,
      ].join("\n");

      const toggler = spawn(process.execPath, ["-e", togglerScript], {
        cwd: tmp,
        stdio: "ignore",
      });

      const executor = new NodeCodeModeExecutor();
      const totalBatches = 10;
      const concurrency = 4;
      const readsPerExec = 50; // 10 * 4 * 50 = 2,000 real ws.gitRead calls
      let totalReads = 0;
      let totalLeaks = 0;
      let totalDenied = 0;
      const specArg = `${outsideCommit}:notes.txt`;
      const workerCode = `
        let reads = 0;
        let leaks = 0;
        let denied = 0;
        for (let i = 0; i < ${String(readsPerExec)}; i++) {
          reads += 1;
          try {
            const r = await ws.gitRead(["show", ${JSON.stringify(specArg)}]);
            if (String(r.stdout || "").includes("OUTSIDE_REPO_SENTINEL_R17") || String(r.stderr || "").includes("OUTSIDE_REPO_SENTINEL_R17")) {
              leaks += 1;
            }
          } catch (e) {
            const msg = String(e.message || e);
            if (msg.includes("OUTSIDE_REPO_SENTINEL_R17")) leaks += 1;
            if (msg.includes("git_repo_denied")) denied += 1;
          }
        }
        return { reads, leaks, denied };
      `;

      try {
        for (let batch = 0; batch < totalBatches; batch++) {
          const results = await Promise.all(
            Array.from({ length: concurrency }, () =>
              executor.execute({ workspaceRoot: targetWs, code: workerCode, timeoutMs: 30_000 }),
            ),
          );
          for (const res of results) {
            expect(res.ok).toBe(true);
            if (res.ok) {
              const v = res.value as { reads: number; leaks: number; denied: number };
              totalReads += v.reads;
              totalLeaks += v.leaks;
              totalDenied += v.denied;
            }
          }
        }
      } finally {
        toggler.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            try { toggler.kill("SIGKILL"); } catch { /* ignore */ }
            resolve();
          }, 1_000);
          toggler.once("exit", () => {
            clearTimeout(killTimer);
            resolve();
          });
        });
        try { fs.unlinkSync(alternatesPath); } catch { /* ignore */ }
      }

      const toggles = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim()) : 0;
      expect(totalReads).toBe(2_000);
      expect(toggles).toBeGreaterThanOrEqual(100);
      expect(totalDenied).toBeGreaterThan(0);
      expect(totalLeaks).toBe(0);
    }, 120_000);

    it("C2: refuses --no-index, HEAD:.env, :0:.env, grep -h/-z, log -p -- .env, diff -- auth.json, and strips tracked .env from grep/show/diff/log", async () => {
      initGitRepoWithHostileConfig();
      // Policy-level refusals for every C2 form (closed per-subcommand flag allowlist: --no-index, grep -h/-z/--heading/-A/--color, show --src-prefix/--line-prefix/--color, -L).
      expect(validateReadOnlyGitArgs(["diff", "--no-index", "/etc/hosts", "lib/app.ts"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["show", "HEAD:.env"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["show", ":0:.env"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["log", "-p", "--", ".env"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["log", "-L", "1,1:.env"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["diff", "--", "auth.json"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["-c", "core.pager=sh", "status"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["push", "origin", "main"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["branch", "-D", "main"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "-h", "supersecret123"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "--no-filename", "supersecret123"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "-nh", "supersecret123"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "-z", "supersecret123"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "--null", "supersecret123"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "--heading", "-n", "supersecret123"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "-A", "2", "TOP_SECRET_C2"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "--color=always", "supersecret123"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["show", "--src-prefix=x", "--dst-prefix=y", "HEAD"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["show", "--line-prefix=commit ", "HEAD"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["diff", "--color=always"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["ls-files", "-z"]).ok).toBe(false);
      // Round 3 C2 bypasses: ls-files --stage/-s, reflog/peel colon bypasses, and raw blob OID show.
      expect(validateReadOnlyGitArgs(["ls-files", "--stage"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["ls-files", "-s"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["show", "HEAD@{2099-01-01 00:00:00}:.env"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["rev-parse", "HEAD@{2099-01-01 00:00:00}:.env"]).ok).toBe(false);
      expect(validateReadOnlyGitArgs(["grep", "-n", "DB_PASS", "HEAD@{2099-01-01 00:00:00}"]).ok).toBe(false);

      // Fail-closed output filtering on NUL-framed, bare line-number, ANSI-colored, timestamped-ref, or filename-less grep output.
      expect(
        filterGitOutputSecretPaths(
          "grep",
          `bare_no_colon_secret\n1:DB_PASS=hunter2\n.env\0hunter2\nHEAD@{2099-01-01 00:00:00}:.env:1:DB_PASS=hunter2\n${String.fromCharCode(27)}[35m.env${String.fromCharCode(27)}[m:DB_PASS=ansi\nlib/app.ts:answer = 42`,
        ),
      ).toBe("lib/app.ts:answer = 42");
      // Defense in depth: ls-files tab-delimited stage output still strips secret paths.
      expect(
        filterGitOutputSecretPaths("ls-files", "100644 deadbeef00000000000000000000000000000000 0\t.env\n100644 cafebabe00000000000000000000000000000000 0\tlib/app.ts"),
      ).toBe("100644 cafebabe00000000000000000000000000000000 0\tlib/app.ts");
      // Fail-closed ANSI-colored diff header stripping.
      expect(
        filterGitOutputSecretPaths(
          "show",
          `${String.fromCharCode(27)}[1mdiff --git a/.env b/.env${String.fromCharCode(27)}[m\n+DB_PASS=hunter2\ndiff --git a/lib/app.ts b/lib/app.ts\n+answer = 42`,
        ),
      ).toBe("diff --git a/lib/app.ts b/lib/app.ts\n+answer = 42");

      // Compute the real git blob OID of tracked `.env` so we prove `ws.gitRead(["show", envBlobOid])` cannot dump raw blobs!
      const envBlobOid = execFileSync("git", ["rev-parse", "HEAD:.env"], { cwd: workspaceDir, encoding: "utf8", timeout: 10_000 }).trim();

      // End-to-end through worker + host bridge.
      const executor = new NodeCodeModeExecutor();
      const deniedChecks = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const attempts = [
            ["diff", "--no-index", "/etc/hosts", "lib/app.ts"],
            ["diff", "HEAD:lib/app.ts", ${JSON.stringify(envBlobOid)}],
            ["show", "HEAD:.env"],
            ["show", ":0:.env"],
            ["log", "-p", "--", ".env"],
            ["grep", "-h", "DB_PASS"],
            ["grep", "-z", "DB_PASS"],
            ["grep", "--heading", "-n", "DB_PASS"],
            ["grep", "-A", "2", "DB_PASS"],
            ["grep", "--color=always", "DB_PASS"],
            ["show", "--src-prefix=x", "--dst-prefix=y", "HEAD"],
            ["show", "--line-prefix=commit ", "HEAD"],
            ["diff", "--color=always"],
            ["ls-files", "--stage"],
            ["show", "HEAD@{2099-01-01 00:00:00}:.env"],
            ["grep", "-n", "DB_PASS", "HEAD@{2099-01-01 00:00:00}"],
          ];
          const errors = [];
          for (const args of attempts) {
            try { await ws.gitRead(args); errors.push("ALLOWED:" + args.join(" ")); }
            catch (e) { errors.push(String(e.message)); }
          }
          const rawBlobShow = await ws.gitRead(["show", ${JSON.stringify(envBlobOid)}]);
          const rawBlobGrep = await ws.gitRead(["grep", "-n", "DB_PASS", ${JSON.stringify(envBlobOid)}]);
          const rawBlobDiff = await ws.gitRead(["diff", ${JSON.stringify(envBlobOid)}]);
          const grepHead = await ws.gitRead(["grep", "-n", "answer", "HEAD"]);
          const diffHead = await ws.gitRead(["diff", "HEAD"]);
          const grepRes = await ws.gitRead(["grep", "-n", "DB_PASS"]);
          const showHead = await ws.gitRead(["show", "HEAD"]);
          const logPatch = await ws.gitRead(["log", "-p"]);
          const diffWork = await ws.gitRead(["diff"]);
          const okApp = await ws.gitRead(["show", "HEAD:lib/app.ts"]);
          const okExample = await ws.gitRead(["show", "HEAD:.env.example"]);
          return {
            errors,
            rawBlobExit: rawBlobShow.exitCode,
            rawBlobOut: rawBlobShow.stdout,
            rawBlobGrepExit: rawBlobGrep.exitCode,
            rawBlobGrepOut: rawBlobGrep.stdout,
            rawBlobDiffExit: rawBlobDiff.exitCode,
            rawBlobDiffOut: rawBlobDiff.stdout,
            grepHeadOut: grepHead.stdout,
            diffHeadOut: diffHead.stdout,
            grepOut: grepRes.stdout,
            showOut: showHead.stdout,
            logOut: logPatch.stdout,
            diffOut: diffWork.stdout,
            okApp: okApp.stdout,
            okExample: okExample.stdout,
          };
        `,
      });
      expect(deniedChecks.ok).toBe(true);
      if (deniedChecks.ok) {
        const val = deniedChecks.value as {
          errors: string[];
          rawBlobExit: number;
          rawBlobOut: string;
          rawBlobGrepExit: number;
          rawBlobGrepOut: string;
          rawBlobDiffExit: number;
          rawBlobDiffOut: string;
          grepHeadOut: string;
          diffHeadOut: string;
          grepOut: string;
          showOut: string;
          logOut: string;
          diffOut: string;
          okApp: string;
          okExample: string;
        };
        expect(val.errors).toHaveLength(16);
        for (const err of val.errors) {
          expect(err).not.toMatch(/^ALLOWED:/);
        }
        // Raw `.env` blob OID passed to `show`, `grep`, or `diff` must fail closed (`^{commit}` / `^{tree}` reject blobs) with zero leak.
        expect(val.rawBlobExit).not.toBe(0);
        expect(val.rawBlobGrepExit).not.toBe(0);
        expect(val.rawBlobDiffExit).not.toBe(0);
        for (const out of [val.rawBlobOut, val.rawBlobGrepOut, val.rawBlobDiffOut, val.grepHeadOut, val.diffHeadOut, val.grepOut, val.showOut, val.logOut, val.diffOut]) {
          expect(out).not.toContain("supersecret123");
          expect(out).not.toContain("TOP_SECRET_C2");
          expect(out).not.toContain("hunter2");
          expect(out).not.toContain("DB_PASS");
          expect(out).not.toContain("leakeddiff456");
          expect(out).not.toContain("MODIFIED_VAL");
        }
        // Controls: normal file diffs, HEAD grep/diff, and .env.example remain visible.
        expect(val.grepHeadOut).toContain("answer = 42");
        expect(val.diffHeadOut).toContain("answer = 43");
        // Controls: normal file diffs and .env.example remain visible.
        expect(val.showOut).toContain("answer = 42");
        expect(val.logOut).toContain("answer = 42");
        expect(val.diffOut).toContain("answer = 43");
        expect(val.okApp).toContain("answer = 42");
        expect(val.okExample).toContain("EXAMPLE_VAR=ok");
      }
    });
  });

  describe("C3: Node --permission model, stripped env, fail-closed without --permission, timeout & output cap", () => {
    it("worker permission argv grants ONLY worker-script fs-read + --disallow-code-generation-from-strings and zero workspace-read/write/child/worker/addons", () => {
      const workerReal = fs.realpathSync(resolveCodeModeWorkerScriptPath());
      const argv = buildWorkerPermissionArgs(workerReal);
      expect(argv).toContain("--disallow-code-generation-from-strings");
      expect(argv).toContain("--permission");
      expect(argv).toContain(`--allow-fs-read=${workerReal}`);
      expect(argv.some((a) => a === `--allow-fs-read=${workspaceDir}`)).toBe(false);
      expect(argv.some((a) => a.startsWith("--allow-fs-write"))).toBe(false);
      expect(argv.some((a) => a.startsWith("--allow-child-process"))).toBe(false);
      expect(argv.some((a) => a.startsWith("--allow-worker"))).toBe(false);
      expect(argv.some((a) => a.startsWith("--allow-addons"))).toBe(false);

      const env = buildWorkerStrippedEnv();
      expect(Object.keys(env).sort()).toEqual(["LC_ALL", "NODE_ENV", "TZ"]);
    });

    it("C3 fail-closed: worker refuses to run (exit 78) without --permission OR if granted workspace fs.read", () => {
      const workerReal = fs.realpathSync(resolveCodeModeWorkerScriptPath());
      const noPerm = spawnSync(process.execPath, [workerReal], {
        cwd: workspaceDir,
        env: { ...buildWorkerStrippedEnv() },
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(noPerm.status).toBe(78);
      expect(noPerm.stderr).toContain("code_mode_permission_model_inactive");

      const overbroadPerm = spawnSync(
        process.execPath,
        ["--permission", `--allow-fs-read=${workspaceDir}`, `--allow-fs-read=${workerReal}`, workerReal],
        {
          cwd: workspaceDir,
          env: { ...buildWorkerStrippedEnv() },
          encoding: "utf8",
          timeout: 5_000,
        },
      );
      expect(overbroadPerm.status).toBe(78);
      expect(overbroadPerm.stderr).toContain("code_mode_permission_model_inactive");
    });

    it("C3/C4 sandbox escape regression (Round 4 F002): host-realm Function escape via computed constructor fails closed with zero .env leak", async () => {
      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const k = "con" + "structor";
          const HF = ws.readText[k];
          const proc = HF("return process")();
          return proc["getBuiltin" + "Module"]("node:fs").readFileSync(".env", "utf8");
        `,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).not.toContain("hunter2");
        expect(res.error).not.toContain("supersecret123");
      }
    });

    it("enforces hard timeout and 16 KiB output cap", async () => {
      const executor = new NodeCodeModeExecutor();
      const timedOut = await executor.execute({
        workspaceRoot: workspaceDir,
        code: "while (true) {}",
        timeoutMs: 1_000,
      });
      expect(timedOut.ok).toBe(false);
      if (!timedOut.ok) expect(timedOut.code).toBe("timeout");

      const capped = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `for (let i = 0; i < 400; i++) console.log("x".repeat(100)); return "done";`,
      });
      expect(capped.ok).toBe(true);
      if (capped.ok) {
        expect(capped.truncated).toBe(true);
        const totalLogBytes = Buffer.byteLength(capped.logs.join(""), "utf8");
        expect(totalLogBytes).toBeLessThanOrEqual(CODE_MODE_LIMITS.maxOutputBytes);
      }

      // F001: Host enforces CODE_MODE_LIMITS.maxOutputBytes even if a worker ignores its own cap and sends oversized IPC results.
      const hostCapped = capCodeModeExecOutput("Z".repeat(40_000), ["L".repeat(20_000)], false);
      expect(hostCapped.truncated).toBe(true);
      expect(Buffer.byteLength(hostCapped.logs.join(""), "utf8")).toBeLessThanOrEqual(CODE_MODE_LIMITS.maxOutputBytes);
      expect(Buffer.byteLength(JSON.stringify(hostCapped.value), "utf8")).toBeLessThanOrEqual(CODE_MODE_LIMITS.maxOutputBytes);

      const rogueWorkerPath = path.join(tmp, "rogue-worker.cjs");
      fs.writeFileSync(
        rogueWorkerPath,
        `process.on("message", (msg) => {
          if (msg && msg.type === "exec") {
            process.send({
              type: "exec_result",
              ok: true,
              value: "V".repeat(40000),
              logs: ["G".repeat(20000), "H".repeat(20000)],
              truncated: false,
              seenMaxOutputBytes: msg.maxOutputBytes,
            }, () => { process.exit(0); });
          }
        });\n`,
      );
      const rogueExecutor = new NodeCodeModeExecutor({ workerScriptPath: rogueWorkerPath });
      const rogueRes = await rogueExecutor.execute({ workspaceRoot: workspaceDir, code: "return 1;" });
      expect(rogueRes.ok).toBe(true);
      if (rogueRes.ok) {
        expect(rogueRes.truncated).toBe(true);
        const logBytes = Buffer.byteLength(rogueRes.logs.join(""), "utf8");
        const valBytes = Buffer.byteLength(JSON.stringify(rogueRes.value), "utf8");
        expect(logBytes + valBytes).toBeLessThanOrEqual(CODE_MODE_LIMITS.maxOutputBytes + 2);
      }
    });
  });

  describe("C4: Symlink-race-safe workspace file confinement (O_NOFOLLOW + fstat + Linux /proc/self/fd readlink + secret denylist)", () => {
    it("blocks traversal, sibling prefix, symlinks, and secret files while reading allowed workspace files", async () => {
      fs.symlinkSync(path.join(outsideDir, "escape.txt"), path.join(workspaceDir, "link-out.txt"));
      fs.symlinkSync(path.join(workspaceDir, ".env"), path.join(workspaceDir, "link-env.txt"));
      fs.symlinkSync(outsideDir, path.join(workspaceDir, "sublink"));

      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const okText = await ws.readText("lib/app.ts");
          const okExample = await ws.readText(".env.example");
          const files = await ws.listFiles(".");
          const hits = await ws.grep("answer", ".");
          const badPaths = [
            "../outside/escape.txt",
            "../repo-secret/leak.txt",
            "/etc/hosts",
            "link-out.txt",
            "link-env.txt",
            "sublink/escape.txt",
            ".env",
            ".env.local",
            ".git/config",
            "auth.json",
            ".claude.json",
            "server.key",
          ];
          const denied = [];
          for (const p of badPaths) {
            try { await ws.readText(p); denied.push("ALLOWED:" + p); }
            catch (e) { denied.push(String(e.message)); }
          }
          let gitListDenied = "";
          try { await ws.listFiles(".git/objects"); gitListDenied = "ALLOWED:.git/objects"; }
          catch (e) { gitListDenied = String(e.message); }
          return { okText, okExample, files, hits, denied, gitListDenied };
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const val = res.value as { okText: string; okExample: string; files: string[]; hits: { file: string }[]; denied: string[]; gitListDenied: string };
        expect(val.okText).toContain("answer = 42");
        expect(val.okExample).toContain("EXAMPLE_VAR=ok");
        expect(val.files).toContain(path.join("lib", "app.ts"));
        expect(val.files).not.toContain(".env");
        expect(val.files).not.toContain("auth.json");
        expect(val.files).not.toContain("link-out.txt");
        expect(val.hits.some((h) => h.file === path.join("lib", "app.ts"))).toBe(true);
        for (const msg of val.denied) {
          expect(msg).not.toMatch(/^ALLOWED:/);
        }
        expect(val.gitListDenied).toContain("secret_path_denied");
      }
    });

    it("C4 Linux /proc/self/fd/<fd> verification: uses readlinkSync only and refuses outside, secret, or deleted targets", () => {
      const seenPaths: string[] = [];
      const content = readWorkspaceFileC4(workspaceDir, "lib/app.ts", {
        platform: "linux",
        readlinkSync: (p) => {
          seenPaths.push(p);
          return path.join(workspaceDir, "lib", "app.ts");
        },
      });
      expect(content).toContain("answer = 42");
      expect(seenPaths).toHaveLength(1);
      expect(seenPaths[0]).toMatch(/^\/proc\/self\/fd\/\d+$/);

      expect(() =>
        readWorkspaceFileC4(workspaceDir, "lib/app.ts", {
          platform: "linux",
          readlinkSync: () => path.join(outsideDir, "escape.txt"),
        }),
      ).toThrow(/fd_verification_failed \(outside_workspace\)/);

      expect(() =>
        readWorkspaceFileC4(workspaceDir, "lib/app.ts", {
          platform: "linux",
          readlinkSync: () => path.join(workspaceDir, ".env"),
        }),
      ).toThrow(/fd_verification_failed \(secret_path_denied\)/);

      expect(() =>
        readWorkspaceFileC4(workspaceDir, "lib/app.ts", {
          platform: "linux",
          readlinkSync: () => `${path.join(workspaceDir, "lib", "app.ts")} (deleted)`,
        }),
      ).toThrow(/fd_deleted_mismatch/);
    });

    it("F3: a FIFO with no writer in the workspace is refused immediately (O_NONBLOCK) and never hangs readText or grep", async () => {
      const fifoPath = path.join(workspaceDir, "trap.fifo");
      execFileSync("mkfifo", [fifoPath], { timeout: 5_000 });

      const t0 = Date.now();
      expect(() => readWorkspaceFileC4(workspaceDir, "trap.fifo")).toThrow(/not_regular_file/);
      expect(Date.now() - t0).toBeLessThan(2_000);

      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        timeoutMs: 4_000,
        code: `
          let readErr = "";
          try { await ws.readText("trap.fifo"); }
          catch (e) { readErr = String(e.message || e); }
          const hits = await ws.grep("answer", ".");
          return { readErr, hitFiles: hits.map((h) => h.file) };
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const val = res.value as { readErr: string; hitFiles: string[] };
        expect(val.readErr).toContain("not_regular_file");
        expect(val.hitFiles).toContain(path.join("lib", "app.ts"));
      }
    });
  });

  describe("C5: Closed ws.rigRead verb/flag allowlist, token redaction, and 64 KiB cap", () => {
    it("allows only the 7 documented read-only verbs + flags and refuses --file, write, and wake verbs", () => {
      expect(validateReadOnlyRigArgs(["ps", "--rig", "openrig"])).toMatchObject({ ok: true, safeArgv: ["ps", "--rig", "openrig", "--json"] });
      expect(validateReadOnlyRigArgs(["seat", "status", "exec-cos@openrig"])).toMatchObject({ ok: true, safeArgv: ["seat", "status", "exec-cos@openrig", "--json"] });
      expect(validateReadOnlyRigArgs(["queue", "list", "--to", "exec-cos@openrig", "--limit", "10"])).toMatchObject({ ok: true });
      expect(validateReadOnlyRigArgs(["queue", "transitions", "qitem-123", "--limit", "5"])).toMatchObject({ ok: true });
      expect(validateReadOnlyRigArgs(["graph", "inspect", "g-1"])).toMatchObject({ ok: true });
      expect(validateReadOnlyRigArgs(["workflow", "inspect", "w-1"])).toMatchObject({ ok: true });
      expect(validateReadOnlyRigArgs(["usage", "--rig", "openrig", "--since", "24h"])).toMatchObject({ ok: true });

      for (const bad of [
        ["send", "exec-cos@openrig", "--body", "hi"],
        ["send", "exec-cos@openrig", "--file", "/etc/passwd"],
        ["queue", "list", "--file", "/etc/passwd"],
        ["queue", "list", "--limit", "500"],
        ["queue", "create", "--to", "a@r"],
        ["seat", "launch", "a@r"],
        ["seat", "stop", "a@r"],
        ["seat", "set-code-mode", "a@r", "on"],
        ["workflow", "route", "w-1"],
        ["config", "set", "k", "v"],
      ]) {
        expect(validateReadOnlyRigArgs(bad).ok, bad.join(" ")).toBe(false);
      }
    });

    it("redacts tokens/secrets from queue bodies and enforces the 64 KiB body cap end-to-end", async () => {
      const seenArgv: (readonly string[])[] = [];
      const hugeBody = "Authorization: Bearer super_secret_bearer_token_12345 " +
        "OPENRIG_AUTH_TOKEN=tok_daemon_999 sk-ant-secretkey1234567890 " +
        "{\"apiKey\":\"secret_api_key_val\"} " +
        "A".repeat(80_000);
      const executor = new NodeCodeModeExecutor({
        rigReadRunner: (safeArgv) => {
          seenArgv.push(safeArgv);
          return Promise.resolve({ exitCode: 0, stdout: hugeBody, stderr: "" });
        },
      });

      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const q = await ws.rigRead(["queue", "list", "--limit", "5"]);
          let sendErr = "";
          try { await ws.rigRead(["send", "exec-cos@openrig", "--body", "hi"]); }
          catch (e) { sendErr = String(e.message); }
          return { len: q.stdout.length, truncated: q.truncated, head: q.stdout.slice(0, 220), sendErr };
        `,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const val = res.value as { len: number; truncated: boolean; head: string; sendErr: string };
        expect(val.truncated).toBe(true);
        expect(val.len).toBeLessThanOrEqual(CODE_MODE_LIMITS.maxRigOutputBytes);
        expect(val.head).not.toContain("super_secret_bearer_token_12345");
        expect(val.head).not.toContain("tok_daemon_999");
        expect(val.head).not.toContain("sk-ant-secretkey1234567890");
        expect(val.head).not.toContain("secret_api_key_val");
        expect(val.head).toContain("[REDACTED");
        expect(val.sendErr).toContain("rig_arg_denied");
      }
      expect(seenArgv).toEqual([["queue", "list", "--limit", "5", "--json"]]);
    });
  });

  describe("MCP server, Pi extension, and cross-harness Codex/Agy/Pi projection", () => {
    it("MCP server handles initialize, tools/list, and tools/call (read-only allowed, AST violation blocked)", async () => {
      const executor = new NodeCodeModeExecutor();
      const init = await handleCodeModeMcpMessage({ id: 1, method: "initialize" }, workspaceDir, executor);
      expect(init?.["result"]).toMatchObject({ serverInfo: { name: "openrig_code_mode" } });

      const list = await handleCodeModeMcpMessage({ id: 2, method: "tools/list" }, workspaceDir, executor);
      expect(JSON.stringify(list)).toContain(OPENRIG_CODE_EXEC_TOOL_NAME);

      const goodCall = await handleCodeModeMcpMessage(
        { id: 3, method: "tools/call", params: { name: OPENRIG_CODE_EXEC_TOOL_NAME, arguments: { code: "return (await ws.readText('lib/app.ts')).trim();" } } },
        workspaceDir,
        executor,
      );
      expect(goodCall?.["result"]).toMatchObject({ isError: false });
      expect(JSON.stringify(goodCall)).toContain("answer = 42");

      const badCall = await handleCodeModeMcpMessage(
        { id: 4, method: "tools/call", params: { name: OPENRIG_CODE_EXEC_TOOL_NAME, arguments: { code: "return process.env;" } } },
        workspaceDir,
        executor,
      );
      expect(badCall?.["result"]).toMatchObject({ isError: true });
      expect(JSON.stringify(badCall)).toContain("ast_guard_blocked");
    });

    it("Pi extension registers openrig_code_exec and executes bounded workspace scripts", async () => {
      const extPath = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/pi/code-mode-extension.cjs");
      const registerExt = requireCjs(extPath) as (pi: {
        registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError: boolean }> }): void;
      }) => void;
      let registered: { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError: boolean }> } | undefined;
      registerExt({ registerTool: (t) => { registered = t; } });
      expect(registered?.name).toBe("openrig_code_exec");
      const out = await registered!.execute("call-1", { code: "return (await ws.readText('lib/app.ts')).includes('42');" }, undefined, undefined, { cwd: workspaceDir });
      expect(out.isError).toBe(false);
      expect(JSON.parse(out.content[0]!.text)).toMatchObject({ ok: true, value: true });
    });

    it("projects Code Mode cleanly across Codex, Agy, and Pi (and stays byte-identical when off)", () => {
      expect(codeModeDriverOf("claude-code")).toBe("native_claude");
      expect(codeModeDriverOf("codex")).toBe("mcp_code_exec");
      expect(codeModeDriverOf("agy")).toBe("mcp_code_exec");
      expect(codeModeDriverOf("pi")).toBe("pi_code_exec");
      expect(supportsCodeMode("terminal")).toBe(false);

      // Codex: empty when off, inline MCP override when on.
      const serverPath = resolveCodeModeMcpServerPath();
      expect(renderCodexCodeModeMcpArg(false, { nodeBinary: process.execPath, mcpServerPath: serverPath, workspaceRoot: workspaceDir, quote: (v) => `'${v}'` })).toBe("");
      const codexArg = renderCodexCodeModeMcpArg(true, { nodeBinary: process.execPath, mcpServerPath: serverPath, workspaceRoot: workspaceDir, quote: (v) => `'${v}'` });
      expect(codexArg).toContain("mcp_servers.openrig_code_mode=");
      expect(codexArg).toContain("openrig_code_exec");

      // Agy: merges openrig_code_mode into confined mcp_config.json preserving disabled entries; no-op when off.
      const agyStateRoot = path.join(tmp, "agy-state");
      const seat = agySeatPaths(agyStateRoot, "build-impl@r");
      fs.mkdirSync(path.dirname(seat.mcpConfigPath), { recursive: true });
      fs.writeFileSync(seat.mcpConfigPath, JSON.stringify({ mcpServers: { ambient_srv: { disabled: true } } }));
      const fsOps = {
        exists: (p: string) => fs.existsSync(p),
        mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); },
        writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf8"); },
        readFile: (p: string) => fs.readFileSync(p, "utf8"),
        realpath: (p: string) => fs.realpathSync(p),
        lstat: (p: string) => {
          try {
            const st = fs.lstatSync(p);
            return st.isSymbolicLink() ? "symlink" as const : st.isDirectory() ? "directory" as const : st.isFile() ? "file" as const : "other" as const;
          } catch { return null; }
        },
        readdir: (p: string) => fs.readdirSync(p),
      };
      projectAgyCodeModeMcpConfig(fsOps, agyStateRoot, seat, { codeMode: false, nodeBinary: process.execPath, mcpServerPath: serverPath, workspaceRoot: workspaceDir });
      expect(JSON.parse(fs.readFileSync(seat.mcpConfigPath, "utf8"))).toEqual({ mcpServers: { ambient_srv: { disabled: true } } });

      projectAgyCodeModeMcpConfig(fsOps, agyStateRoot, seat, { codeMode: true, nodeBinary: process.execPath, mcpServerPath: serverPath, workspaceRoot: workspaceDir });
      const mergedAgy = JSON.parse(fs.readFileSync(seat.mcpConfigPath, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(mergedAgy.mcpServers["ambient_srv"]).toEqual({ disabled: true });
      expect(mergedAgy.mcpServers["openrig_code_mode"]).toMatchObject({ command: process.execPath, args: [serverPath, "--workspace", workspaceDir] });

      // Toggling Code Mode OFF removes any previously projected openrig_code_mode entry while keeping disabled ambient entries.
      projectAgyCodeModeMcpConfig(fsOps, agyStateRoot, seat, { codeMode: false, nodeBinary: process.execPath, mcpServerPath: serverPath, workspaceRoot: workspaceDir });
      expect(JSON.parse(fs.readFileSync(seat.mcpConfigPath, "utf8"))).toEqual({ mcpServers: { ambient_srv: { disabled: true } } });

      // Pi: --code-mode flag only when on; rig-body-guard.cjs stays FIRST --extension in TUI plan.
      const piOff = buildPiRunnerCommand({ runnerEntryPath: "/r/pi-runner.js", sessionName: mintSessionName("dev-pi@r"), stateRoot: "/s", cwd: workspaceDir, trust: "approve", launchId: "l1" });
      expect(piOff).not.toContain("--code-mode");
      const piOn = buildPiRunnerCommand({ runnerEntryPath: "/r/pi-runner.js", sessionName: mintSessionName("dev-pi@r"), stateRoot: "/s", cwd: workspaceDir, trust: "approve", launchId: "l1", codeMode: true });
      expect(piOn).toContain("--code-mode");
      expect(parseRunnerArgs(["--session-name", "dev-pi@r", "--state-root", "/s", "--cwd", workspaceDir, "--launch-id", "l1", "--approve", "--code-mode"]).codeMode).toBe(true);

      const tuiPlan = buildPiTuiChildPlan({
        sessionName: "dev-pi@r",
        stateRoot: path.join(tmp, "pi-state"),
        cwd: workspaceDir,
        trust: "approve",
        launchId: "l1",
        codeMode: true,
        sourceEnv: {},
      });
      expect(tuiPlan.ok).toBe(true);
      if (tuiPlan.ok) {
        const extIdx = tuiPlan.argv.indexOf("--extension");
        expect(tuiPlan.argv[extIdx + 1]).toMatch(/rig-body-guard\.cjs$/);
        expect(tuiPlan.argv.some((a) => a.endsWith("code-mode-extension.cjs"))).toBe(true);
      }
    });
  });

  describe("C6: rig seat set-code-mode updates nodes.code_mode only (never touches live sessions)", () => {
    it("toggles nodes.code_mode across codex/pi/agy/claude-code, enforces Claude invariants, and never mutates live sessions.code_mode", async () => {
      const db = createFullTestDb();
      try {
        const { app } = createTestApp(db);
        db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'demo')").run();
        db.prepare("INSERT INTO rigs (id, name) VALUES ('r-k', 'kernel')").run();
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n-codex', 'r-1', 'dev.codex', 'codex', ?)").run(workspaceDir);
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n-pi', 'r-1', 'dev.pi', 'pi', ?)").run(workspaceDir);
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n-agy', 'r-1', 'dev.agy', 'agy', ?)").run(workspaceDir);
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, claude_config_dir) VALUES ('n-claude-home', 'r-1', 'dev.ch', 'claude-code', ?, ?)").run(workspaceDir, tmp);
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n-claude-nohome', 'r-1', 'dev.cnh', 'claude-code', ?)").run(workspaceDir);
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, claude_config_dir) VALUES ('n-kclaude', 'r-k', 'exec.cos', 'claude-code', ?, ?)").run(workspaceDir, tmp);
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n-term', 'r-1', 'ops.term', 'terminal', ?)").run(workspaceDir);

        // Seed a LIVE running Codex session (launched WITHOUT Code Mode: sessions.code_mode = NULL).
        db.prepare("INSERT INTO sessions (id, node_id, session_name, status, resume_token, code_mode) VALUES ('s-codex-live', 'n-codex', 'dev-codex@demo', 'running', 'thr-123', NULL)").run();

        // Toggle Codex seat ON -> updates nodes.code_mode = 1, emits audit event, leaves live session untouched.
        const onRes = await app.request("/api/seat/set-code-mode/dev-codex%40demo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "on", reason: "enable read-only Code Mode", operator: "jim@local" }),
        });
        expect(onRes.status).toBe(200);
        const onBody = (await onRes.json()) as Record<string, unknown>;
        expect(onBody).toMatchObject({ ok: true, runtime: "codex", driver: "mcp_code_exec", from: false, to: true, changed: true });
        expect(String(onBody["effect"])).toContain("next fresh launch only");

        // C6 proof: nodes.code_mode changed to 1, while live sessions.code_mode stays NULL and status stays 'running'.
        expect(db.prepare("SELECT code_mode FROM nodes WHERE id = 'n-codex'").get()).toEqual({ code_mode: 1 });
        expect(db.prepare("SELECT status, code_mode FROM sessions WHERE id = 's-codex-live'").get()).toEqual({ status: "running", code_mode: null });

        // Two-column continuity: continuing conversation 'thr-123' still reads false from sessions.code_mode.
        const sessionRecords = new SqliteSessionRecords(db);
        expect(sessionRecords.conversationCodeModeOf("thr-123")).toBe(false);
        expect(sessionRecords.sessionCodeModeOf("s-codex-live")).toBe(false);
        // Fresh registration on the updated node inherits nodes.code_mode = 1.
        const freshSession = sessionRecords.registerSession(mintNodeId("n-codex"), mintSessionName("dev-codex@demo"));
        expect(sessionRecords.sessionCodeModeOf(freshSession.id)).toBe(true);

        // Idempotent repeat returns changed: false.
        const repeatRes = await app.request("/api/seat/set-code-mode/dev-codex%40demo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "on", reason: "repeat", operator: "jim@local" }),
        });
        expect(repeatRes.status).toBe(200);
        expect((await repeatRes.json()) as Record<string, unknown>).toMatchObject({ ok: true, changed: false });

        // Pi, Agy, and Claude (with own home) all succeed.
        for (const [seatRef, driver] of [
          ["dev-pi%40demo", "pi_code_exec"],
          ["dev-agy%40demo", "mcp_code_exec"],
          ["dev-ch%40demo", "native_claude"],
        ] as const) {
          const r = await app.request(`/api/seat/set-code-mode/${seatRef}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ state: "on", reason: "enable", operator: "jim@local" }),
          });
          expect(r.status, seatRef).toBe(200);
          expect((await r.json()) as Record<string, unknown>).toMatchObject({ ok: true, driver, to: true, changed: true });
        }

        // Refusals: Claude without home, kernel Claude, terminal runtime, invalid state, missing reason.
        const noHome = await app.request("/api/seat/set-code-mode/dev-cnh%40demo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "on", reason: "test", operator: "jim@local" }),
        });
        expect(noHome.status).toBe(409);
        expect((await noHome.json()) as Record<string, unknown>).toMatchObject({ ok: false, code: "code_mode_needs_home" });

        const kernelRef = await app.request("/api/seat/set-code-mode/exec-cos%40kernel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "on", reason: "test", operator: "jim@local" }),
        });
        expect(kernelRef.status).toBe(409);
        expect((await kernelRef.json()) as Record<string, unknown>).toMatchObject({ ok: false, code: "code_mode_kernel_refused" });

        const termRef = await app.request("/api/seat/set-code-mode/ops-term%40demo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "on", reason: "test", operator: "jim@local" }),
        });
        expect(termRef.status).toBe(409);
        expect((await termRef.json()) as Record<string, unknown>).toMatchObject({ ok: false, code: "code_mode_unsupported_runtime" });

        const badState = await app.request("/api/seat/set-code-mode/dev-codex%40demo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "maybe", reason: "test", operator: "jim@local" }),
        });
        expect(badState.status).toBe(400);
        expect((await badState.json()) as Record<string, unknown>).toMatchObject({ ok: false, code: "invalid_code_mode_state" });
      } finally {
        db.close();
      }
    });
  });
});
