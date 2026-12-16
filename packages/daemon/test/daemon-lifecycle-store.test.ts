import { describe, it, expect, beforeEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteDaemonLifecycle } from "../src/adapters/sqlite-daemon-lifecycle.js";
import { InvalidTimeValueError, mintBootEpoch, parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

describe("SqliteDaemonLifecycle — P7 atom 1 (mig-061 lifecycle record)", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
  });

  it("get() is null before any boot", () => {
    expect(new SqliteDaemonLifecycle(db).get()).toBeNull();
  });

  it("recordBoot writes epoch + started_at; heartbeat + stopped are null", () => {
    const s = new SqliteDaemonLifecycle(db);
    s.recordBoot(mintBootEpoch("epoch-1"), parseInstant("2026-08-07T00:00:00.000Z"));
    const r = must(s.get());
    expect(r.bootEpoch).toBe("epoch-1");
    expect(r.startedAt).toBe("2026-08-07T00:00:00.000Z");
    expect(r.lastHeartbeatAt).toBeNull();
    expect(r.stoppedAt).toBeNull();
  });

  it("a NEW boot mints a new epoch, advances started_at, and CLEARS the prior run's stopped_at + heartbeat", () => {
    const s = new SqliteDaemonLifecycle(db);
    s.recordBoot(mintBootEpoch("epoch-1"), parseInstant("2026-08-07T00:00:00.000Z"));
    s.recordHeartbeat(parseInstant("2026-08-07T00:05:00.000Z"));
    s.recordStop(mintBootEpoch("epoch-1"), parseInstant("2026-08-07T00:10:00.000Z"));

    s.recordBoot(mintBootEpoch("epoch-2"), parseInstant("2026-08-07T01:00:00.000Z")); // new boot
    const r = must(s.get());
    expect(r.bootEpoch).toBe("epoch-2");
    expect(r.startedAt).toBe("2026-08-07T01:00:00.000Z");
    expect(r.stoppedAt).toBeNull(); // not the prior run's stop
    expect(r.lastHeartbeatAt).toBeNull();
  });

  it("recordHeartbeat advances last_heartbeat_at while running", () => {
    const s = new SqliteDaemonLifecycle(db);
    s.recordBoot(mintBootEpoch("e"), parseInstant("2026-08-07T00:00:00.000Z"));
    s.recordHeartbeat(parseInstant("2026-08-07T00:01:00.000Z"));
    expect(must(s.get()).lastHeartbeatAt).toBe("2026-08-07T00:01:00.000Z");
    s.recordHeartbeat(parseInstant("2026-08-07T00:02:00.000Z"));
    expect(must(s.get()).lastHeartbeatAt).toBe("2026-08-07T00:02:00.000Z");
  });

  it("recordHeartbeat GUARDS not-stopped — a stray tick after stop must NOT advance last-seen (write-order pin)", () => {
    const s = new SqliteDaemonLifecycle(db);
    s.recordBoot(mintBootEpoch("e"), parseInstant("2026-08-07T00:00:00.000Z"));
    s.recordHeartbeat(parseInstant("2026-08-07T00:05:00.000Z"));
    s.recordStop(mintBootEpoch("e"), parseInstant("2026-08-07T00:10:00.000Z"));
    s.recordHeartbeat(parseInstant("2026-08-07T00:11:00.000Z")); // stray tick AFTER stop
    const r = must(s.get());
    expect(r.stoppedAt).toBe("2026-08-07T00:10:00.000Z");
    expect(r.lastHeartbeatAt).toBe("2026-08-07T00:05:00.000Z"); // NOT advanced past stop
  });

  it("recordStop marks only the epoch it is for: a stop naming another epoch, while this one is running, marks nothing", () => {
    const s = new SqliteDaemonLifecycle(db);
    s.recordBoot(mintBootEpoch("e1"), parseInstant("2026-08-07T00:00:00.000Z"));
    s.recordStop(mintBootEpoch("e-other"), parseInstant("2026-08-07T00:10:00.000Z"));
    expect(must(s.get()).stoppedAt).toBeNull();
    s.recordStop(mintBootEpoch("e1"), parseInstant("2026-08-07T00:20:00.000Z"));
    expect(must(s.get()).stoppedAt).toBe("2026-08-07T00:20:00.000Z");
  });

  it("recordStop is terminal per epoch — a second stop (or a wrong epoch) does not move stopped_at", () => {
    const s = new SqliteDaemonLifecycle(db);
    s.recordBoot(mintBootEpoch("e1"), parseInstant("2026-08-07T00:00:00.000Z"));
    s.recordStop(mintBootEpoch("e1"), parseInstant("2026-08-07T00:10:00.000Z"));
    s.recordStop(mintBootEpoch("e1"), parseInstant("2026-08-07T00:20:00.000Z")); // second stop — ignored (terminal)
    s.recordStop(mintBootEpoch("e-other"), parseInstant("2026-08-07T00:30:00.000Z")); // wrong epoch — ignored
    expect(must(s.get()).stoppedAt).toBe("2026-08-07T00:10:00.000Z");
  });

  // workspaces-pocg.15: a row is minted into Instant / BootEpoch at this boundary, and a malformed one is refused LOUDLY (never travels as a plausible value).
  describe("a stored row that is not a valid value is refused, naming the column", () => {
    const corrupt = (column: string, value: string | null) => {
      const s = new SqliteDaemonLifecycle(db);
      s.recordBoot(mintBootEpoch("e1"), parseInstant("2026-08-07T00:00:00.000Z"));
      db.prepare(`UPDATE daemon_lifecycle SET ${column} = ? WHERE singleton = 1`).run(value);
      return () => s.get();
    };
    it.each([
      ["started_at", "2026-08-07 00:00:00"],
      ["started_at", "yesterday"],
      ["started_at", ""],
      ["last_heartbeat_at", "2026-08-07T00:05:00Z"],
      ["stopped_at", "2026-13-45T00:00:00.000Z"],
    ])("%s = %j", (column, value) => {
      const read = corrupt(column, value);
      expect(read).toThrow(InvalidTimeValueError);
      expect(read).toThrow(`daemon_lifecycle.${column}`);
    });
    it("boot_epoch = '' and a whitespace-padded epoch", () => {
      expect(corrupt("boot_epoch", "")).toThrow(InvalidTimeValueError);
      expect(corrupt("boot_epoch", " e1 ")).toThrow(InvalidTimeValueError);
    });
    it("control: a null heartbeat and a null stop are not malformed, and a valid row reads back", () => {
      const s = new SqliteDaemonLifecycle(db);
      s.recordBoot(mintBootEpoch("e1"), parseInstant("2026-08-07T00:00:00.000Z"));
      expect(s.get()).toEqual({ bootEpoch: "e1", startedAt: "2026-08-07T00:00:00.000Z", lastHeartbeatAt: null, stoppedAt: null });
    });
  });
});
