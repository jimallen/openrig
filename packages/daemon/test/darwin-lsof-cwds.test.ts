// workspaces-o2ic.3: the macOS adapter of the worktree sweep's process-cwd port (src/adapters/darwin-lsof-cwds.ts) and the host choice
// (src/adapters/host-process-cwds.ts). On darwin the port answers from lsof, never "unsupported"; lsof's answer is checked against ps, so a
// running process of this uid that lsof left out makes the answer a named failure, never a smaller table.
//
// darwin cannot run here (Sparky is Linux). The only real darwin evidence is the 4-line `lsof -Fpcfn` record verify-ops captured on stu
// (handoffs/o2ic3-stu-lsof-measurement.md, 2026-11-28 ~07:19Z, lsof 4.91); the real runner is driven against stub lsof and ps scripts found on
// the runner's search path. A real lsof run on darwin is NOT RUN.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { darwinLsofCwds, parseLsofCwds, systemCommandRunner, type CommandRun, type LsofCwdsIo } from "../src/adapters/darwin-lsof-cwds.js";
import { hostProcessCwds } from "../src/adapters/host-process-cwds.js";
import { classifyWorktree } from "../src/domain/worktree-sweep.js";
import type { ProcCwdsIo } from "../src/adapters/linux-proc-cwds.js";

/** Recorded on stu with `/usr/sbin/lsof -a -p <pid> -d cwd -Fpcfn` (the pid is that invocation's). */
const STU_SAMPLE = "p92779\nclsof\nfcwd\nn/Users/jima\n";

const ok = (stdout: string, code = 0): CommandRun => ({ code, stdout, stderr: "", error: null });

/** A fake host: ps answers from successive pid lists (before, after, and after a retry); lsof from its output per call. */
function fakeIo(over: { ps?: string[][]; lsof?: CommandRun[]; platform?: NodeJS.Platform } = {}): LsofCwdsIo & { calls: [string, readonly string[]][] } {
  const ps = [...(over.ps ?? [["10", "11"], ["10", "11"]])];
  const lsof = [...(over.lsof ?? [ok("p10\nfcwd\nn/r/.rig-worktrees/a\np11\nfcwd\nn/Users/me\n")])];
  const calls: [string, readonly string[]][] = [];
  return {
    platform: over.platform ?? "darwin", uid: 501, calls,
    run: (command, args) => {
      calls.push([command, args]);
      if (command === "ps") return Promise.resolve(ok(`${(ps.shift() ?? []).map((p) => `  ${p}`).join("\n")}\n`));
      return Promise.resolve(lsof.shift() ?? ok(""));
    },
  };
}

describe("lsof cwd records (parseLsofCwds)", () => {
  it("reads the record recorded on stu: pid and cwd, past the command and descriptor fields", () => {
    expect(parseLsofCwds(STU_SAMPLE)).toEqual({ ok: true, records: [{ pid: "92779", cwd: "/Users/jima" }] });
  });

  it("reads several processes, a path with spaces, and output with no final newline", () => {
    expect(parseLsofCwds("p1\nfcwd\nn/a b/c\np22\nfcwd\nn/d")).toEqual({ ok: true, records: [{ pid: "1", cwd: "/a b/c" }, { pid: "22", cwd: "/d" }] });
  });

  it("a process with no name, or a name that is not absolute, has no cwd here", () => {
    expect(parseLsofCwds("p1\nfcwd\np2\nfcwd\nn(unknown)\np3\nn/x\n")).toEqual({ ok: true, records: [{ pid: "3", cwd: "/x" }] });
  });

  it("empty output has no records", () => {
    expect(parseLsofCwds("")).toEqual({ ok: true, records: [] });
  });

  it.each([
    ["a line that is not a field", "p1\n/oops\n", "lsof output line 2 is not an lsof field"],
    ["an empty line inside", "p1\n\nn/x\n", "lsof output line 2 is not an lsof field"],
    ["a field before any process", "n/x\np1\n", "lsof output line 1 comes before any process"],
    ["a pid that is not a number", "p1x\nn/x\n", 'lsof output line 1: pid "1x" is not a number'],
    ["a pid listed twice", "p1\nn/x\np1\nn/y\n", "lsof output line 3: pid 1 listed twice"],
  ])("refuses %s", (_label, stdout, reason) => {
    expect(parseLsofCwds(stdout)).toEqual({ ok: false, reason });
  });
});

describe("darwin lsof cwds (the port)", () => {
  it("joins PID details to lsof cwd records", async () => {
    const io = fakeIo();
    io.details = () => Promise.resolve(new Map([[10, { pid: 10, ppid: 3, startedAt: "time", command: "sleep 60" }]]));
    const out = await darwinLsofCwds(io)();
    expect(out.ok && out.processes).toEqual([
      { pid: 10, ppid: 3, startedAt: "time", command: "sleep 60", cwd: "/r/.rig-worktrees/a" },
      { pid: 11, ppid: -1, startedAt: "unavailable", command: "unavailable", cwd: "/Users/me" },
    ]);
  });
  it("answers this uid's cwds from lsof, asking lsof and ps for this uid only", async () => {
    const io = fakeIo();
    expect(await darwinLsofCwds(io)()).toEqual({ ok: true, cwds: ["/r/.rig-worktrees/a", "/Users/me"] });
    expect(io.calls).toEqual([
      ["ps", ["-U", "501", "-o", "pid="]],
      ["lsof", ["-a", "-u", "501", "-d", "cwd", "-Fpn"]],
      ["ps", ["-U", "501", "-o", "pid="]],
    ]);
  });

  it("accepts lsof's exit 1 (some processes not inspectable) when every running process of this uid has a cwd", async () => {
    expect(await darwinLsofCwds(fakeIo({ lsof: [ok("p10\nn/a\np11\nn/b\n", 1)] }))()).toEqual({ ok: true, cwds: ["/a", "/b"] });
  });

  it("a process that exits during the run (in one ps listing only) is not required", async () => {
    expect(await darwinLsofCwds(fakeIo({ ps: [["10", "11", "12"], ["10", "11", "13"]] }))()).toEqual({ ok: true, cwds: ["/r/.rig-worktrees/a", "/Users/me"] });
  });

  it("a running process lsof left out is asked for again by pid, in one batch, and its cwd counts", async () => {
    const io = fakeIo({ ps: [["10", "11", "12"], ["10", "11", "12"], ["10", "11", "12"]], lsof: [ok("p10\nn/a\n"), ok("p11\nn/b\np12\nn/c\n")] });
    expect(await darwinLsofCwds(io)()).toEqual({ ok: true, cwds: ["/a", "/b", "/c"] });
    expect(io.calls[3]).toEqual(["lsof", ["-a", "-p", "11,12", "-d", "cwd", "-Fpn"]]);
  });

  it("one that exited before the retry is not required", async () => {
    const io = fakeIo({ ps: [["10", "11"], ["10", "11"], ["10"]], lsof: [ok("p10\nn/a\n"), ok("", 1)] });
    expect(await darwinLsofCwds(io)()).toEqual({ ok: true, cwds: ["/a"] });
  });

  it("one still running and still without a cwd makes the answer a named failure, never a smaller table", async () => {
    const io = fakeIo({ ps: [["10", "11"], ["10", "11"], ["10", "11"]], lsof: [ok("p10\nn/a\n"), ok("", 1)] });
    expect(await darwinLsofCwds(io)()).toEqual({
      ok: false,
      reason: "lsof gave no cwd for 1 running process(es) of this uid (pid 11): ps snapshot: ps process table line 1 is malformed",
    });
  });

  it("a retry the retry cap cannot hold is a named failure", async () => {
    const many = Array.from({ length: 201 }, (_, i) => String(1000 + i));
    expect(await darwinLsofCwds(fakeIo({ ps: [many, many], lsof: [ok("")] }))()).toEqual({ ok: false, reason: "lsof gave no cwd for 201 running processes of this uid" });
  });

  it.each([
    ["lsof missing", { lsof: [{ code: null, stdout: "", stderr: "", error: "ENOENT: spawn lsof ENOENT" }] }, "lsof could not run (ENOENT: spawn lsof ENOENT)"],
    ["lsof exit 2", { lsof: [{ code: 2, stdout: "p10\nn/a\n", stderr: "lsof: bad option\n", error: null }] }, "lsof exited 2: lsof: bad option"],
    ["lsof output that is not lsof's", { lsof: [ok("/usr/sbin/lsof: WARNING: cannot stat\n")] }, "lsof output line 1 is not an lsof field"],
    ["text before any process", { lsof: [ok("hello\np10\nn/a\n")] }, "lsof output line 1 comes before any process"],
    ["a retry that fails", { ps: [["10", "11"], ["10", "11"]], lsof: [ok("p10\nn/a\n"), { code: 2, stdout: "", stderr: "", error: null }] }, "lsof exited 2"],
  ])("%s is a named failure", async (_label, over, reason) => {
    expect(await darwinLsofCwds(fakeIo(over))()).toEqual({ ok: false, reason });
  });

  it("a ps that fails, prints a non-pid, or lists no process is a named failure", async () => {
    const psOut = (out: CommandRun): LsofCwdsIo => ({ platform: "darwin", uid: 501, run: (c) => Promise.resolve(c === "ps" ? out : ok("p10\nn/a\n")) });
    expect(await darwinLsofCwds(psOut({ code: 1, stdout: "", stderr: "ps: no\n", error: null }))()).toEqual({ ok: false, reason: "ps exited 1: ps: no" });
    expect(await darwinLsofCwds(psOut(ok("  10\n  PID\n")))()).toEqual({ ok: false, reason: "ps printed a line that is not a pid" });
    expect(await darwinLsofCwds(psOut(ok("\n")))()).toEqual({ ok: false, reason: "ps listed no process of this uid" });
  });

  it("off darwin it answers unsupported, never an empty table", async () => {
    expect(await darwinLsofCwds(fakeIo({ platform: "linux" }))()).toEqual({ ok: false, reason: "process cwds are read with lsof on macOS only; linux is unsupported" });
  });
});

describe("the real runner, against stub lsof and ps on its search path", () => {
  let dir = "";
  const stub = (name: string, body: string): void => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  };
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "o2ic3-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds lsof and ps on the search path, not the caller's PATH, with LC_ALL=C, and the port reads their output", async () => {
    stub("ps", `printf '  %s\\n' 41 42`);
    stub("lsof", `[ "$*" = "-a -u 501 -d cwd -Fpn" ] || exit 9\nprintf 'p41\\nclsof\\nfcwd\\nn/Users/jima\\np42\\nfcwd\\nn/w/.rig-worktrees/a %s\\n' "$LC_ALL"`);
    const io: LsofCwdsIo = { platform: "darwin", uid: 501, run: systemCommandRunner(dir, 500) };
    expect(await darwinLsofCwds(io)()).toEqual({ ok: true, cwds: ["/Users/jima", "/w/.rig-worktrees/a C"] });
  });

  it("bounds a hung lsof and reports inspection-timeout, never an empty cwd list", async () => {
    const pidFile = path.join(dir, "hung-pid");
    stub("ps", "printf '41\\n'");
    stub("lsof", `echo $$ > "${pidFile}"\nexec /bin/sleep 30`);
    const io: LsofCwdsIo = { platform: "darwin", uid: 501, run: systemCommandRunner(dir, 500) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdogFired = false;
    try {
      const result = await Promise.race([
        darwinLsofCwds(io)(),
        new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null); }, 4500); }),
      ]);
      watchdogFired = result === null;
      expect(result?.ok).toBe(false);
      if (!result || result.ok) throw new Error("Expected an inspection failure");
      expect(result.reason).toContain("inspection-timeout");
      const row = classifyWorktree(
        { path: "/repo/.rig-worktrees/seat", prunable: false, locked: false, branch: null, head: null, dirtyEntries: 0, ownerMarker: "session=seat@rig", factError: null },
        { commonDir: "/repo/.git", mainWorktree: "/repo", mergeTarget: "origin/main" },
        { sessions: new Set(), nodeIds: new Set() }, result,
      );
      expect(row.cls).toBe("UNREADABLE");
      expect(row.why).toContain("inspection-timeout");
    } finally {
      if (timer) clearTimeout(timer);
      if (watchdogFired) {
        try {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
        } catch { /* The timed-out child has already exited. */ }
      }
    }
  }, 7000);

  it("bounds a hung ps and names the failed inspection", async () => {
    const pidFile = path.join(dir, "hung-ps-pid");
    stub("ps", `echo $$ > "${pidFile}"\nexec /bin/sleep 30`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdogFired = false;
    try {
      const result = await Promise.race([
        darwinLsofCwds({ platform: "darwin", uid: 501, run: systemCommandRunner(dir, 500) })(),
        new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null); }, 4500); }),
      ]);
      watchdogFired = result === null;
      expect(result?.ok).toBe(false);
      if (result && !result.ok) expect(result.reason).toContain("ps could not run (inspection-timeout)");
    } finally {
      if (timer) clearTimeout(timer);
      if (watchdogFired) {
        try {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
        } catch { /* The timed-out child has already exited. */ }
      }
    }
  }, 7000);

  it("an exit status is read as a status, and a command missing from the search path cannot run", async () => {
    stub("lsof", "echo 'lsof: bad' >&2\nexit 2");
    expect(await systemCommandRunner(dir)("lsof", [])).toEqual({ code: 2, stdout: "", stderr: "lsof: bad\n", error: null });
    const missing = await systemCommandRunner(path.join(dir, "nowhere"))("lsof", []);
    expect(missing.code).toBeNull();
    expect(missing.error).toMatch(/^ENOENT/);
  });
});

describe("the host's reader (hostProcessCwds, what startup wires)", () => {
  const linuxIo: ProcCwdsIo = {
    platform: "linux", uid: 1000,
    listPids: () => Promise.resolve(["7"]), ownerUid: () => Promise.resolve(1000), cwdOf: () => Promise.resolve("/proc-side"),
  };

  it("on darwin the port answers from lsof", async () => {
    expect(await hostProcessCwds("darwin", { linux: { ...linuxIo, platform: "darwin" }, darwin: fakeIo() })()).toEqual({ ok: true, cwds: ["/r/.rig-worktrees/a", "/Users/me"] });
  });

  it("on Linux it is the /proc reader, unchanged", async () => {
    expect(await hostProcessCwds("linux", { linux: linuxIo, darwin: fakeIo({ platform: "linux" }) })()).toEqual({ ok: true, cwds: ["/proc-side"] });
  });

  it("elsewhere it is the /proc reader's named unsupported answer", async () => {
    expect(await hostProcessCwds("win32", { linux: { ...linuxIo, platform: "win32" }, darwin: fakeIo({ platform: "win32" }) })()).toEqual({
      ok: false, reason: "process cwds are read from /proc on Linux only; win32 is unsupported",
    });
  });
});
