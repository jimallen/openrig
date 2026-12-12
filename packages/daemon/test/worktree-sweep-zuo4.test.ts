// workspaces-zuo4: on macOS (darwin), when lsof omits a cwd for a same-UID process still listed by ps after retry,
// classify it through the shared fail-closed domain rule (worktree-process-classification.ts) using read-only ps metadata:
//   - exited zombie processes (kernel ps state Z*, measured on stu 2026-12-06T22:16:09Z) hold no cwd and no longer mark trees UNREADABLE;
//   - live unrelated OS system daemons with unbroken chains to PID 1 (/sbin/launchd) classify as unrelated_system_process;
//   - every other missing-cwd process (live user/seat process, spoofed <defunct>, registered OpenRig root PID, broken/cyclic/short ancestry,
//     failed/malformed ps, or lsof error/timeout) fails closed so unrelated trees stay UNREADABLE.
// Also pins the full-user darwin command timeout bound (COMMAND_TIMEOUT_MS >= 15_000 for heavy release load, while still bounding hangs).
//
// Sparky is Linux, so real macOS lsof/ps execution is NOT RUN here; fixtures use the verbatim stu output shapes from
// handoffs/workspaces-zuo4-stu-capture.md (verify-ops, 2026-12-06T22:16:09Z, uid 501).
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMMAND_TIMEOUT_MS,
  darwinLsofCwds,
  nodeLsofCwdsIo,
  systemCommandRunner,
  type CommandRun,
  type LsofCwdsIo,
} from "../src/adapters/darwin-lsof-cwds.js";
import { hostProcessCwds } from "../src/adapters/host-process-cwds.js";
import {
  classifyUnreadableCwdProcess,
  isZombieProcessState,
  parsePsProcessTable,
} from "../src/domain/worktree/worktree-process-classification.js";
import { classifyWorktree, type SweepRepo, type WorktreeFacts } from "../src/domain/worktree-sweep.js";

const ok = (stdout: string, code = 0): CommandRun => ({ code, stdout, stderr: "", error: null });

/** Verbatim stu process rows (uid 501, 2026-12-06T22:16:09Z) formatted as `ps -A -ww -o pid=,ppid=,uid=,state=,comm=`. */
const STU_PS_SNAPSHOT = [
  "    1     0     0 Ss   /sbin/launchd",
  "  438     1   501 Ss   /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow",
  "  446 75852   501 Ss   /private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.Ur1OUg/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot/System/Library/PrivateFrameworks/RemoteManagement.framework/remotemanagementd",
  "  452     1   501 Ss   /System/Library/Frameworks/Metal.framework/Versions/A/XPCServices/MTLCompilerService.xpc/Contents/MacOS/MTLCompilerService",
  "  596 75852   501 Ss   /private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.SimulatorRuntime-v24.2.8117.0.Ur1OUg/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.2.simruntime/Contents/Resources/RuntimeRoot/System/Library/PrivateFrameworks/RemoteManagement.framework/XPCServices/SecuritySubscriber.xpc/SecuritySubscriber",
  "  695     1   501 S    /usr/sbin/distnoted",
  " 1004     1   501 Ss   /Users/jima/.local/bin/herdr-core",
  " 1099  1004   501 Ss   /Users/jima/.local/share/herdr-core/active/Herdr Core.app/Contents/MacOS/herdr-core",
  " 4483  1099   501 Ss   /bin/zsh",
  " 4560  4483   501 S+   /bin/zsh",
  " 4562  4560   501 S+   claude",
  " 5027  1099   501 Ss   /bin/zsh",
  " 5090  5027   501 S+   /bin/zsh",
  " 5092  5090   501 S+   claude",
  " 9837  5092   501 Ss   /bin/zsh",
  " 9842  9837   501 S    /opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/Resources/Python.app/Contents/MacOS/Python",
  "10511  9842   501 Z    <defunct>",
  "29655  4562   501 Ss   /bin/zsh",
  "29657 29655   501 S    zsh",
  "70872 81218   501 S    /opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/Resources/Python.app/Contents/MacOS/Python",
  "71584 70872   501 Z    <defunct>",
  "81205 29657   501 S    /opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/Resources/Python.app/Contents/MacOS/Python",
  "81218 81205   501 S    /opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/Resources/Python.app/Contents/MacOS/Python",
].join("\n") + "\n";

const STU_LIVE_PIDS = [
  "438", "446", "452", "596", "695", "1004", "1099", "4483", "4560", "4562",
  "5027", "5090", "5092", "9837", "9842", "29655", "29657", "70872", "81205", "81218",
];
const STU_ALL_UID_PIDS = [...STU_LIVE_PIDS, "10511", "71584"];

const STU_LSOF_BULK = STU_LIVE_PIDS
  .map((pid) => `p${pid}\nfcwd\nn${pid === "4562" ? "/Users/jima/Work/eztrack/.rig-worktrees/live-seat" : "/"}\n`)
  .join("");

interface DarwinFixtureOpts {
  uidPids: readonly string[];
  lsofBulk: CommandRun;
  lsofRetry?: CommandRun;
  psSnapshot?: CommandRun;
  openrigRootPids?: () => Promise<ReadonlySet<number>> | ReadonlySet<number>;
}

function makeDarwinFixtureIo(opts: DarwinFixtureOpts): LsofCwdsIo & { calls: [string, readonly string[]][] } {
  const calls: [string, readonly string[]][] = [];
  let lsofCall = 0;
  const pidListOut = ok(`${opts.uidPids.map((p) => `  ${p}`).join("\n")}\n`);
  const io: LsofCwdsIo & { calls: [string, readonly string[]][] } = {
    platform: "darwin",
    uid: 501,
    calls,
    ...(opts.openrigRootPids ? { openrigRootPids: opts.openrigRootPids } : {}),
    run: (command, args) => {
      calls.push([command, args]);
      if (command === "ps") {
        if (args.includes("-A")) return Promise.resolve(opts.psSnapshot ?? ok(STU_PS_SNAPSHOT));
        return Promise.resolve(pidListOut);
      }
      lsofCall += 1;
      if (lsofCall === 1) return Promise.resolve(opts.lsofBulk);
      return Promise.resolve(opts.lsofRetry ?? ok("", 1));
    },
  };
  return io;
}

describe("workspaces-zuo4: darwin lsof missing-cwd classification and timeout bound", () => {
  const repo: SweepRepo = { commonDir: "/Users/jima/Work/eztrack/.git", mainWorktree: "/Users/jima/Work/eztrack", mergeTarget: "origin/main" };
  const stoppedTree: WorktreeFacts = {
    path: "/Users/jima/Work/eztrack/.rig-worktrees/stopped-seat",
    prunable: false,
    locked: false,
    branch: "stopped-seat",
    head: "abc123",
    dirtyEntries: 0,
    ownerMarker: "session=build-impl@eztrack\n",
    factError: null,
  };
  const live = { sessions: new Set<string>(), nodeIds: new Set<string>() };

  it("classifies the real stu zombie fixture (pids 10511 & 71584, state Z <defunct> under Python/claude/herdr-core/launchd) so unrelated trees stay OWNER_STOPPED", async () => {
    const io = makeDarwinFixtureIo({
      uidPids: STU_ALL_UID_PIDS,
      lsofBulk: ok(STU_LSOF_BULK, 0),
      lsofRetry: ok("", 1),
      psSnapshot: ok(STU_PS_SNAPSHOT),
      openrigRootPids: () => new Set([1099, 4562, 5092]),
    });

    const result = await darwinLsofCwds(io)();
    expect(result.ok, result.ok ? "" : result.reason).toBe(true);
    if (!result.ok) return;
    expect(result.cwds).toContain("/Users/jima/Work/eztrack/.rig-worktrees/live-seat");
    expect(classifyWorktree(stoppedTree, repo, live, result).cls).toBe("OWNER_STOPPED");
  });

  it("classifies a live unrelated macOS system daemon (sshd-session under root sshd under /sbin/launchd) as unrelated_system_process", async () => {
    const psSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  200     1     0 Ss   /usr/sbin/sshd",
      "  300   200     0 Ss   /usr/libexec/sshd-session",
      "  301   300   501 S    /usr/libexec/sshd-session",
      "  400     1   501 S    /bin/zsh",
    ].join("\n") + "\n";

    const io = makeDarwinFixtureIo({
      uidPids: ["301", "400"],
      lsofBulk: ok("p400\nfcwd\nn/Users/jima\n", 1),
      lsofRetry: ok("", 1),
      psSnapshot: ok(psSnapshot),
      openrigRootPids: () => new Set([999]),
    });

    const result = await darwinLsofCwds(io)();
    expect(result.ok, result.ok ? "" : result.reason).toBe(true);
    expect(classifyWorktree(stoppedTree, repo, live, result).cls).toBe("OWNER_STOPPED");
  });

  it("FAILS CLOSED (marks unrelated trees UNREADABLE) on live user/seat processes, spoofed <defunct>, registered OpenRig roots, bad states, mismatched uid, broken/cyclic/short ancestry, failed/malformed ps, or lsof retry failure", async () => {
    const failClosedCases: Array<[string, LsofCwdsIo, string?]> = [
      [
        "live non-zombie process spoofing comm=<defunct> (state S)",
        makeDarwinFixtureIo({
          uidPids: ["400", "71584"],
          lsofBulk: ok("p400\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "  400     1   501 Ss   /bin/zsh",
            "71584   400   501 S    <defunct>",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 71584",
      ],
      [
        "non-zombie state containing Z later in flags (state SZ)",
        makeDarwinFixtureIo({
          uidPids: ["400", "71584"],
          lsofBulk: ok("p400\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "  400     1   501 Ss   /bin/zsh",
            "71584   400   501 SZ   <defunct>",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 71584",
      ],
      [
        "zombie whose own PID is in openrigRootPids",
        makeDarwinFixtureIo({
          uidPids: ["400", "4562"],
          lsofBulk: ok("p400\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "  400     1   501 Ss   /bin/zsh",
            " 4562   400   501 Z    <defunct>",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([4562]),
        }),
        "pid 4562",
      ],
      [
        "zombie with mismatched uid in ps snapshot",
        makeDarwinFixtureIo({
          uidPids: ["400", "10511"],
          lsofBulk: ok("p400\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "  400     1   501 Ss   /bin/zsh",
            "10511   400   502 Z    <defunct>",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 10511",
      ],
      [
        "mixed: 2 stu zombies + 1 live unclassified node worker -> fails closed naming only the live pid",
        makeDarwinFixtureIo({
          uidPids: [...STU_ALL_UID_PIDS, "9001"],
          lsofBulk: ok(STU_LSOF_BULK, 0),
          psSnapshot: ok(`${STU_PS_SNAPSHOT} 9001     1   501 S    /opt/homebrew/bin/node\n`),
          openrigRootPids: () => new Set([1099, 4562, 5092]),
        }),
        "1 running process(es) of this uid (pid 9001)",
      ],
      [
        "live sshd-session spawned under a same-uid non-listed zsh/herdr-core ancestor",
        makeDarwinFixtureIo({
          uidPids: ["400", "401"],
          lsofBulk: ok("p400\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "  400     1   501 Ss   /bin/zsh",
            "  401   400   501 S    /usr/libexec/sshd-session",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 401",
      ],
      [
        "listed leaf gpg-agent under same-uid non-listed cron-helper outside openrigRootPids (K4 parity)",
        makeDarwinFixtureIo({
          uidPids: ["8050", "8100"],
          lsofBulk: ok("p8050\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            " 8050     1   501 S    /usr/local/bin/cron-helper",
            " 8100  8050   501 S    /opt/homebrew/bin/gpg-agent",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 8100",
      ],
      [
        "ancestry chain ending at ppid 0 short of PID 1 (K8 parity)",
        makeDarwinFixtureIo({
          uidPids: ["200", "400"],
          lsofBulk: ok("p400\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "   50     0     0 Ss   /sbin/launchd",
            "  200    50   501 S    /usr/libexec/sshd-session",
            "  400     1   501 S    /bin/zsh",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 200",
      ],
      [
        "broken ancestry (missing parent pid in ps snapshot)",
        makeDarwinFixtureIo({
          uidPids: ["301", "400"],
          lsofBulk: ok("p400\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "  301 99999   501 S    /usr/libexec/sshd-session",
            "  400     1   501 S    /bin/zsh",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 301",
      ],
      [
        "cycle in ppid chain",
        makeDarwinFixtureIo({
          uidPids: ["700", "701"],
          lsofBulk: ok("p701\nfcwd\nn/\n", 0),
          psSnapshot: ok([
            "    1     0     0 Ss   /sbin/launchd",
            "  700   701   501 S    /usr/libexec/sshd-session",
            "  701   700   501 S    /usr/libexec/sshd-session",
          ].join("\n") + "\n"),
          openrigRootPids: () => new Set([999]),
        }),
        "pid 700",
      ],
      [
        "ps ancestry snapshot exits non-zero",
        makeDarwinFixtureIo({
          uidPids: STU_ALL_UID_PIDS,
          lsofBulk: ok(STU_LSOF_BULK, 0),
          psSnapshot: { code: 1, stdout: "", stderr: "ps: error\n", error: null },
          openrigRootPids: () => new Set([1099, 4562, 5092]),
        }),
        "2 running process(es)",
      ],
      [
        "ps ancestry snapshot contains malformed line",
        makeDarwinFixtureIo({
          uidPids: STU_ALL_UID_PIDS,
          lsofBulk: ok(STU_LSOF_BULK, 0),
          psSnapshot: ok(`${STU_PS_SNAPSHOT}not-a-valid-ps-row\n`),
          openrigRootPids: () => new Set([1099, 4562, 5092]),
        }),
        "2 running process(es)",
      ],
      [
        "ps ancestry snapshot has duplicate pid",
        makeDarwinFixtureIo({
          uidPids: STU_ALL_UID_PIDS,
          lsofBulk: ok(STU_LSOF_BULK, 0),
          psSnapshot: ok(`${STU_PS_SNAPSHOT}10511  9842   501 Z    <defunct>\n`),
          openrigRootPids: () => new Set([1099, 4562, 5092]),
        }),
        "2 running process(es)",
      ],
      [
        "openrigRootPids registry reader throws",
        makeDarwinFixtureIo({
          uidPids: STU_ALL_UID_PIDS,
          lsofBulk: ok(STU_LSOF_BULK, 0),
          psSnapshot: ok(STU_PS_SNAPSHOT),
          openrigRootPids: () => Promise.reject(new Error("seat registry unavailable")),
        }),
        "2 running process(es)",
      ],
      [
        "lsof retry fails with inspection-timeout even when missing pid is a zombie",
        makeDarwinFixtureIo({
          uidPids: STU_ALL_UID_PIDS,
          lsofBulk: ok(STU_LSOF_BULK, 0),
          lsofRetry: { code: null, stdout: "", stderr: "", error: "inspection-timeout" },
          psSnapshot: ok(STU_PS_SNAPSHOT),
          openrigRootPids: () => new Set([1099, 4562, 5092]),
        }),
        "inspection-timeout",
      ],
    ];

    for (const [label, io, expectedSubstr] of failClosedCases) {
      const result = await darwinLsofCwds(io)();
      expect(result.ok, label).toBe(false);
      if (!result.ok && expectedSubstr) expect(result.reason, label).toContain(expectedSubstr);
      expect(classifyWorktree(stoppedTree, repo, live, result).cls, label).toBe("UNREADABLE");
    }
  });

  describe("full-user darwin command timeout bound (load-84 inspection-timeout fix)", () => {
    let dir = "";
    const stub = (name: string, body: string): void => {
      writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(dir, name), 0o755);
    };
    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), "zuo4-"));
    });
    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("gives full-user darwin lsof/ps scans at least 15s (not the 3s single-socket probe timeout)", () => {
      expect(COMMAND_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
    });

    it("still enforces the configured timeout bound (kills hung lsof -> inspection-timeout) and succeeds when lsof finishes within the bound", async () => {
      stub("ps", "printf '41\\n'");
      stub("lsof", "sleep 0.15\nprintf 'p41\\nfcwd\\nn/Users/jima\\n'");
      const fastEnough: LsofCwdsIo = { platform: "darwin", uid: 501, run: systemCommandRunner(dir, 1500) };
      expect(await darwinLsofCwds(fastEnough)()).toEqual({ ok: true, cwds: ["/Users/jima"] });

      stub("lsof", "exec /bin/sleep 10");
      const tooSlow: LsofCwdsIo = { platform: "darwin", uid: 501, run: systemCommandRunner(dir, 200) };
      const res = await darwinLsofCwds(tooSlow)();
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toContain("inspection-timeout");
    });
  });

  it("pure domain helpers: parsePsProcessTable handles real stu paths with spaces and rejects malformed/duplicate/pid-0/empty rows; isZombieProcessState and classifyUnreadableCwdProcess enforce strict allowlists", () => {
    const parsed = parsePsProcessTable(STU_PS_SNAPSHOT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.nodes.get(1)).toEqual({ pid: 1, ppid: 0, uid: 0, state: "Ss", command: "launchd" });
    expect(parsed.nodes.get(1099)).toEqual({ pid: 1099, ppid: 1004, uid: 501, state: "Ss", command: "herdr-core" });
    expect(parsed.nodes.get(446)).toEqual({ pid: 446, ppid: 75852, uid: 501, state: "Ss", command: "remotemanagementd" });
    expect(parsed.nodes.get(10511)).toEqual({ pid: 10511, ppid: 9842, uid: 501, state: "Z", command: "<defunct>" });
    expect(parsed.nodes.get(4562)).toEqual({ pid: 4562, ppid: 4560, uid: 501, state: "S+", command: "claude" });

    expect(parsePsProcessTable("").ok).toBe(false);
    expect(parsePsProcessTable("    0     0     0 Ss   /sbin/kernel_task\n").ok).toBe(false);
    expect(parsePsProcessTable("    1     0     0 Ss   /sbin/launchd\nbad-row\n").ok).toBe(false);
    expect(parsePsProcessTable("    1     0     0 Ss   /sbin/launchd\n    1     0     0 Ss   /sbin/launchd\n").ok).toBe(false);

    expect(isZombieProcessState("Z")).toBe(true);
    expect(isZombieProcessState("Z+")).toBe(true);
    expect(isZombieProcessState("ZE")).toBe(true);
    expect(isZombieProcessState("S")).toBe(false);
    expect(isZombieProcessState("SZ")).toBe(false);
    expect(isZombieProcessState("ZOMBIE")).toBe(false);
    expect(isZombieProcessState("")).toBe(false);
    expect(isZombieProcessState(undefined)).toBe(false);

    // An unrecognised cause (any code the adapters do not map) is rejected even on a valid zombie row
    for (const badCode of ["EIO", "EPERM", "inspection-timeout", "unknown"]) {
      expect(classifyUnreadableCwdProcess({
        pid: 10511,
        cause: { kind: "unrecognised", detail: badCode },
        currentUid: 501,
        openrigRootPids: new Set([1099]),
        readNode: (p) => parsed.nodes.get(p) ?? null,
      }).kind).toBe("unclassified");
    }

    // EACCES (Linux) does not short-circuit on zombie state
    expect(classifyUnreadableCwdProcess({
      pid: 10511,
      cause: { kind: "permission_denied" },
      currentUid: 501,
      openrigRootPids: new Set([1099]),
      readNode: (p) => parsed.nodes.get(p) ?? null,
    }).kind).toBe("unclassified");

    // Corrupted readNode returning wrong pid fails closed
    expect(classifyUnreadableCwdProcess({
      pid: 10511,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([1099]),
      readNode: () => ({ pid: 99999, ppid: 9842, uid: 501, state: "Z", command: "<defunct>" }),
    }).kind).toBe("unclassified");
  });

  it("nodeLsofCwdsIo and hostProcessCwds('darwin') wire openrigRootPids into darwin classification", async () => {
    const defaultIo = nodeLsofCwdsIo();
    const defaultRoots = await defaultIo.openrigRootPids?.();
    expect(defaultRoots?.has(process.pid)).toBe(true);

    const injected = new Set([4242]);
    const customIo = nodeLsofCwdsIo(() => injected);
    expect(await customIo.openrigRootPids?.()).toBe(injected);

    const darwinIoWithoutRoots = makeDarwinFixtureIo({
      uidPids: ["400", "4562"],
      lsofBulk: ok("p400\nfcwd\nn/\n", 0),
      psSnapshot: ok([
        "    1     0     0 Ss   /sbin/launchd",
        "  400     1   501 Ss   /bin/zsh",
        " 4562   400   501 Z    <defunct>",
      ].join("\n") + "\n"),
    });
    const out = await hostProcessCwds("darwin", { darwin: darwinIoWithoutRoots, openrigRootPids: () => new Set([4562]) })();
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toContain("pid 4562");
  });
});
