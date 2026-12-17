// workspaces-o2ic U2: the Linux adapter of the worktree sweep's process-cwd port (src/adapters/linux-proc-cwds.ts): only this uid's processes, a
// process that vanishes mid-scan skipped, a deleted cwd dropped, and off Linux an "unsupported" answer the sweep reports, never an empty table.
import { describe, expect, it } from "vitest";
import { linuxProcCwds, type ProcCwdsIo } from "../src/adapters/linux-proc-cwds.js";
import { must } from "./helpers/must.js";

function io(over: Partial<ProcCwdsIo> = {}): ProcCwdsIo {
  const owners: Record<string, number> = { "1": 0, "10": 1000, "11": 1000, "12": 1000 };
  const cwds: Record<string, string> = { "1": "/", "10": "/r/.rig-worktrees/a", "12": "/r/.rig-worktrees/b (deleted)" };
  return {
    platform: "linux", uid: 1000,
    listPids: () => Promise.resolve(Object.keys(owners)),
    ownerUid: (pid) => Promise.resolve(must(owners[pid])),
    cwdOf: (pid) => { const c = cwds[pid]; return c === undefined ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) : Promise.resolve(c); },
    ...over,
  };
}

describe("linux proc cwds", () => {
  it.each(["EACCES", "EPERM", "EIO"])("reports %s reading a same-user cwd", async (code) => {
    const result = await linuxProcCwds(io({ cwdOf: () => Promise.reject(Object.assign(new Error(code), { code })) }))();
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(code);
  });
  it("reports an unreadable owner and skips only a process that vanished", async () => {
    const denied = await linuxProcCwds(io({ ownerUid: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })) }))();
    expect(denied.ok).toBe(false);
    const gone = await linuxProcCwds(io({ ownerUid: () => Promise.reject(Object.assign(new Error("ESRCH"), { code: "ESRCH" })) }))();
    expect(gone).toEqual({ ok: true, cwds: [] });
  });
  it("keeps readable process records beside an incomplete survey", async () => {
    const out = await linuxProcCwds(io({
      details: () => Promise.resolve(new Map([[10, { pid: 10, ppid: 3, startedAt: "time", command: "sleep" }]])),
      cwdOf: (pid) => pid === "10" ? Promise.resolve("/r/.rig-worktrees/a") : Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })),
    }))();
    expect(out.ok).toBe(false);
    expect(out.cwds).toContain("/r/.rig-worktrees/a");
    expect(out.processes).toContainEqual({ pid: 10, ppid: 3, startedAt: "time", command: "sleep", cwd: "/r/.rig-worktrees/a" });
  });
  it("joins identities only for this uid and preserves a PID when details are unavailable", async () => {
    const out = await linuxProcCwds(io({ details: () => Promise.resolve(new Map([
      [1, { pid: 1, ppid: 0, startedAt: "time", command: "other user" }],
      [10, { pid: 10, ppid: 3, startedAt: "time", command: "sleep 60" }],
    ])) }))();
    expect(out).toEqual({ ok: true, cwds: ["/r/.rig-worktrees/a"], processes: [{ pid: 10, ppid: 3, startedAt: "time", command: "sleep 60", cwd: "/r/.rig-worktrees/a" }] });
    const missing = await linuxProcCwds(io({ details: () => Promise.resolve(new Map()) }))();
    expect(missing.ok && missing.processes?.[0]).toMatchObject({ pid: 10, startedAt: "unavailable", command: "unavailable" });
  });
  it("lists this uid's cwds; another uid's, a vanished process and a deleted cwd are left out", async () => {
    expect(await linuxProcCwds(io())()).toEqual({ ok: true, cwds: ["/r/.rig-worktrees/a"] });
  });

  it("off Linux it answers unsupported, never an empty table", async () => {
    expect(await linuxProcCwds(io({ platform: "darwin" }))()).toEqual({ ok: false, reason: "process cwds are read from /proc on Linux only; darwin is unsupported" });
  });

  it("an unlistable /proc is a named failure", async () => {
    expect(await linuxProcCwds(io({ listPids: () => Promise.reject(new Error("EACCES")) }))()).toEqual({ ok: false, reason: "/proc could not be listed: EACCES" });
  });

  it.skipIf(process.platform !== "linux")("on Linux (skipped elsewhere: /proc is Linux's) the real reader finds this process's own cwd", async () => {
    const out = await linuxProcCwds()();
    expect(out.cwds).toContain(process.cwd());
    if (!out.ok) expect(out.reason).toContain("could not be inspected");
  });
});
