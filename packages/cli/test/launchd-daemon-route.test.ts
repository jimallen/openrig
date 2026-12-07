import { describe, expect, it, vi } from "vitest";
import {
  createLaunchdStartRoute,
  LAUNCHD_STARTUP_CEILING_MS,
  launchdDaemonLabel,
  parseLaunchdDaemonJob,
  waitForLaunchdDaemon,
  type LaunchdDaemonJob,
} from "../src/launchd-daemon-route.js";
import type { DaemonState } from "../src/daemon-lifecycle.js";

const home = "/private/openrig-a";
const state: DaemonState = { pid: 123, port: 7433, host: "127.0.0.1", db: "/private/openrig-a/db.sqlite", startedAt: "2026-11-28T00:00:00.000Z" };
const options = { port: 7433, host: "127.0.0.1", db: "/private/openrig-a/db.sqlite", skipKernelBoot: true };
function fixture() {
  return {
    platform: "darwin", home, isLoaded: vi.fn<(label: string) => Promise<boolean>>(() => Promise.resolve(true)),
    readJob: vi.fn(() => Promise.resolve({ schema: "openrig.launchd-supervisor/v1" as const, home, options })),
    reserve: vi.fn(() => ({ release: vi.fn() })),
    ensureNotRunning: vi.fn(() => Promise.resolve()),
    kickstart: vi.fn<(label: string) => Promise<number>>(() => Promise.resolve(234)),
    waitForDaemon: vi.fn<(supervisorPid: number, job: unknown) => Promise<DaemonState>>(() => Promise.resolve(state)),
    announce: vi.fn(),
  };
}

describe("launchd daemon start routing", () => {
  it("rejects malformed job configuration before it can be used", () => {
    expect(() => parseLaunchdDaemonJob("{}", home)).toThrow(/configuration/i);
    expect(() => parseLaunchdDaemonJob(JSON.stringify({ schema: "openrig.launchd-supervisor/v1", home, options: { port: 7433, db: "relative", skipKernelBoot: true } }), home)).toThrow(/configuration/i);
    expect(() => parseLaunchdDaemonJob(JSON.stringify({ schema: "openrig.launchd-supervisor/v1", home: "/another", options }), home)).toThrow(/home/i);
  });
  it("does not probe launchd on another platform", async () => {
    const f = { ...fixture(), platform: "linux" };
    await expect(createLaunchdStartRoute(f)(options)).resolves.toBeNull();
    expect(f.isLoaded).not.toHaveBeenCalled();
  });
  it("keeps detached startup when the instance job is absent", async () => {
    const f = fixture(); f.isLoaded.mockResolvedValue(false);
    await expect(createLaunchdStartRoute(f)(options)).resolves.toBeNull();
    expect(f.isLoaded).toHaveBeenCalledWith(launchdDaemonLabel(home));
    expect(f.kickstart).not.toHaveBeenCalled();
  });
  it("does not announce a detached start when the expected job vanished", async () => {
    const f = fixture(); f.isLoaded.mockResolvedValue(false);
    await expect(createLaunchdStartRoute(f)({ ...options, requireSupervisor: true })).resolves.toBeNull();
    expect(f.announce).not.toHaveBeenCalled();
  });
  it("kicks the loaded job and returns its verified daemon", async () => {
    const f = fixture();
    await expect(createLaunchdStartRoute(f)(options)).resolves.toEqual(state);
    expect(f.kickstart).toHaveBeenCalledWith(launchdDaemonLabel(home));
    expect(f.waitForDaemon).toHaveBeenCalledWith(234, await f.readJob());
    expect(f.announce).toHaveBeenCalledWith("launchd");
  });
  it.each([['port', 8001], ['host', '127.0.0.2'], ['db', '/elsewhere'], ['skipKernelBoot', false]] as const)("refuses incompatible %s before kickstart", async (field, value) => {
    const f = fixture();
    await expect(createLaunchdStartRoute(f)({ ...options, supervisorOverrides: { [field]: value } })).rejects.toThrow(new RegExp(field === "skipKernelBoot" ? "--no-kernel" : `--${field}`));
    expect(f.kickstart).not.toHaveBeenCalled();
  });
  it("does not treat command defaults as one-shot overrides", async () => {
    const f = fixture();
    await expect(createLaunchdStartRoute(f)({ port: 9999, db: "/default", skipKernelBoot: false, supervisorOverrides: {} })).resolves.toEqual(state);
    expect(f.kickstart).toHaveBeenCalledOnce();
  });
  it("starts the job for flagless auto-start even when resolved defaults differ", async () => {
    const f = fixture();
    await expect(createLaunchdStartRoute(f)({ port: 9999, host: "192.0.2.1", db: "/different-default" })).resolves.toEqual(state);
    expect(f.kickstart).toHaveBeenCalledOnce();
  });
  it("releases the startup reservation after failure", async () => {
    const f = fixture();
    const release = vi.fn();
    f.reserve.mockReturnValue({ release });
    f.kickstart.mockRejectedValue(new Error("kickstart failed"));
    await expect(createLaunchdStartRoute(f)(options)).rejects.toThrow("kickstart failed");
    expect(release).toHaveBeenCalledOnce();
  });
  it("does not fall back to detached startup when a loaded job cannot be read", async () => {
    const f = fixture(); f.readJob.mockRejectedValue(new Error("job configuration unreadable"));
    await expect(createLaunchdStartRoute(f)(options)).rejects.toThrow("job configuration unreadable");
    expect(f.kickstart).not.toHaveBeenCalled();
  });
});

describe("waitForLaunchdDaemon invariants (workspaces-3ctl)", () => {
  const job: LaunchdDaemonJob = { schema: "openrig.launchd-supervisor/v1", home, options };

  it("clamps probe timeout to remaining ceiling and rejects late health returned at or after deadline", async () => {
    let now = 0;
    let ready = false;
    const seenTimeouts: number[] = [];
    await expect(
      waitForLaunchdDaemon(234, job, {
        readState: () => (ready ? state : null),
        isAlive: () => true,
        descendsFrom: () => true,
        probeHealth: (_candidate, timeoutMs) => {
          seenTimeouts.push(timeoutMs);
          now += 400;
          return Promise.resolve(true);
        },
        now: () => now,
        sleep: () => {
          now = LAUNCHD_STARTUP_CEILING_MS - 400;
          ready = true;
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow(/within 210s.*still alive/);
    expect(seenTimeouts).toEqual([400]);
  });

  it("refuses to accept a daemon whose supervisor exits mid-probe", async () => {
    let now = 0;
    let supervisorAlive = true;
    await expect(
      waitForLaunchdDaemon(234, job, {
        readState: () => state,
        isAlive: (pid) => (pid === 234 ? supervisorAlive : true),
        descendsFrom: () => true,
        probeHealth: () => {
          supervisorAlive = false;
          return Promise.resolve(true);
        },
        now: () => now,
        sleep: (ms) => {
          now += ms;
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow(/supervisor pid 234 exited before publishing a healthy daemon/);
  });

  it("refuses to accept a daemon that dies mid-probe even while supervisor is still alive", async () => {
    let now = 0;
    let daemonAlive = true;
    let supervisorAlive = true;
    await expect(
      waitForLaunchdDaemon(234, job, {
        readState: () => state,
        isAlive: (pid) => (pid === state.pid ? daemonAlive : supervisorAlive),
        descendsFrom: () => true,
        probeHealth: () => {
          daemonAlive = false;
          return Promise.resolve(true);
        },
        now: () => now,
        sleep: (ms) => {
          now += ms;
          supervisorAlive = false;
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow(/supervisor pid 234 exited/);
  });

  const mismatches: ReadonlyArray<readonly [string, DaemonState]> = [
    ["port", { ...state, port: 9999 }],
    ["db", { ...state, db: "/private/other.sqlite" }],
    ["host", { ...state, host: "127.0.0.2" }],
  ];
  it.each(mismatches)("never probes a state whose %s disagrees with the launchd job", async (_field, wrongState) => {
    let now = 0;
    let supervisorAlive = true;
    const probeHealth = vi.fn(() => Promise.resolve(true));
    await expect(
      waitForLaunchdDaemon(234, job, {
        readState: () => wrongState,
        isAlive: (pid) => (pid === 234 ? supervisorAlive : true),
        descendsFrom: () => true,
        probeHealth,
        now: () => now,
        sleep: (ms) => {
          now += ms;
          supervisorAlive = false;
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow(/supervisor pid 234 exited/);
    expect(probeHealth).not.toHaveBeenCalled();
  });
});
