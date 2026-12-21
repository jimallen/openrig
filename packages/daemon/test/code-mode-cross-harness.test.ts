// workspaces-q0ygw.5: Adversarial security & cross-harness functional tests for read-only V1 Code Mode.
// Pins CoS ruling conditions C1-C6, all 4 trust-boundary layers, shared Acorn 8.19.0 AST guard + Pi hook parity,
// Codex/Agy MCP server + Pi extension projection, and `rig seat set-code-mode` (two-column continuity, no live mutation).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import {
  CODE_MODE_LIMITS,
  buildWorkerEnvironmentGrant,
  buildWorkerSandboxGrant,
  capCodeModeExecOutput,
  validateReadOnlyRigArgs,
} from "../src/domain/code-mode-exec/ports.js";
import {
  NodeCodeModeExecutor,
  buildWorkerPermissionArgs,
  buildWorkerStrippedEnv,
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
  renderCodexNativeCodeModeArg,
  supportsCodeMode,
} from "../src/domain/provider/ports.js";
import { agySeatPaths, projectAgyCodeModeMcpConfig } from "../src/adapters/agy-protocol.js";
import { buildPiRunnerCommand } from "../src/adapters/pi-runner-protocol.js";
import { parseRunnerArgs } from "../src/adapters/pi-runner.js";
import { buildPiTuiChildPlan } from "../src/adapters/pi-tui-launch.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

// ws.gitRead runs on Linux (/proc/self/fd) and macOS (SHA-256-verified darwin held-directory native module, workspaces-xhgb1),
// and refuses everywhere else (or on darwin when the verified module is unavailable).
const CAN_READ_GIT = process.platform === "linux" || process.platform === "darwin";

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
    const fakeAuthToken = ["sk", "ant", "1234567890abcdef"].join("-");
    const fakePemKey = ["-----BEGIN", "PRIVATE KEY-----\nabc\n-----END", "PRIVATE KEY-----\n"].join(" ");
    fs.writeFileSync(path.join(workspaceDir, "auth.json"), `${JSON.stringify({ token: fakeAuthToken })}\n`);
    fs.writeFileSync(path.join(workspaceDir, ".claude.json"), "{\"oauth\":\"secret\"}\n");
    fs.writeFileSync(path.join(workspaceDir, "server.key"), fakePemKey);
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

      const blocked = await must(handlers["tool_call"])({
        toolName: "openrig_code_exec",
        input: { code: "return process.env;" },
      });
      expect(blocked?.block).toBe(true);

      const allowed = await must(handlers["tool_call"])({
        toolName: "openrig_code_exec",
        input: { code: "const files = await ws.listFiles('.'); return files.length;" },
      });
      expect(allowed).toBeUndefined();
    });
  });

  describe.runIf(CAN_READ_GIT)("q0ygw.9b: ws.gitRead is the in-process confined reader and never runs a git process", () => {
    function gitFixture(args: readonly string[]): void {
      const home = path.join(tmp, "git-home");
      fs.mkdirSync(home, { recursive: true });
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: workspaceDir,
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_DATE: "1700000000 +0000",
          GIT_COMMITTER_DATE: "1700000000 +0000",
          LC_ALL: "C",
        },
      });
    }

    function initWorkspaceRepo(): void {
      gitFixture(["init", "-q", "-b", "main"]);
      gitFixture(["config", "user.name", "Fixture"]);
      gitFixture(["config", "user.email", "fixture@example.test"]);
      gitFixture(["add", "-A"]);
      gitFixture(["commit", "-q", "-m", "first"]);
    }

    it("ws.gitRead is a member of ws; with a fake git first on PATH it answers status, diff and log without running it", async () => {
      initWorkspaceRepo();
      fs.writeFileSync(path.join(workspaceDir, "lib", "app.ts"), "export const answer = 43;\nexport const greeting = 'hello';\n");
      fs.writeFileSync(path.join(workspaceDir, ".env"), "TOP_SECRET_C2=changed-in-work-tree\n");
      fs.writeFileSync(path.join(workspaceDir, "new.txt"), "untracked\n");
      fs.symlinkSync(outsideDir, path.join(workspaceDir, "outlink"));
      const fakeBin = path.join(tmp, "fake-bin");
      const marker = path.join(tmp, "git-was-run");
      fs.mkdirSync(fakeBin);
      fs.writeFileSync(path.join(fakeBin, "git"), `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
      const savedPath = process.env["PATH"];
      process.env["PATH"] = `${fakeBin}${path.delimiter}${savedPath ?? ""}`;
      try {
        const executor = new NodeCodeModeExecutor();
        const res = await executor.execute({
          workspaceRoot: workspaceDir,
          code: `
            const keys = Object.keys(ws).sort();
            const status = await ws.gitRead(["status", "--porcelain"]);
            const diff = await ws.gitRead(["diff"]);
            const log = await ws.gitRead(["log", "--oneline"]);
            const others = await ws.gitRead(["ls-files", "-o", "--exclude-standard"]);
            const headDiff = await ws.gitRead(["diff", "HEAD"]);
            let refused = "";
            try { await ws.gitRead(["status"]); } catch (e) { refused = String(e && e.message ? e.message : e); }
            let notArray = "";
            try { await ws.gitRead("status --porcelain"); } catch (e) { notArray = String(e && e.message ? e.message : e); }
            return { keys, status, diff, log, others, headDiff, refused, notArray };
          `,
        });
        expect(res.ok ? "ok" : JSON.stringify(res)).toBe("ok");
        if (res.ok) {
          const val = res.value as {
            keys: string[];
            status: { exitCode: number; stdout: string; stderr: string; truncated: boolean };
            diff: { stdout: string };
            log: { stdout: string };
            others: { stdout: string };
            headDiff: { stdout: string };
            refused: string;
            notArray: string;
          };
          expect(val.keys).toEqual(["gitRead", "grep", "listFiles", "readText", "rigRead"]);
          expect(val.status).toEqual({ exitCode: 0, stdout: " M lib/app.ts\n?? new.txt\n?? outlink\n", stderr: "", truncated: false });
          expect(val.diff.stdout).toContain("-export const answer = 42;\n+export const answer = 43;\n");
          expect(val.log.stdout).toMatch(/^[0-9a-f]{7} first\n$/);
          expect(val.others.stdout).toBe("new.txt\noutlink\n");
          const everything = JSON.stringify(val);
          for (const secret of [".env", "TOP_SECRET_C2", "changed-in-work-tree", "auth.json", ".claude.json", "server.key", "OUTSIDE_DATA"]) {
            expect(everything, secret).not.toContain(secret);
          }
          expect(val.refused).toMatch(/^git_verb_refused: /);
          expect(val.notArray).toBe("gitRead requires an array of string arguments");
        }
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        if (savedPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = savedPath;
      }
    });

    it("ws.gitRead's stdout is capped at CODE_MODE_LIMITS.maxGitOutputBytes and says so", async () => {
      const lines: string[] = [];
      for (let i = 0; i < 8000; i++) lines.push(`line ${String(i).padStart(5, "0")} of the large tracked file`);
      const big = `${lines.join("\n")}\n`;
      expect(Buffer.byteLength(big)).toBeGreaterThan(CODE_MODE_LIMITS.maxGitOutputBytes * 2);
      fs.writeFileSync(path.join(workspaceDir, "big.txt"), big);
      initWorkspaceRepo();
      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `
          const r = await ws.gitRead(["show", "HEAD:big.txt"]);
          return { len: r.stdout.length, truncated: r.truncated, head: r.stdout.slice(0, 40), tail: r.stdout.slice(-40) };
        `,
      });
      expect(res.ok ? "ok" : JSON.stringify(res)).toBe("ok");
      if (res.ok) {
        const val = res.value as { len: number; truncated: boolean; head: string; tail: string };
        expect(val).toEqual({
          len: CODE_MODE_LIMITS.maxGitOutputBytes,
          truncated: true,
          head: big.slice(0, 40),
          tail: big.slice(CODE_MODE_LIMITS.maxGitOutputBytes - 40, CODE_MODE_LIMITS.maxGitOutputBytes),
        });
      }
    });

    it("a workspace with no .git of its own gets git_repo_denied, never a parent repository", async () => {
      const executor = new NodeCodeModeExecutor();
      const res = await executor.execute({
        workspaceRoot: workspaceDir,
        code: `try { await ws.gitRead(["status", "--porcelain"]); return "answered"; } catch (e) { return String(e && e.message ? e.message : e); }`,
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value).toMatch(/^git_repo_denied: /);
    });
    // Positional no-git & child_process source census lives in test/code-mode-no-git-census.test.ts (ar431 census set).
  });

  describe("q0ygw.9b unsupported platforms / unavailable darwin addon: ws.gitRead refuses with a clear message", () => {
    it("an unsupported platform or a darwin executor without the verified native module answers ws.gitRead with git_repo_unsupported, and runs nothing", async () => {
      const winExecutor = new NodeCodeModeExecutor({ platform: "win32" });
      const winRes = await winExecutor.execute({
        workspaceRoot: workspaceDir,
        code: `try { await ws.gitRead(["status", "--porcelain"]); return "answered"; } catch (e) { return String(e && e.message ? e.message : e); }`,
      });
      expect(winRes.ok).toBe(true);
      if (winRes.ok) expect(String(winRes.value)).toContain("git_repo_unsupported:");

      const noAddonDarwin = new NodeCodeModeExecutor({ platform: "darwin", darwinAddon: null });
      const macRes = await noAddonDarwin.execute({
        workspaceRoot: workspaceDir,
        code: `try { await ws.gitRead(["status", "--porcelain"]); return "answered"; } catch (e) { return String(e && e.message ? e.message : e); }`,
      });
      expect(macRes.ok).toBe(true);
      if (macRes.ok) expect(String(macRes.value)).toContain("git_repo_unsupported:");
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

    it("workspaces-43k2.73 (HEX-002): domain states grant in pure domain terms and adapter produces byte-identical Node argv and env", () => {
      const workerReal = fs.realpathSync(resolveCodeModeWorkerScriptPath());

      // Domain states the grant in pure domain terms.
      expect(buildWorkerSandboxGrant(workerReal)).toEqual({
        heapLimitMb: 128,
        permissionModel: "enforced",
        codeGenerationFromStrings: "disallow",
        fsReadPaths: [workerReal],
        fsWrite: "deny",
        childProcess: "deny",
        workerThreads: "deny",
        nativeAddons: "deny",
        workerEntrypoint: workerReal,
      });
      expect(buildWorkerEnvironmentGrant()).toEqual({
        environment: "production",
        locale: "C",
        timezone: "UTC",
      });

      // Adapter produces byte-identical Node CLI argv and stripped env compared to pre-split contract.
      const expectedArgv = [
        "--max-old-space-size=128",
        "--disallow-code-generation-from-strings",
        "--permission",
        `--allow-fs-read=${workerReal}`,
        workerReal,
      ];
      const actualArgv = buildWorkerPermissionArgs(workerReal);
      expect(actualArgv).toEqual(expectedArgv);
      expect(JSON.stringify(actualArgv)).toBe(JSON.stringify(expectedArgv));

      const expectedEnv = {
        NODE_ENV: "production",
        LC_ALL: "C",
        TZ: "UTC",
      };
      const actualEnv = buildWorkerStrippedEnv();
      expect(actualEnv).toEqual(expectedEnv);
      expect(JSON.stringify(actualEnv)).toBe('{"NODE_ENV":"production","LC_ALL":"C","TZ":"UTC"}');

      // Domain files contain ZERO Node CLI flag strings or worker env var names.
      const domainDir = path.resolve(import.meta.dirname, "../src/domain/code-mode-exec");
      for (const fileName of ["policy.ts", "ports.ts"]) {
        const source = fs.readFileSync(path.join(domainDir, fileName), "utf8");
        for (const forbidden of [
          "--permission",
          "--max-old-space-size",
          "--disallow-code-generation-from-strings",
          "--allow-fs-read",
          "--allow-fs-write",
          "--allow-child-process",
          "--allow-worker",
          "--allow-addons",
          "NODE_ENV",
          "LC_ALL",
          "buildWorkerPermissionArgs",
          "buildWorkerStrippedEnv",
        ]) {
          expect(source, `${fileName} must not contain ${forbidden}`).not.toContain(forbidden);
        }
        expect(source, `${fileName} must not contain TZ env key`).not.toMatch(/\bTZ\b/);
      }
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
      const fakeSecretKey = ["sk", "ant", "secretkey1234567890"].join("-");
      const hugeBody = "Authorization: Bearer super_secret_bearer_token_12345 " +
        `OPENRIG_AUTH_TOKEN=tok_daemon_999 ${fakeSecretKey} ` +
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
        expect(val.head).not.toContain(fakeSecretKey);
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
      const out = await must(registered).execute("call-1", { code: "return (await ws.readText('lib/app.ts')).includes('42');" }, undefined, undefined, { cwd: workspaceDir });
      expect(out.isError).toBe(false);
      expect(JSON.parse(must(out.content[0]).text)).toMatchObject({ ok: true, value: true });
    });

    it("projects Code Mode cleanly across Codex, Agy, and Pi (and stays byte-identical when off)", () => {
      expect(codeModeDriverOf("claude-code")).toBe("native_claude");
      expect(codeModeDriverOf("codex")).toBe("native_codex");
      expect(codeModeDriverOf("agy")).toBe("mcp_code_exec");
      expect(codeModeDriverOf("pi")).toBe("pi_code_exec");
      expect(supportsCodeMode("terminal")).toBe(false);

      // Codex: on, the native code-mode host feature and no MCP server (workspaces-vf4pb.4); an explicit opt-out pins it off
      // (workspaces-2cmxa: Codex runs code_mode_host by default); nothing pinned stays byte-identical.
      const serverPath = resolveCodeModeMcpServerPath();
      expect(renderCodexNativeCodeModeArg(false)).toBe(" --disable code_mode_host");
      expect(renderCodexNativeCodeModeArg(undefined)).toBe("");
      expect(renderCodexNativeCodeModeArg(true)).toBe(" --enable code_mode_host");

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

        // workspaces-vf4pb.1: Codex defaults ON when undeclared; toggle OFF -> nodes.code_mode = 0, live session untouched.
        const offRes = await app.request("/api/seat/set-code-mode/dev-codex%40demo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "off", reason: "opt out temporarily", operator: "jim@local" }),
        });
        expect(offRes.status).toBe(200);
        expect(await offRes.json()).toMatchObject({ ok: true, runtime: "codex", driver: "native_codex", from: true, to: false, changed: true });
        expect(db.prepare("SELECT code_mode FROM nodes WHERE id = 'n-codex'").get()).toEqual({ code_mode: 0 });
        expect(db.prepare("SELECT status, code_mode FROM sessions WHERE id = 's-codex-live'").get()).toEqual({ status: "running", code_mode: null });

        // Toggle Codex seat back ON -> updates nodes.code_mode = 1, emits audit event, leaves live session untouched.
        const onRes = await app.request("/api/seat/set-code-mode/dev-codex%40demo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "on", reason: "enable read-only Code Mode", operator: "jim@local" }),
        });
        expect(onRes.status).toBe(200);
        const onBody = (await onRes.json()) as Record<string, unknown>;
        expect(onBody).toMatchObject({ ok: true, runtime: "codex", driver: "native_codex", from: false, to: true, changed: true });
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

        // Pi, Agy, and Claude (with own home) all default ON and toggle off -> on cleanly.
        for (const [seatRef, driver] of [
          ["dev-pi%40demo", "pi_code_exec"],
          ["dev-agy%40demo", "mcp_code_exec"],
          ["dev-ch%40demo", "native_claude"],
        ] as const) {
          const rOff = await app.request(`/api/seat/set-code-mode/${seatRef}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ state: "off", reason: "disable", operator: "jim@local" }),
          });
          expect(rOff.status, seatRef).toBe(200);
          expect(await rOff.json()).toMatchObject({ ok: true, driver, from: true, to: false, changed: true });
          const rOn = await app.request(`/api/seat/set-code-mode/${seatRef}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ state: "on", reason: "enable", operator: "jim@local" }),
          });
          expect(rOn.status, seatRef).toBe(200);
          expect(await rOn.json()).toMatchObject({ ok: true, driver, from: false, to: true, changed: true });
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

    it("R49c: capCodeModeExecOutput coerces non-string rawLogs entries across all input classes without throwing", () => {
      const rawLogs: unknown = [123, true, { x: 1 }, null, undefined, "plain.log"];
      const capped = capCodeModeExecOutput(
        { ok: true },
        rawLogs as readonly string[],
        false,
      );
      expect(capped.logs).toEqual(["123", "true", "[object Object]", "null", "undefined", "plain.log"]);
      expect(capped.truncated).toBe(false);
    });
  });
});
