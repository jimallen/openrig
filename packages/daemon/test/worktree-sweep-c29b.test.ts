// workspaces-c29b: an EACCES reading `/proc/<pid>/cwd` of a process provably not an OpenRig seat or its child
// (proven via uid, unbroken process-tree ancestry to PID 1, closed non-seat system-daemon set, and the seat/daemon PID registry)
// no longer marks unrelated trees UNREADABLE; any process it cannot classify keeps the fail-closed result.
import { describe, expect, it } from "vitest";
import { linuxProcCwds, type ProcCwdsIo } from "../src/adapters/linux-proc-cwds.js";
import { classifyUnreadableCwdProcess, parseLinuxProcStat } from "../src/domain/worktree/worktree-process-classification.js";
import { classifyWorktree, type SweepRepo, type WorktreeFacts } from "../src/domain/worktree-sweep.js";

interface FakeProc {
  uid: number;
  ppid: number;
  comm: string;
  cwd?: string;
  cwdErrorCode?: string;
  statUnreadable?: boolean;
}

function fakeStat(pid: number, comm: string, ppid: number): string {
  return `${String(pid)} (${comm}) S ${String(ppid)} ${String(ppid)} ${String(ppid)} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0`;
}

function makeIo(
  table: Record<number, FakeProc>,
  openrigRootPids: ReadonlySet<number> = new Set([500, 600]),
  extra: Partial<ProcCwdsIo> = {},
): ProcCwdsIo {
  return {
    platform: "linux",
    uid: 1000,
    listPids: () => Promise.resolve(Object.keys(table)),
    ownerUid: (pid) => {
      const entry = table[Number(pid)];
      if (!entry) return Promise.reject(Object.assign(new Error("ESRCH"), { code: "ESRCH" }));
      return Promise.resolve(entry.uid);
    },
    cwdOf: (pid) => {
      const entry = table[Number(pid)];
      if (!entry) return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      if (entry.cwdErrorCode) {
        return Promise.reject(Object.assign(new Error(`${entry.cwdErrorCode}: readlink '/proc/${pid}/cwd'`), { code: entry.cwdErrorCode }));
      }
      return Promise.resolve(entry.cwd ?? "/");
    },
    statOf: (pid) => {
      const entry = table[Number(pid)];
      if (!entry) return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      if (entry.statUnreadable) return Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));
      return Promise.resolve(fakeStat(Number(pid), entry.comm, entry.ppid));
    },
    openrigRootPids: () => openrigRootPids,
    ...extra,
  };
}

describe("workspaces-c29b: EACCES on provably unrelated system processes vs fail-closed unclassified processes", () => {
  const repo: SweepRepo = { commonDir: "/r/.git", mainWorktree: "/r", mergeTarget: "origin/main" };
  const stoppedTree: WorktreeFacts = {
    path: "/r/.rig-worktrees/cos-release7",
    prunable: false,
    locked: false,
    branch: "cos-release7",
    head: "abc",
    dirtyEntries: 0,
    ownerMarker: "session=exec-cos@openrig\n",
    factError: null,
  };
  const live = { sessions: new Set<string>(), nodeIds: new Set<string>() };

  it("ignores EACCES on provably unrelated OS login/session daemons (sshd under root sshd, systemd --user, (sd-pam), ssh-agent under gnome-keyring-d) so unrelated trees stay OWNER_STOPPED", async () => {
    const io = makeIo({
      1: { uid: 0, ppid: 0, comm: "systemd" },
      89010: { uid: 0, ppid: 1, comm: "sshd" },
      1066200: { uid: 0, ppid: 89010, comm: "sshd" },
      // Sparky c29b exact case: jima-owned sshd session spawned by root sshd
      1066223: { uid: 1000, ppid: 1066200, comm: "sshd", cwdErrorCode: "EACCES" },
      // Standard Linux user-session non-dumpable daemons
      2873: { uid: 1000, ppid: 1, comm: "systemd", cwdErrorCode: "EACCES" },
      2996: { uid: 1000, ppid: 2873, comm: "(sd-pam)", cwdErrorCode: "EACCES" },
      23684: { uid: 1000, ppid: 2873, comm: "gnome-keyring-d", cwd: "/" },
      107878: { uid: 1000, ppid: 23684, comm: "ssh-agent", cwdErrorCode: "EACCES" },
      // Readable OpenRig seat process working in another tree
      600: { uid: 1000, ppid: 1, comm: "claude", cwd: "/r/.rig-worktrees/other-live" },
    });

    const result = await linuxProcCwds(io)();
    expect(result.ok).toBe(true);
    expect([...(result.cwds ?? [])].sort()).toEqual(["/", "/r/.rig-worktrees/other-live"]);
    expect(classifyWorktree(stoppedTree, repo, live, result).cls).toBe("OWNER_STOPPED");
  });

  it("FAILS CLOSED (marks unrelated trees UNREADABLE) when EACCES hits a seat/daemon root PID, a descendant of a seat/tmux/bash, an orphaned non-system process, broken ancestry, cycle, or non-EACCES errno", async () => {
    const failClosedCases: [string, ProcCwdsIo][] = [
      [
        "process is itself in openrigRootPids (even if comm looks like sshd)",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          1066200: { uid: 0, ppid: 1, comm: "sshd" },
          600: { uid: 1000, ppid: 1066200, comm: "sshd", cwdErrorCode: "EACCES" },
        }, new Set([500, 600])),
      ],
      [
        "ssh-agent spawned inside an OpenRig seat / tmux / bash",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          300: { uid: 1000, ppid: 1, comm: "tmux: server", cwd: "/" },
          600: { uid: 1000, ppid: 300, comm: "bash", cwd: "/r/.rig-worktrees/other-tree" },
          601: { uid: 1000, ppid: 600, comm: "ssh-agent", cwdErrorCode: "EACCES" },
        }),
      ],
      [
        "orphaned non-system worker reparented directly to PID 1",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          9001: { uid: 1000, ppid: 1, comm: "node", cwdErrorCode: "EACCES" },
        }),
      ],
      [
        "unknown binary under systemd --user",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          2873: { uid: 1000, ppid: 1, comm: "systemd", cwd: "/" },
          9002: { uid: 1000, ppid: 2873, comm: "custom-worker", cwdErrorCode: "EACCES" },
        }),
      ],
      [
        "broken ancestry (missing parent PID in /proc)",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          1066223: { uid: 1000, ppid: 999999, comm: "sshd", cwdErrorCode: "EACCES" },
        }),
      ],
      [
        "unreadable /proc/<pid>/stat",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          1066200: { uid: 0, ppid: 1, comm: "sshd" },
          1066223: { uid: 1000, ppid: 1066200, comm: "sshd", cwdErrorCode: "EACCES", statUnreadable: true },
        }),
      ],
      [
        "cycle in ppid chain",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          700: { uid: 1000, ppid: 701, comm: "sshd", cwdErrorCode: "EACCES" },
          701: { uid: 1000, ppid: 700, comm: "sshd", cwd: "/" },
        }),
      ],
      [
        "non-EACCES errno (EIO) even on sshd",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          1066200: { uid: 0, ppid: 1, comm: "sshd" },
          1066223: { uid: 1000, ppid: 1066200, comm: "sshd", cwdErrorCode: "EIO" },
        }),
      ],
      [
        "listed leaf under same-uid non-listed ancestor outside openrigRootPids (K4 pin)",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          8050: { uid: 1000, ppid: 1, comm: "cron-helper", cwd: "/" },
          8100: { uid: 1000, ppid: 8050, comm: "gpg-agent", cwdErrorCode: "EACCES" },
        }, new Set([500])),
      ],
      [
        "ancestry chain ending at ppid 0 short of PID 1 (K8 pin, e.g. PID namespace init)",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          50: { uid: 0, ppid: 0, comm: "systemd" },
          200: { uid: 1000, ppid: 50, comm: "sshd", cwdErrorCode: "EACCES" },
        }, new Set([500])),
      ],
      [
        "openrigRootPids registry reader throws",
        makeIo({
          1: { uid: 0, ppid: 0, comm: "systemd" },
          1066200: { uid: 0, ppid: 1, comm: "sshd" },
          1066223: { uid: 1000, ppid: 1066200, comm: "sshd", cwdErrorCode: "EACCES" },
        }, new Set([500]), {
          openrigRootPids: () => Promise.reject(new Error("seat registry unavailable")),
        }),
      ],
    ];

    for (const [label, io] of failClosedCases) {
      const result = await linuxProcCwds(io)();
      expect(result.ok, label).toBe(false);
      expect(classifyWorktree(stoppedTree, repo, live, result).cls, label).toBe("UNREADABLE");
    }
  });

  it("pure domain helpers: parseLinuxProcStat handles nested parens/spaces and classifyUnreadableCwdProcess rejects non-EACCES directly", () => {
    expect(parseLinuxProcStat("2996 ((sd-pam)) S 2873 2873 2873 0")).toEqual({ pid: 2996, comm: "(sd-pam)", ppid: 2873 });
    expect(parseLinuxProcStat("42 (Web Content) S 10 10 10 0")).toEqual({ pid: 42, comm: "Web Content", ppid: 10 });
    expect(parseLinuxProcStat("malformed")).toBeNull();

    const nodes = new Map([
      [1, { pid: 1, ppid: 0, uid: 0, command: "systemd" }],
      [1066200, { pid: 1066200, ppid: 1, uid: 0, command: "sshd" }],
      [1066223, { pid: 1066223, ppid: 1066200, uid: 1000, command: "sshd" }],
    ]);
    expect(classifyUnreadableCwdProcess({
      pid: 1066223,
      cause: { kind: "unrecognised", detail: "EIO" },
      currentUid: 1000,
      openrigRootPids: new Set([500]),
      readNode: (p) => nodes.get(p) ?? null,
    }).kind).toBe("unclassified");
    expect(classifyUnreadableCwdProcess({
      pid: 1066223,
      cause: { kind: "permission_denied" },
      currentUid: 1000,
      openrigRootPids: new Set([500]),
      readNode: (p) => nodes.get(p) ?? null,
    }).kind).toBe("unrelated_system_process");
  });

  // workspaces-31yzx, review-372 F1: the shape of a Linux host, as a fake table. The real reader is checked on its own cwd in linux-proc-cwds.test.ts.
  it("on a Linux host with same-uid sshd/systemd/ssh-agent EACCES processes it excuses them all, and a live Codex beside them is the only one it lacks", async () => {
    const host: Record<number, FakeProc> = {
      1: { uid: 0, ppid: 0, comm: "systemd" },
      89010: { uid: 0, ppid: 1, comm: "sshd" },
      1066200: { uid: 0, ppid: 89010, comm: "sshd" },
      1066223: { uid: 1000, ppid: 1066200, comm: "sshd", cwdErrorCode: "EACCES" },
      2873: { uid: 1000, ppid: 1, comm: "systemd", cwdErrorCode: "EACCES" },
      23684: { uid: 1000, ppid: 2873, comm: "gnome-keyring-d", cwd: "/" },
      107878: { uid: 1000, ppid: 23684, comm: "ssh-agent", cwdErrorCode: "EACCES" },
      500: { uid: 1000, ppid: 2873, comm: "node", cwd: "/r/.workspaces/a" },
    };
    expect(await linuxProcCwds(makeIo(host))()).toEqual({ ok: true, cwds: ["/r/.workspaces/a", "/"] });

    const withCodex = await linuxProcCwds(makeIo({ ...host, 2046014: { uid: 1000, ppid: 500, comm: "codex", cwdErrorCode: "EACCES" } }))();
    expect(withCodex).toMatchObject({ ok: false, cwds: ["/r/.workspaces/a", "/"], unplaced: [{ pid: 2046014, command: "codex" }] });
    expect(withCodex).toHaveProperty("unplaced.length", 1);
  });

});
