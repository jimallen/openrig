import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import { fixtureOptionalText } from "./helpers/fixture-optional-text.js";
// workspaces-6a84: the macOS reader of a running Codex's cwd, Codex home and executable through sysctl KERN_PROCARGS2,
// proc_pidinfo(PROC_PIDTBSDINFO), lsof, and proc_pidpath (replacing workspaces-dsco's ps -E parse).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DARWIN_BSDINFO_BYTES,
  DARWIN_PROCARGS2_MAX_ARGC,
  DARWIN_PROCARGS2_MAX_BYTES,
  decodeDarwinOsascriptBytes,
  nodeDarwinProcessFactsIo,
  parseKernProcArgs2,
  parseProcBsdIdentity,
  readDarwinProcessFacts,
  type DarwinOsascriptRunner,
  type DarwinProcessFactsIo,
} from "../src/adapters/darwin-process-facts.js";
import { defaultInPlaceRestartIo } from "../src/adapters/node-in-place-restart-io.js";
import type { CommandRun } from "../src/adapters/darwin-lsof-cwds.js";
import { UNAVAILABLE_HOME_RESOLVER } from "../src/domain/codex-thread-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const PID = 4242;
const IDENTITY = `${String(PID)}:501:1797265180:152901`;
const ok = (stdout: string): CommandRun => ({ code: 0, stdout, stderr: "", error: null });

interface EncodedProcArgs2Options {
  argc?: number;
  execPath?: string;
  alignNuls?: number;
  argv?: readonly string[];
  env?: readonly string[];
  omitEnvTerminator?: boolean;
  apple?: readonly string[];
}

function encodeKernProcArgs2(opts: EncodedProcArgs2Options = {}): Buffer {
  const execPath = opts.execPath ?? "/opt/homebrew/bin/codex";
  const argv = opts.argv ?? [execPath, "--no-daemon", "-s", "danger-full-access"];
  const argc = opts.argc ?? argv.length;
  const alignNuls = opts.alignNuls ?? 3;
  const env = opts.env ?? [
    "TERM=xterm-256color",
    "HOME=/Users/jim",
    "CODEX_HOME=/Users/jim/.openrig/seats/impl/codex",
    "OPENAI_API_KEY=sk-x",
    "SHELL=/bin/zsh",
  ];
  const apple = opts.apple ?? ["ptr_munge=", "executable_file=0x1a01000010,0x1234", "HOME=/apple-fake"];

  const parts: Buffer[] = [];
  const header = Buffer.alloc(4);
  header.writeInt32LE(argc, 0);
  parts.push(header);
  parts.push(Buffer.from(execPath, "utf8"), Buffer.from([0]));
  if (alignNuls > 0) parts.push(Buffer.alloc(alignNuls, 0));
  for (const arg of argv) parts.push(Buffer.from(arg, "utf8"), Buffer.from([0]));
  for (const entry of env) parts.push(Buffer.from(entry, "utf8"), Buffer.from([0]));
  if (!opts.omitEnvTerminator) {
    parts.push(Buffer.from([0]));
    if (apple.length > 0) {
      parts.push(Buffer.alloc(16, 0));
      for (const item of apple) parts.push(Buffer.from(item, "utf8"), Buffer.from([0]));
    }
  }
  return Buffer.concat(parts);
}

function encodeProcBsdInfo(opts: { pid?: number; uid?: number; startSec?: bigint; startUsec?: bigint } = {}): Buffer {
  const buf = Buffer.alloc(DARWIN_BSDINFO_BYTES, 0);
  buf.writeUInt32LE(opts.pid ?? PID, 12);
  buf.writeUInt32LE(opts.uid ?? 501, 20);
  buf.writeBigUInt64LE(opts.startSec ?? 1_797_265_180n, 120);
  buf.writeBigUInt64LE(opts.startUsec ?? 152_901n, 128);
  return buf;
}

interface Fixture {
  procArgs2?: Buffer | null;
  identities?: readonly (string | null)[];
  lsof?: CommandRun;
  exe?: string | null;
}

function io(f: Fixture = {}, calls: string[] = []): DarwinProcessFactsIo {
  let identityIndex = 0;
  const identities = f.identities ?? [IDENTITY, IDENTITY];
  return {
    run: (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      return Promise.resolve(f.lsof ?? ok(`p${String(PID)}\nfcwd\nn/Users/jim/work\n`));
    },
    procArgs2: (pid) => {
      calls.push(`procArgs2 ${String(pid)}`);
      return Promise.resolve(f.procArgs2 === undefined ? encodeKernProcArgs2() : f.procArgs2);
    },
    processIdentity: (pid) => {
      calls.push(`processIdentity ${String(pid)}`);
      const next = identities[Math.min(identityIndex, identities.length - 1)] ?? null;
      identityIndex += 1;
      return Promise.resolve(next);
    },
    executablePath: (pid) => {
      calls.push(`executablePath ${String(pid)}`);
      return Promise.resolve(f.exe === undefined ? "/opt/homebrew/bin/codex" : f.exe);
    },
  };
}

describe("workspaces-6a84: parseKernProcArgs2 synthetic buffer parser", () => {
  it("reads exact NUL-separated HOME and CODEX_HOME with spaces, NAME=-shaped words, mixed-case neighbors, and unrelated embedded tokens", () => {
    const raw = encodeKernProcArgs2({
      argv: ["codex", "", "HOME=/from-argv", "CODEX_HOME=/from-argv", "OPENAI_API_KEY=from-argv", ""],
      env: [
        "OTHER=prefix CODEX_HOME=/fake HOME=/fake OPENAI_API_KEY=bad",
        "HOME=/Users/Jim Allen X=1",
        "__CFBundleIdentifier=com.apple.Terminal",
        "CODEX_HOME=/Users/jim/Seat Dir CODEX_HOME=/fake OPENAI_API_KEY=bad",
        "MULTILINE=line1\nHOME=/from-multiline",
        "OPENAI_API_KEY=sk-secret-value",
        "CODEX_API_KEY=",
      ],
      apple: ["HOME=/apple-fake", "CODEX_HOME=/apple-fake", "CODEX_API_KEY=sk-apple"],
    });
    expect(parseKernProcArgs2(raw)).toEqual({
      env: {
        HOME: "/Users/Jim Allen X=1",
        CODEX_HOME: "/Users/jim/Seat Dir CODEX_HOME=/fake OPENAI_API_KEY=bad",
      },
      apiKeyEnvNames: ["OPENAI_API_KEY"],
    });
  });

  it("handles 0..8 alignment NULs between exec_path and argv[0]", () => {
    for (const alignNuls of [0, 1, 2, 3, 4, 7, 8]) {
      const raw = encodeKernProcArgs2({
        alignNuls,
        env: ["HOME=/Users/jim", "CODEX_HOME=/Users/jim/.codex"],
      });
      expect(parseKernProcArgs2(raw), `alignNuls=${String(alignNuls)}`).toEqual({
        env: { HOME: "/Users/jim", CODEX_HOME: "/Users/jim/.codex" },
        apiKeyEnvNames: [],
      });
    }
  });

  it("handles empty envp followed by XNU apple[] strings without leaking apple[] entries into env", () => {
    const raw = encodeKernProcArgs2({
      env: [],
      apple: ["ptr_munge=", "HOME=/apple-home", "CODEX_HOME=/apple-codex", "OPENAI_API_KEY=sk-apple"],
    });
    expect(parseKernProcArgs2(raw)).toEqual({ env: {}, apiKeyEnvNames: [] });
  });

  it("names non-empty API-key variables sorted, omits empty API-key variables, and never returns values", () => {
    const both = encodeKernProcArgs2({ env: ["OPENAI_API_KEY=a", "CODEX_API_KEY=b"] });
    const parsed = parseKernProcArgs2(both);
    expect(parsed).toEqual({ env: {}, apiKeyEnvNames: ["CODEX_API_KEY", "OPENAI_API_KEY"] });
    expect(JSON.stringify(parsed)).not.toContain('"a"');
    expect(JSON.stringify(parsed)).not.toContain('"b"');

    const empty = encodeKernProcArgs2({ env: ["OPENAI_API_KEY=", "CODEX_API_KEY=", "HOME=/Users/jim"] });
    expect(parseKernProcArgs2(empty)).toEqual({ env: { HOME: "/Users/jim" }, apiKeyEnvNames: [] });
  });

  it("fails closed (null) on truncation at EVERY single byte boundary through the envp NUL terminator", () => {
    const base = encodeKernProcArgs2({
      execPath: "/usr/bin/codex",
      alignNuls: 3,
      argv: ["codex", "", "resume"],
      env: ["HOME=/Users/jim", "CODEX_HOME=/Users/jim/.codex"],
      omitEnvTerminator: true,
    });
    // Every prefix up to and including `base` lacks the terminating NUL of envp[].
    for (let cut = 0; cut <= base.length; cut += 1) {
      expect(parseKernProcArgs2(base.subarray(0, cut)), `truncated at byte ${String(cut)}/${String(base.length)}`).toBeNull();
    }
    // Adding the single envp-list NUL terminator makes it valid.
    const valid = Buffer.concat([base, Buffer.from([0])]);
    expect(parseKernProcArgs2(valid)).toEqual({
      env: { HOME: "/Users/jim", CODEX_HOME: "/Users/jim/.codex" },
      apiKeyEnvNames: [],
    });
  });

  it.each<[string, Buffer]>([
    ["buffer shorter than 4 bytes", Buffer.from([1, 0, 0])],
    ["buffer exceeds DARWIN_PROCARGS2_MAX_BYTES", Buffer.alloc(DARWIN_PROCARGS2_MAX_BYTES + 1, 0)],
    ["argc is 0", encodeKernProcArgs2({ argc: 0 })],
    ["argc is negative", encodeKernProcArgs2({ argc: -1 })],
    ["argc exceeds DARWIN_PROCARGS2_MAX_ARGC (even with enough NUL-terminated argv strings)", (() => {
      const count = DARWIN_PROCARGS2_MAX_ARGC + 1;
      const header = Buffer.alloc(4);
      header.writeInt32LE(count, 0);
      return Buffer.concat([
        header,
        Buffer.from("/usr/bin/codex\0\0\0", "utf8"),
        Buffer.from("codex\0", "utf8"),
        Buffer.alloc(count - 1, 0),
        Buffer.from("HOME=/Users/jim\0\0", "utf8"),
      ]);
    })()],
    ["argc exceeds available NUL strings", encodeKernProcArgs2({ argc: 50, argv: ["codex"], env: [], apple: [] })],
    ["exec_path is empty", encodeKernProcArgs2({ execPath: "" })],
    ["no NUL after exec_path", Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.from("/usr/bin/codex", "utf8")])],
    ["only alignment NULs after exec_path (missing argv)", Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.from("/usr/bin/codex\0\0\0\0", "utf8")])],
    ["envp entry missing '='", encodeKernProcArgs2({ env: ["HOME=/Users/jim", "MALFORMED_ENTRY"] })],
    ["envp entry has empty key '=value'", encodeKernProcArgs2({ env: ["=value", "HOME=/Users/jim"] })],
    ["duplicate HOME key", encodeKernProcArgs2({ env: ["HOME=/Users/a", "HOME=/Users/b"] })],
    ["duplicate unrelated key", encodeKernProcArgs2({ env: ["HOME=/Users/a", "FOO=1", "FOO=2"] })],
  ])("refuses (null) when %s", (_what, buf) => {
    expect(parseKernProcArgs2(buf)).toBeNull();
  });
});

describe("workspaces-6a84: decodeDarwinOsascriptBytes and parseProcBsdIdentity", () => {
  it("parses a valid proc_bsdinfo buffer into pid:uid:startSec:startUsec", () => {
    expect(parseProcBsdIdentity(encodeProcBsdInfo(), PID)).toBe(IDENTITY);
  });

  it.each<[string, Buffer]>([
    ["buffer length != 136", Buffer.alloc(135, 0)],
    ["pbi_pid does not match expectedPid", encodeProcBsdInfo({ pid: PID + 1 })],
    ["startSec is 0", encodeProcBsdInfo({ startSec: 0n })],
    ["startUsec >= 1_000_000", encodeProcBsdInfo({ startUsec: 1_000_000n })],
  ])("parseProcBsdIdentity refuses (null) when %s", (_what, buf) => {
    expect(parseProcBsdIdentity(buf, PID)).toBeNull();
  });

  it("decodeDarwinOsascriptBytes validates JSON shape, pid, strict base64, and maxBytes", () => {
    const raw = Buffer.from("hello-kernel", "utf8");
    const valid = JSON.stringify({ ok: true, pid: PID, bytes: raw.toString("base64") });
    expect(decodeDarwinOsascriptBytes(valid, PID)).toEqual(raw);

    expect(decodeDarwinOsascriptBytes("not-json", PID)).toBeNull();
    expect(decodeDarwinOsascriptBytes("[]", PID)).toBeNull();
    expect(decodeDarwinOsascriptBytes(JSON.stringify({ ok: false, pid: PID, bytes: raw.toString("base64") }), PID)).toBeNull();
    expect(decodeDarwinOsascriptBytes(JSON.stringify({ ok: true, pid: PID + 1, bytes: raw.toString("base64") }), PID)).toBeNull();
    expect(decodeDarwinOsascriptBytes(JSON.stringify({ ok: true, pid: PID, bytes: "" }), PID)).toBeNull();
    expect(decodeDarwinOsascriptBytes(JSON.stringify({ ok: true, pid: PID, bytes: "abc" }), PID)).toBeNull();
    expect(decodeDarwinOsascriptBytes(JSON.stringify({ ok: true, pid: PID, bytes: "!!!!" }), PID)).toBeNull();
    expect(decodeDarwinOsascriptBytes(valid, PID, raw.length - 1)).toBeNull();
  });
});

describe("workspaces-6a84: readDarwinProcessFacts orchestration and PID-reuse protection", () => {
  it("brackets KERN_PROCARGS2, lsof, and executablePath with processIdentity before and after", async () => {
    const calls: string[] = [];
    expect(await readDarwinProcessFacts(PID, io({}, calls))).toEqual({
      cwd: "/Users/jim/work",
      exe: "/opt/homebrew/bin/codex",
      env: { HOME: "/Users/jim", CODEX_HOME: "/Users/jim/.openrig/seats/impl/codex" },
      apiKeyEnvNames: ["OPENAI_API_KEY"],
    });
    expect(calls).toEqual([
      `processIdentity ${String(PID)}`,
      `procArgs2 ${String(PID)}`,
      `lsof -a -p ${String(PID)} -d cwd -Fpn`,
      `executablePath ${String(PID)}`,
      `processIdentity ${String(PID)}`,
    ]);
  });

  it("keeps facts when only the executable is unread (it feeds the nullable sameExecutable) while still verifying after-identity", async () => {
    expect(await readDarwinProcessFacts(PID, io({ exe: null }))).toMatchObject({ cwd: "/Users/jim/work", exe: null });
  });

  it.each<[string, Fixture]>([
    ["processIdentity before is unreadable (dead or different uid)", { identities: [null, IDENTITY] }],
    ["processIdentity after is unreadable (process exited mid-read)", { identities: [IDENTITY, null] }],
    ["processIdentity changes between before and after (PID reused!)", { identities: [IDENTITY, `${String(PID)}:501:1797265181:000001`] }],
    ["processIdentity changes uid between before and after", { identities: [IDENTITY, `${String(PID)}:502:1797265180:152901`] }],
    ["procArgs2 returns null (another uid's process or sysctl failure)", { procArgs2: null }],
    ["procArgs2 buffer is truncated", { procArgs2: encodeKernProcArgs2({ omitEnvTerminator: true }) }],
    ["lsof fails", { lsof: { code: 1, stdout: "", stderr: "", error: null } }],
    ["lsof times out", { lsof: { code: null, stdout: "", stderr: "", error: "inspection-timeout" } }],
    ["lsof names no cwd", { lsof: ok(`p${String(PID)}\nfcwd\n`) }],
    ["lsof names a relative cwd", { lsof: ok(`p${String(PID)}\nfcwd\nnwork\n`) }],
    ["lsof answers for another pid", { lsof: ok(`p1\nfcwd\nn/Users/jim/work\n`) }],
    ["lsof answers for two pids", { lsof: ok(`p${String(PID)}\nfcwd\nn/Users/jim/work\np1\nfcwd\nn/\n`) }],
    ["lsof prints a line that is not a field", { lsof: ok(`p${String(PID)}\n\nn/Users/jim/work\n`) }],
    ["lsof exits non-zero though it printed a cwd", { lsof: { code: 1, stdout: `p${String(PID)}\nfcwd\nn/Users/jim/work\n`, stderr: "", error: null } }],
  ])("refuses (null) when %s", async (_what, fixture) => {
    expect(await readDarwinProcessFacts(PID, io(fixture))).toBeNull();
  });

  it("fails fast without reading KERN_PROCARGS2 or lsof when processIdentity before is null", async () => {
    const calls: string[] = [];
    expect(await readDarwinProcessFacts(PID, io({ identities: [null, null] }, calls))).toBeNull();
    expect(calls).toEqual([`processIdentity ${String(PID)}`]);
  });

  it("refuses a pid outside [1, 2147483647] or non-integer without running anything", async () => {
    const calls: string[] = [];
    for (const pid of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
      expect(await readDarwinProcessFacts(pid, io({}, calls))).toBeNull();
    }
    expect(calls).toEqual([]);
  });
});

describe("workspaces-6a84: never logs stdout or env bytes (secret hygiene)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never logs raw stdout, env bytes, or API-key canary secrets across success and all failure paths", async () => {
    const CANARY_KEY = "sk-canary-never-log-9f8e7d6c5b4a";
    const CANARY_HOME = "/Users/canary-secret-home-7711";
    const CANARY_CODEX = "/Users/canary-secret-codex-8822";
    const validRaw = encodeKernProcArgs2({
      env: [`HOME=${CANARY_HOME}`, `CODEX_HOME=${CANARY_CODEX}`, `OPENAI_API_KEY=${CANARY_KEY}`],
    });
    const dupRaw = encodeKernProcArgs2({
      env: [`HOME=${CANARY_HOME}`, `HOME=${CANARY_HOME}`, `OPENAI_API_KEY=${CANARY_KEY}`],
    });
    const bsdRaw = encodeProcBsdInfo({ pid: PID });
    const bsdOther = encodeProcBsdInfo({ pid: PID, startSec: 1_797_265_999n });

    const logged: string[] = [];
    const record = (...args: unknown[]): void => {
      logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    vi.spyOn(console, "warn").mockImplementation(record);
    vi.spyOn(console, "info").mockImplementation(record);
    vi.spyOn(console, "debug").mockImplementation(record);
    const stdChunks: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array, ...rest: unknown[]) => {
      stdChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return (origStdoutWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array, ...rest: unknown[]) => {
      stdChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    });

    const observedInvocations: { args: readonly string[]; env: Readonly<Record<string, string>>; killSignal: string; timeout: number }[] = [];
    const makeAdapter = (runner: DarwinOsascriptRunner): DarwinProcessFactsIo => {
      const adapter = nodeDarwinProcessFactsIo((args, options) => {
        observedInvocations.push({ args, env: options.env, killSignal: options.killSignal, timeout: options.timeout });
        return runner(args, options);
      });
      return {
        ...adapter,
        run: () => Promise.resolve(ok(`p${String(PID)}\nfcwd\nn/Users/jim/work\n`)),
        executablePath: () => Promise.resolve("/opt/homebrew/bin/codex"),
      };
    };

    // 1. Success path: API key value must never be returned or logged.
    const okFacts = await readDarwinProcessFacts(PID, makeAdapter((args) => {
      const isProcArgs = args[3]?.includes("sysctl");
      const bytes = (isProcArgs ? validRaw : bsdRaw).toString("base64");
      return Promise.resolve({ stdout: JSON.stringify({ ok: true, pid: PID, bytes }) });
    }));
    expect(okFacts).toEqual({
      cwd: "/Users/jim/work",
      exe: "/opt/homebrew/bin/codex",
      env: { HOME: CANARY_HOME, CODEX_HOME: CANARY_CODEX },
      apiKeyEnvNames: ["OPENAI_API_KEY"],
    });
    expect(JSON.stringify(okFacts)).not.toContain(CANARY_KEY);

    // 2. execFile rejection carrying stdout with canary secret (Node attaches .stdout onto ExecFileException).
    const execErr = Object.assign(new Error(`osascript failed: ${CANARY_KEY}`), {
      stdout: JSON.stringify({ ok: true, pid: PID, bytes: validRaw.toString("base64"), raw: CANARY_KEY }),
      stderr: CANARY_KEY,
    });
    expect(await readDarwinProcessFacts(PID, makeAdapter((args) => {
      if (args[3]?.includes("sysctl")) return Promise.reject(execErr);
      return Promise.resolve({ stdout: JSON.stringify({ ok: true, pid: PID, bytes: bsdRaw.toString("base64") }) });
    }))).toBeNull();

    // 3. Malformed JSON stdout containing canary secret.
    expect(await readDarwinProcessFacts(PID, makeAdapter((args) => {
      if (args[3]?.includes("sysctl")) return Promise.resolve({ stdout: `not-json ${CANARY_KEY} ${CANARY_HOME}` });
      return Promise.resolve({ stdout: JSON.stringify({ ok: true, pid: PID, bytes: bsdRaw.toString("base64") }) });
    }))).toBeNull();

    // 4. Valid base64 of duplicate-key KERN_PROCARGS2 buffer containing canary secret.
    expect(await readDarwinProcessFacts(PID, makeAdapter((args) => {
      if (args[3]?.includes("sysctl")) return Promise.resolve({ stdout: JSON.stringify({ ok: true, pid: PID, bytes: dupRaw.toString("base64") }) });
      return Promise.resolve({ stdout: JSON.stringify({ ok: true, pid: PID, bytes: bsdRaw.toString("base64") }) });
    }))).toBeNull();

    // 5. PID-reuse mismatch after reading valid KERN_PROCARGS2 buffer containing canary secret.
    let identityCalls = 0;
    expect(await readDarwinProcessFacts(PID, makeAdapter((args) => {
      if (args[3]?.includes("sysctl")) return Promise.resolve({ stdout: JSON.stringify({ ok: true, pid: PID, bytes: validRaw.toString("base64") }) });
      identityCalls += 1;
      const buf = identityCalls === 1 ? bsdRaw : bsdOther;
      return Promise.resolve({ stdout: JSON.stringify({ ok: true, pid: PID, bytes: buf.toString("base64") }) });
    }))).toBeNull();

    expect(logged).toEqual([]);
    const combined = `${logged.join("\n")}\n${stdChunks.join("")}`;
    expect(combined).not.toContain(CANARY_KEY);
    expect(combined).not.toContain(CANARY_HOME);
    expect(combined).not.toContain(CANARY_CODEX);
    expect(combined).not.toContain(validRaw.toString("base64"));

    // Pin osascript invocation hygiene: numeric PID only, fixed system PATH + LC_ALL=C, SIGKILL timeout.
    expect(observedInvocations.length).toBeGreaterThan(0);
    for (const inv of observedInvocations) {
      expect(inv.args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
      expect(inv.args).toHaveLength(5);
      expect(inv.args[4]).toBe(String(PID));
      expect(inv.env).toEqual({ PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" });
      expect(inv.killSignal).toBe("SIGKILL");
      expect(inv.timeout).toBeGreaterThan(0);
    }
  });
});

describe("workspaces-6a84: the platform switch", () => {
  const never: DarwinProcessFactsIo = {
    run: () => { throw new Error("darwin reader used"); },
    procArgs2: () => { throw new Error("darwin reader used"); },
    processIdentity: () => { throw new Error("darwin reader used"); },
    executablePath: () => { throw new Error("darwin reader used"); },
  };

  it("macOS reads through the darwin reader", async () => {
    const restart = defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER, { platform: "darwin", darwin: io() });
    expect(await restart.readProcess(PID)).toMatchObject({
      cwd: "/Users/jim/work",
      env: { CODEX_HOME: "/Users/jim/.openrig/seats/impl/codex" },
    });
  });

  it("with no platform given, the running platform's reader answers (the /proc reader on Linux, KERN_PROCARGS2 on macOS)", async () => {
    const self = await defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER).readProcess(process.pid);
    if (process.platform === "linux" || process.platform === "darwin") expect(self?.cwd).toBe(process.cwd());
    else expect(self).toBeNull();
  });

  it("Linux keeps the /proc reader and never invokes the darwin reader", async () => {
    const restart = defaultInPlaceRestartIo(fixedHostEnvironment(), UNAVAILABLE_HOME_RESOLVER, { platform: "linux", darwin: never });
    const self = await restart.readProcess(process.pid);
    if (process.platform === "linux") expect(self?.cwd).toBe(process.cwd());
    else expect(self).toBeNull();
  });
});

async function spawnReadyChild(
  opts: { cwd: string; env: NodeJS.ProcessEnv; extraArgs?: readonly string[] },
): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);", ...(opts.extraArgs ?? [])],
    { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "ignore"] },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error("spawned child did not signal ready")); }, 5_000);
    child.stdout?.once("data", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`spawned child exited early: code=${fixtureNumberText(code)} signal=${fixtureOptionalText(signal)}`));
    });
  });
  return child;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => { resolve(); });
    child.kill("SIGKILL");
  });
}

describe.runIf(process.platform === "darwin")(
  "workspaces-6a84: live macOS KERN_PROCARGS2 reads on spawned child processes (darwin only)",
  () => {
    const children: ChildProcess[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      while (children.length > 0) await stopChild(must(children.pop()));
    });

    it("reads exact HOME and CODEX_HOME containing spaces, NAME=-shaped words, mixed-case neighbors, and empty argv entries from a spawned child without logging secrets", async () => {
      const rawDir = mkdtempSync(join(tmpdir(), "openrig-6a84-"));
      try {
        const dir = realpathSync(rawDir);
        const CANARY_KEY = "sk-live-canary-6a84-never-log";
        const HOME_VAL = "/Users/Jim Allen X=1";
        const CODEX_HOME_VAL = "/Users/jim/Seat Dir CODEX_HOME=/fake OPENAI_API_KEY=bad";
        const child = await spawnReadyChild({
          cwd: dir,
          extraArgs: ["", "HOME=/from-argv", "CODEX_HOME=/from-argv", "OPENAI_API_KEY=from-argv"],
          env: {
            OTHER: "prefix CODEX_HOME=/other HOME=/other OPENAI_API_KEY=other",
            HOME: HOME_VAL,
            __CFBundleIdentifier: "com.apple.Terminal",
            CODEX_HOME: CODEX_HOME_VAL,
            OPENAI_API_KEY: CANARY_KEY,
            CODEX_API_KEY: "",
          },
        });
        children.push(child);

        const logged: string[] = [];
        const record = (...args: unknown[]): void => { logged.push(args.map(String).join(" ")); };
        vi.spyOn(console, "log").mockImplementation(record);
        vi.spyOn(console, "error").mockImplementation(record);
        vi.spyOn(console, "warn").mockImplementation(record);

        const facts = await readDarwinProcessFacts(must(child.pid));
        expect(facts).toEqual({
          cwd: dir,
          exe: realpathSync(process.execPath),
          env: { HOME: HOME_VAL, CODEX_HOME: CODEX_HOME_VAL },
          apiKeyEnvNames: ["OPENAI_API_KEY"],
        });
        expect(JSON.stringify(facts)).not.toContain(CANARY_KEY);
        expect(logged).toEqual([]);
      } finally {
        rmSync(rawDir, { recursive: true, force: true });
      }
    });

    it("reads a spawned child with an empty environment as {} without leaking XNU apple[] strings", async () => {
      const rawDir = mkdtempSync(join(tmpdir(), "openrig-6a84-empty-"));
      try {
        const dir = realpathSync(rawDir);
        const child = await spawnReadyChild({ cwd: dir, env: {} });
        children.push(child);

        const facts = await readDarwinProcessFacts(must(child.pid));
        expect(facts).toEqual({
          cwd: dir,
          exe: realpathSync(process.execPath),
          env: {},
          apiKeyEnvNames: [],
        });
      } finally {
        rmSync(rawDir, { recursive: true, force: true });
      }
    });

    it("fails closed (null) on another uid's process (PID 1) and on an exited child PID", async () => {
      expect(await readDarwinProcessFacts(1)).toBeNull();

      const rawDir = mkdtempSync(join(tmpdir(), "openrig-6a84-dead-"));
      try {
        const dir = realpathSync(rawDir);
        const child = await spawnReadyChild({ cwd: dir, env: { HOME: "/Users/jim" } });
        const deadPid = must(child.pid);
        await stopChild(child);
        expect(await readDarwinProcessFacts(deadPid)).toBeNull();
      } finally {
        rmSync(rawDir, { recursive: true, force: true });
      }
    });
  },
);
