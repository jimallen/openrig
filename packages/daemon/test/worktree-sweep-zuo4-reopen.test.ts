// workspaces-zuo4 (reopen at release-7 a9c5080ba): live stu sweeps at 00:56:03-05Z all failed with
// "lsof gave no cwd for 1 running process(es) of this uid (pid 23789)" where pid 23789 was gone by 00:56:24Z.
// Pins:
//   (a) a pid that exits (or changes uid) before the classification ps snapshot is not a live process of this uid,
//       while an empty/failed/uid-absent ps snapshot still fails closed;
//   (b) concurrent sweeps on a shared darwinLsofCwds port serialize so they do not overlap, and active lsof/ps probe
//       children tracked by darwin-lsof-cwds are classified as own_probe_process (never seat/live non-probe commands);
//   (c) unrelated macOS ps rows with empty comm= do not poison the entire ps -A table, while a non-zombie target with
//       empty comm= still fails closed;
//   (d) genuine unclassified live processes still fail closed and carry concise read-only state/comm/reason diagnostics
//       (no command arguments or environment).
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { darwinLsofCwds, nodeLsofCwdsIo, systemCommandRunner, type CommandRun, type LsofCwdsIo } from "../src/adapters/darwin-lsof-cwds.js";
import { classifyUnreadableCwdProcess, isZombieProcessState, parsePsProcessTable } from "../src/domain/worktree/worktree-process-classification.js";
import { sweepRepo, type RepoListing, type SweepRepo } from "../src/domain/worktree-sweep.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

const ok = (stdout: string, code = 0): CommandRun => ({ code, stdout, stderr: "", error: null });

const REPO: SweepRepo = {
  mainWorktree: "/Users/jima/Code/cel-identity",
  commonDir: "/Users/jima/Code/cel-identity/.git",
  mergeTarget: "origin/main",
};

const SAMPLE_LISTING: RepoListing = {
  trees: [
    {
      path: "/Users/jima/Code/cel-identity/.rig-worktrees/build-impl2-cid-1f5",
      branch: "cid-1f5",
      head: "abcdef1",
      prunable: false,
      locked: false,
      dirtyEntries: 0,
      ownerMarker: "session=build-impl2@cel-identity\n",
      factError: null,
    },
  ],
  rigWorktreeEntries: ["/Users/jima/Code/cel-identity/.rig-worktrees/build-impl2-cid-1f5"],
};

const EMPTY_LIVE = { sessions: new Set<string>(), nodeIds: new Set<string>() };

describe("workspaces-zuo4 reopen: exited-at-snapshot, concurrent sweep probes, empty-comm resilience, and fail-closed diagnostics", () => {
  it("hypothesis (a) control: pid 23789 in ps before/after, omitted in bulk lsof, gone before still recheck succeeds", async () => {
    const psQueue = [ok("  400\n23789\n"), ok("  400\n23789\n"), ok("  400\n")];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const res = await darwinLsofCwds(io)();
    expect(res).toEqual({ ok: true, cwds: ["/Users/jima"] });
  });

  it("hypothesis (a) RED at a9c5080ba: pid 23789 still in ownPids recheck but gone in ps -A snapshot does not make trees UNREADABLE", async () => {
    const psSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1   501 Ss   /bin/zsh",
    ].join("\n") + "\n";
    const psQueue = [ok("  400\n23789\n"), ok("  400\n23789\n"), ok("  400\n23789\n"), ok(psSnapshot)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const cwds = await darwinLsofCwds(io)();
    expect(cwds).toEqual({ ok: true, cwds: ["/Users/jima"] });
    const swept = sweepRepo(REPO, SAMPLE_LISTING, EMPTY_LIVE, cwds);
    expect(swept.rows).toHaveLength(1);
    expect(swept.rows[0]?.cls).toBe("OWNER_STOPPED");
  });

  it("fail-closed control: pid 23789 with mismatched uid in ps -A snapshot (non-system ancestry) still fails closed", async () => {
    const psSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1   501 Ss   /bin/zsh",
      "23789   400     0 Z    <defunct>",
    ].join("\n") + "\n";
    const psQueue = [ok("  400\n23789\n"), ok("  400\n23789\n"), ok("  400\n23789\n"), ok(psSnapshot)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const res = await darwinLsofCwds(io)();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("pid 23789");
  });

  it("fail-closed control: ps -A snapshot with zero processes of currentUid never treats missing pid 23789 as exited", async () => {
    const psSnapshotOnlyRoot = "    1     0     0 Ss   /sbin/launchd\n";
    const psQueue = [ok("  400\n23789\n"), ok("  400\n23789\n"), ok("  400\n23789\n"), ok(psSnapshotOnlyRoot)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const res = await darwinLsofCwds(io)();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("pid 23789");
  });

  it("fail-closed control: Linux EACCES with missing readNode never treats pid as exited", () => {
    const verdict = classifyUnreadableCwdProcess({
      pid: 23789,
      cause: { kind: "permission_denied" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      readNode: () => null,
    });
    expect(verdict.kind).toBe("unclassified");
  });

  it("hypothesis (b) RED at a9c5080ba: concurrent sweeps on a shared darwinLsofCwds instance serialize (max 1 in-flight lsof)", async () => {
    let inFlightLsof = 0;
    let maxInFlightLsof = 0;
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      run: async (cmd) => {
        if (cmd === "ps") return ok("  400\n");
        inFlightLsof += 1;
        maxInFlightLsof = Math.max(maxInFlightLsof, inFlightLsof);
        await new Promise((r) => setTimeout(r, 40));
        inFlightLsof -= 1;
        return ok("p400\nfcwd\nn/Users/jima\n");
      },
    };
    const readCwds = darwinLsofCwds(io);
    const results = await Promise.all([readCwds(), readCwds(), readCwds()]);
    expect(results).toEqual([
      { ok: true, cwds: ["/Users/jima"] },
      { ok: true, cwds: ["/Users/jima"] },
      { ok: true, cwds: ["/Users/jima"] },
    ]);
    expect(maxInFlightLsof).toBe(1);
  });

  it("F1 serialization recovery: on one shared darwinLsofCwds instance, a second call still runs and succeeds after (1) io.run rejection and (2) failed/timed-out ({ ok: false }) probe", async () => {
    const script: (() => Promise<CommandRun>)[] = [];
    const pushSuccessProbe = (): void => {
      script.push(
        () => Promise.resolve(ok("  400\n")),
        () => Promise.resolve(ok("p400\nfcwd\nn/Users/jima\n")),
        () => Promise.resolve(ok("  400\n")),
      );
    };
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      run: () => {
        const next = script.shift();
        if (!next) return Promise.reject(new Error("unexpected extra io.run call"));
        return next();
      },
    };
    const readCwds = darwinLsofCwds(io);

    // (1a) Sequential recovery after io.run rejects: tail must not stay rejected or leak unhandledRejection across a macrotask turn
    script.push(() => Promise.reject(new Error("simulated-io-reject-sequential")));
    pushSuccessProbe();
    await expect(readCwds()).rejects.toThrow("simulated-io-reject-sequential");
    await new Promise((r) => setTimeout(r, 20));
    expect(await readCwds()).toEqual({ ok: true, cwds: ["/Users/jima"] });

    // (1b) Overlapping recovery: queued second call runs and succeeds after first call rejects
    script.push(async () => {
      await new Promise((r) => setTimeout(r, 15));
      throw new Error("simulated-io-reject-overlapping");
    });
    pushSuccessProbe();
    const firstRejecting = readCwds();
    const secondAfterReject = readCwds();
    await expect(firstRejecting).rejects.toThrow("simulated-io-reject-overlapping");
    expect(await secondAfterReject).toEqual({ ok: true, cwds: ["/Users/jima"] });

    // (2a) Sequential recovery after a timed-out probe ({ ok: false })
    script.push(
      () => Promise.resolve(ok("  400\n")),
      () => Promise.resolve({ code: null, stdout: "", stderr: "", error: "inspection-timeout" }),
    );
    pushSuccessProbe();
    const timedOut = await readCwds();
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.reason).toContain("inspection-timeout");
    expect(await readCwds()).toEqual({ ok: true, cwds: ["/Users/jima"] });

    // (2b) Overlapping recovery: queued second call runs and succeeds after first probe returns { ok: false }
    script.push(
      () => Promise.resolve(ok("  400\n")),
      async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { code: 2, stdout: "", stderr: "lsof failed", error: null };
      },
    );
    pushSuccessProbe();
    const firstFailed = readCwds();
    const secondAfterFail = readCwds();
    const firstFailedRes = await firstFailed;
    expect(firstFailedRes.ok).toBe(false);
    if (!firstFailedRes.ok) expect(firstFailedRes.reason).toContain("lsof exited 2");
    expect(await secondAfterFail).toEqual({ ok: true, cwds: ["/Users/jima"] });

    expect(script).toHaveLength(0);
  });

  describe("hypothesis (b) real stubbed concurrent runner: sibling sweep's live lsof child under daemon pid", () => {
    let dir: string;
    const stub = (name: string, body: string): void => {
      const p = path.join(dir, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
    };
    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), "zuo4-r2-"));
    });
    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("RED at a9c5080ba: real concurrent systemCommandRunner lsof child pid is tracked as own probe and does not poison sibling sweep", async () => {
      const pidFile = path.join(dir, "slow-lsof.pid");
      const readyFile = path.join(dir, "slow-lsof.ready");
      stub(
        "lsof",
        [
          `echo "$$" > "${pidFile}"`,
          `printf 'ready' > "${readyFile}"`,
          `/bin/sleep 0.35`,
          `printf 'p400\\nfcwd\\nn/Users/jima\\n'`,
        ].join("\n"),
      );
      stub("ps", `printf '400\\n'`);

      const runner = systemCommandRunner(dir, 5_000);
      const siblingRun = runner("lsof", ["-a", "-u", "501", "-d", "cwd", "-Fpn"]);
      // Wait until the real child process is live and has written its PID.
      const bound = waitBound(2_000);
      while (!existsSync(readyFile)) {
        if (bound.expired()) throw waitTimedOut("slow lsof stub never wrote readyFile", bound);
        await new Promise((r) => setTimeout(r, 10));
      }
      const siblingPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(siblingPid).toBeGreaterThan(0);

      // Build a second sweep adapter using nodeLsofCwdsIo's live ownProbePids (via spread) while its own
      // ps/lsof fixture sees `siblingPid` running under process.pid (the daemon) with no cwd in lsof.
      const baseIo = nodeLsofCwdsIo(() => new Set([process.pid]));
      expect(baseIo.ownProbePids?.().has(siblingPid)).toBe(true);
      const psSnapshot = [
        "    1     0     0 Ss   /sbin/launchd",
        `  400     1   501 Ss   /bin/zsh`,
        `${String(process.pid).padStart(5)}     1   501 Ss   /usr/local/bin/node`,
        `${String(siblingPid).padStart(5)} ${String(process.pid).padStart(5)}   501 R    /usr/sbin/lsof`,
      ].join("\n") + "\n";
      const psQueue = [
        ok(`  400\n${String(siblingPid)}\n`),
        ok(`  400\n${String(siblingPid)}\n`),
        ok(`  400\n${String(siblingPid)}\n`),
        ok(psSnapshot),
      ];
      const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
      const sweepAIo: LsofCwdsIo = {
        ...baseIo,
        platform: "darwin",
        uid: 501,
        details: undefined,
        run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
      };

      const resA = await darwinLsofCwds(sweepAIo)();
      await siblingRun;
      expect(resA).toEqual({ ok: true, cwds: ["/Users/jima"] });
      // After the sibling probe exits, its PID is removed from activeDarwinProbePids.
      expect(baseIo.ownProbePids?.().has(siblingPid)).toBe(false);
    });
  });

  it("fail-closed controls on ownProbePids and snapshotProvesUidPresent: rejects non-probe commands, root pids, and Linux EACCES", () => {
    const fakeNodes = new Map([
      [1, { pid: 1, ppid: 0, uid: 0, state: "Ss", command: "launchd" }],
      [100, { pid: 100, ppid: 1, uid: 501, state: "Ss", command: "node" }],
      [23789, { pid: 23789, ppid: 100, uid: 501, state: "S+", command: "claude" }],
      [23790, { pid: 23790, ppid: 100, uid: 501, state: "R", command: "lsof" }],
      [23791, { pid: 23791, ppid: 100, uid: 501, state: "R", command: "ps" }],
    ]);
    // PID reuse / spoofing: pid in ownProbePids but command is claude -> MUST fail closed
    expect(classifyUnreadableCwdProcess({
      pid: 23789,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      ownProbePids: new Set([23789]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("unclassified");

    // openrigRootPids takes precedence even if pid appears in ownProbePids
    expect(classifyUnreadableCwdProcess({
      pid: 23790,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([100, 23790]),
      ownProbePids: new Set([23790]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("unclassified");

    // Active lsof/ps child of daemon pid IS classified as own_probe_process
    expect(classifyUnreadableCwdProcess({
      pid: 23790,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      ownProbePids: new Set([23790]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("own_probe_process");
    expect(classifyUnreadableCwdProcess({
      pid: 23791,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      ownProbePids: new Set([23791]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("own_probe_process");

    // F2 negative control: a live lsof or ps child of the daemon (ppid in openrigRootPids) whose pid
    // is NOT in ownProbePids MUST classify as unclassified (fail closed) — never inferred from parent alone.
    expect(classifyUnreadableCwdProcess({
      pid: 23790,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      ownProbePids: new Set([99999]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("unclassified");
    expect(classifyUnreadableCwdProcess({
      pid: 23791,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      ownProbePids: new Set([99999]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("unclassified");
    expect(classifyUnreadableCwdProcess({
      pid: 23790,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("unclassified");

    // Linux EACCES ignores both snapshotProvesUidPresent and ownProbePids
    expect(classifyUnreadableCwdProcess({
      pid: 23790,
      cause: { kind: "permission_denied" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      ownProbePids: new Set([23790]),
      snapshotProvesUidPresent: true,
      readNode: (p) => fakeNodes.get(p) ?? null,
    }).kind).toBe("unclassified");
    expect(classifyUnreadableCwdProcess({
      pid: 99998,
      cause: { kind: "permission_denied" },
      currentUid: 501,
      openrigRootPids: new Set([100]),
      snapshotProvesUidPresent: true,
      readNode: () => null,
    }).kind).toBe("unclassified");

    // BSD zombie state modifiers A and V accepted; non-Z states still rejected
    expect(isZombieProcessState("ZV")).toBe(true);
    expect(isZombieProcessState("ZA")).toBe(true);
    expect(isZombieProcessState("EV")).toBe(false);
    expect(isZombieProcessState("SA")).toBe(false);
  });

  it("hardening RED at a9c5080ba: unrelated macOS ps -A row with empty comm= does not poison zombie classification, while empty-comm live target still fails closed", async () => {
    const snapshotWithEmptyUnrelated = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1   501 Ss   /bin/zsh",
      "99998     1     0 E",
      "99999     1     0 E    ",
      "23789   400   501 Z    <defunct>",
    ].join("\n") + "\n";
    const parsed = parsePsProcessTable(snapshotWithEmptyUnrelated);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.nodes.get(99998)).toEqual({ pid: 99998, ppid: 1, uid: 0, state: "E", command: "" });
      expect(parsed.nodes.get(99999)).toEqual({ pid: 99999, ppid: 1, uid: 0, state: "E", command: "" });
      expect(parsed.nodes.get(23789)?.state).toBe("Z");
    }

    const psQueue = [ok("  400\n23789\n"), ok("  400\n23789\n"), ok("  400\n23789\n"), ok(snapshotWithEmptyUnrelated)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    expect(await darwinLsofCwds(io)()).toEqual({ ok: true, cwds: ["/Users/jima"] });

    // Negative control: a live non-zombie process of this uid with empty comm= STILL fails closed!
    const snapshotEmptyTarget = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1   501 Ss   /bin/zsh",
      "23789     1   501 S    ",
    ].join("\n") + "\n";
    const psQueue2 = [ok("  400\n23789\n"), ok("  400\n23789\n"), ok("  400\n23789\n"), ok(snapshotEmptyTarget)];
    const lsofQueue2 = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io2: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue2.shift() ?? ok("")) : (lsofQueue2.shift() ?? ok(""))),
    };
    const res2 = await darwinLsofCwds(io2)();
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.reason).toContain("pid 23789");
  });

  it("diagnostic honesty RED at a9c5080ba: genuine unclassified live process fails closed AND names read-only state/comm/reason (never args or env)", async () => {
    const psSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1   501 Ss   /bin/zsh",
      "23789   400   501 S+   /usr/local/bin/claude",
    ].join("\n") + "\n";
    const psQueue = [ok("  400\n23789\n"), ok("  400\n23789\n"), ok("  400\n23789\n"), ok(psSnapshot)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const res = await darwinLsofCwds(io)();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("lsof gave no cwd for 1 running process(es) of this uid (pid 23789)");
      expect(res.reason).toContain("state=S+");
      expect(res.reason).toContain("comm=claude");
    }
  });

  it("F2 end-to-end negative control: live lsof/ps child under daemon pid NOT in ownProbePids fails closed through darwinLsofCwds", async () => {
    const psSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1   501 Ss   /bin/zsh",
      `${String(process.pid).padStart(5)}     1   501 Ss   /usr/local/bin/node`,
      `23790 ${String(process.pid).padStart(5)}   501 R    /usr/sbin/lsof`,
      `23791 ${String(process.pid).padStart(5)}   501 R    /bin/ps`,
    ].join("\n") + "\n";
    const psQueue = [ok("  400\n23790\n23791\n"), ok("  400\n23790\n23791\n"), ok("  400\n23790\n23791\n"), ok(psSnapshot)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      ownProbePids: () => new Set([88888]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const res = await darwinLsofCwds(io)();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("pid 23790, 23791");
    }
  });

  it("zuo4.1 RED at ccc7c19e8: macOS header-less ps -A table with uid -2 (nobody) row parses cleanly and unblocks stu sweep", async () => {
    const stuSnapshotWithNobody = [
      "    1     0     0 Ss   /sbin/launchd",
      "  128     1    -2 Ss   /usr/libexec/some-nobody-daemon",
      "  400     1   501 Ss   /bin/zsh",
      "15369   400   501 Z    <defunct>",
    ].join("\n") + "\n";

    const parsed = parsePsProcessTable(stuSnapshotWithNobody);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.nodes.get(128)).toEqual({
      pid: 128,
      ppid: 1,
      uid: -2,
      state: "Ss",
      command: "some-nobody-daemon",
    });
    expect(parsed.nodes.get(15369)).toEqual({
      pid: 15369,
      ppid: 400,
      uid: 501,
      state: "Z",
      command: "<defunct>",
    });

    const psQueue = [ok("  400\n15369\n"), ok("  400\n15369\n"), ok("  400\n15369\n"), ok(stuSnapshotWithNobody)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    expect(await darwinLsofCwds(io)()).toEqual({ ok: true, cwds: ["/Users/jima"] });
  });

  it("zuo4.1 fail-closed invariant: whole table still fails closed on any malformed row (including seat-uid rows) even alongside a valid uid -2 row", async () => {
    const malformedCases = [
      // Malformed seat-uid row (missing state)
      "    1     0     0 Ss   /sbin/launchd\n  128     1    -2 Ss   /usr/libexec/nobody-daemon\n15369   400   501\n",
      // Non-numeric uid on seat row
      "    1     0     0 Ss   /sbin/launchd\n  128     1    -2 Ss   /usr/libexec/nobody-daemon\n15369   400  501a Z    <defunct>\n",
      // Double-minus uid
      "    1     0     0 Ss   /sbin/launchd\n  128     1   --2 Ss   /usr/libexec/nobody-daemon\n",
      // Lone minus uid
      "    1     0     0 Ss   /sbin/launchd\n  128     1     - Ss   /usr/libexec/nobody-daemon\n",
      // Negative pid still rejected
      "    1     0     0 Ss   /sbin/launchd\n -128     1    -2 Ss   /usr/libexec/nobody-daemon\n",
      // Negative ppid still rejected
      "    1     0     0 Ss   /sbin/launchd\n  128    -1    -2 Ss   /usr/libexec/nobody-daemon\n",
      // Overflow non-safe-integer uid still rejected
      "    1     0     0 Ss   /sbin/launchd\n  128     1 -9999999999999999999999 Ss /usr/libexec/nobody-daemon\n",
    ];
    for (const snapshot of malformedCases) {
      expect(parsePsProcessTable(snapshot).ok).toBe(false);
    }

    // End-to-end darwinLsofCwds fails closed when a seat-uid row is malformed alongside a valid uid -2 row
    const badSeatSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  128     1    -2 Ss   /usr/libexec/nobody-daemon",
      "  400     1   501 Ss   /bin/zsh",
      "15369   400   501",
    ].join("\n") + "\n";
    const psQueue = [ok("  400\n15369\n"), ok("  400\n15369\n"), ok("  400\n15369\n"), ok(badSeatSnapshot)];
    const lsofQueue = [ok("p400\nfcwd\nn/Users/jima\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 501,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const res = await darwinLsofCwds(io)();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("ps process table line 4 is malformed");
  });

  it("zuo4.1 negative-uid safety: a negative uid row can never equal the seat uid and negative currentUid fails closed in domain and adapter", async () => {
    const nodes = new Map([
      [1, { pid: 1, ppid: 0, uid: 0, state: "Ss", command: "launchd" }],
      [128, { pid: 128, ppid: 1, uid: -2, state: "Z", command: "<defunct>" }],
      [129, { pid: 129, ppid: 1, uid: -1, state: "Z", command: "<defunct>" }],
      [130, { pid: 130, ppid: 1, uid: -2, state: "R", command: "lsof" }],
    ]);

    // Negative currentUid fails closed even if target uid matches -2 or -1
    expect(classifyUnreadableCwdProcess({
      pid: 128,
      cause: { kind: "no_cwd_reported" },
      currentUid: -2,
      openrigRootPids: new Set(),
      readNode: (p) => nodes.get(p) ?? null,
    }).kind).toBe("unclassified");

    expect(classifyUnreadableCwdProcess({
      pid: 129,
      cause: { kind: "no_cwd_reported" },
      currentUid: -1,
      openrigRootPids: new Set(),
      readNode: (p) => nodes.get(p) ?? null,
    }).kind).toBe("unclassified");

    // Seat uid 501 never matches uid -2 for zombie or own-probe classification
    expect(classifyUnreadableCwdProcess({
      pid: 128,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set(),
      readNode: (p) => nodes.get(p) ?? null,
    }).kind).not.toBe("exited_zombie_process");

    expect(classifyUnreadableCwdProcess({
      pid: 130,
      cause: { kind: "no_cwd_reported" },
      currentUid: 501,
      openrigRootPids: new Set(),
      ownProbePids: new Set([130]),
      readNode: (p) => nodes.get(p) ?? null,
    }).kind).not.toBe("own_probe_process");

    // Adapter rejects negative io.uid fail-closed before calling ps/lsof
    let runCalls = 0;
    const res = await darwinLsofCwds({
      platform: "darwin",
      uid: -1,
      run: () => {
        runCalls += 1;
        return Promise.resolve(ok(""));
      },
    })();
    expect(res.ok).toBe(false);
    expect(runCalls).toBe(0);
  });

  it("zuo4.1 nit 1: -0 uid fails the whole table closed (and root daemon uid 0 refuses a -0 zombie row)", async () => {
    const negZeroSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1     0 Ss   /bin/zsh",
      "15369   400    -0 Z    <defunct>",
    ].join("\n") + "\n";
    expect(parsePsProcessTable(negZeroSnapshot).ok).toBe(false);

    const psQueue = [ok("  400\n15369\n"), ok("  400\n15369\n"), ok("  400\n15369\n"), ok(negZeroSnapshot)];
    const lsofQueue = [ok("p400\nfcwd\nn/var/root\n"), ok("", 1)];
    const io: LsofCwdsIo = {
      platform: "darwin",
      uid: 0,
      openrigRootPids: () => new Set([process.pid]),
      run: (cmd) => Promise.resolve(cmd === "ps" ? (psQueue.shift() ?? ok("")) : (lsofQueue.shift() ?? ok(""))),
    };
    const res = await darwinLsofCwds(io)();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("ps process table line 3 is malformed");
  });

  it("zuo4.1 nit 1: -02 uid (negative leading zero) fails the whole table closed", () => {
    const negLeadingZeroSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  128     1   -02 Ss   /usr/libexec/nobody-daemon",
      "  400     1   501 Ss   /bin/zsh",
    ].join("\n") + "\n";
    expect(parsePsProcessTable(negLeadingZeroSnapshot).ok).toBe(false);
  });

  it("zuo4.1 nit 2: leading + uid fails the whole table closed", () => {
    const plusUidSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1  +501 Ss   /bin/zsh",
    ].join("\n") + "\n";
    const plusZeroSnapshot = [
      "    1     0     0 Ss   /sbin/launchd",
      "  400     1    +0 Ss   /bin/zsh",
    ].join("\n") + "\n";
    expect(parsePsProcessTable(plusUidSnapshot).ok).toBe(false);
    expect(parsePsProcessTable(plusZeroSnapshot).ok).toBe(false);
  });
});
