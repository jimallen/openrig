import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { nativeInboxSchema } from "../src/db/migrations/118_native_inbox.js";
import { nativeNameEnvelopeSchema } from "../src/db/migrations/119_native_name_envelope.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { FakeNativeEndpoints } from "./helpers/fake-native-endpoints.js";
import type { NativeEndpoints, NativeEndpointWrite } from "../src/domain/native-endpoints.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { timeTextOf } from "../src/domain/time-values.js";

const a = nodeId("endpoint-a"), b = nodeId("endpoint-b");
const endpoint: NativeEndpointWrite = { nodeId: a, sessionName: sessionName("dev-impl@rig1"), generation: "gen-1", socketPath: "/socket/4242.sock",
  transcriptPath: "/transcript-a", claudePid: 4242, execPath: "/bin/claude", claudeVersion: "2.1.314", probeResult: "fail:exec_path_unresolved",
  nameEnvelope: false, registeredAtText: timeTextOf("2026-10-30T12:00:00.000Z") };
interface Fixture { endpoints: NativeEndpoints; drop(): void; close(): void }
const cases: [string, () => Fixture][] = [
  ["memory", () => { const endpoints = new FakeNativeEndpoints(); return { endpoints, drop: () => { endpoints.drop(); }, close: () => { endpoints.close(); } }; }],
  ["sqlite", () => { const db = createFullTestDb(); migrate(db, [outboxEntriesSchema, nativeInboxSchema, nativeNameEnvelopeSchema]);
    return { endpoints: new SqliteNativeEndpoints(db), drop: () => { db.exec("DROP TABLE seat_native_endpoints"); }, close: () => db.close() }; }],
];

it.each([1.5, "bad", Buffer.from([1]), 9007199254740993n])("refuses an unsafe stored native process id", (bad) => {
  const db = createFullTestDb();
  try {
    migrate(db, [outboxEntriesSchema, nativeInboxSchema, nativeNameEnvelopeSchema]);
    const endpoints = new SqliteNativeEndpoints(db);
    endpoints.upsert(endpoint);
    db.prepare("UPDATE seat_native_endpoints SET claude_pid = ? WHERE node_id = ?").run(bad, a);
    expect(() => endpoints.get(a)).toThrow("stored_numeric_unavailable");
  } finally { db.close(); }
});

describe.each(cases)("NativeEndpoints contract: %s", (_name, make) => {
  it("reports missing and closed endpoint storage", () => {
    const f = make(); expect(f.endpoints.available()).toBe(true); f.drop(); expect(f.endpoints.available()).toBe(false);
    expect(() => f.endpoints.get(a)).toThrow(); f.close(); expect(() => f.endpoints.available()).toThrow();
  });

  it("upserts and reads only the requested endpoint", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); f.endpoints.upsert({ ...endpoint, execPath: "/new/claude", claudeVersion: "2.1.400" });
      f.endpoints.upsert({ ...endpoint, nodeId: b, sessionName: sessionName("other@rig1") });
      expect(f.endpoints.get(a)).toMatchObject({ nodeId: a, execPath: "/new/claude", claudeVersion: "2.1.400" });
      expect(f.endpoints.get(b)).toMatchObject({ nodeId: b, sessionName: "other@rig1" });
      expect(f.endpoints.get(nodeId("absent"))).toBeNull();
    } finally { f.close(); }
  });

  it("returns detached endpoint records", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); const row = f.endpoints.get(a); if (!row) throw new Error("fixture missing");
      row.execPath = "/changed"; expect(f.endpoints.get(a)?.execPath).toBe("/bin/claude");
    } finally { f.close(); }
  });

  it("repairs only the matching process and failed probe", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); f.endpoints.upsert({ ...endpoint, nodeId: b });
      const noProcess = nodeId("endpoint-no-process");
      f.endpoints.upsert({ ...endpoint, nodeId: noProcess, claudePid: null, probeResult: null });
      const repair = { nodeId: a, claudePid: 4242, was: "fail:exec_path_unresolved", execPath: "/resolved", version: "2.1.500", nameEnvelope: true };
      f.endpoints.repairProbe({ ...repair, claudePid: 9999 }); f.endpoints.repairProbe({ ...repair, was: "other" });
      f.endpoints.repairProbe({ ...repair, nodeId: noProcess, claudePid: null, was: null });
      expect(f.endpoints.get(a)?.probeResult).toBe("fail:exec_path_unresolved");
      expect(f.endpoints.get(noProcess)).toMatchObject({ probeResult: null, execPath: "/bin/claude" });
      f.endpoints.repairProbe(repair);
      expect(f.endpoints.get(a)).toMatchObject({ probeResult: "pass", execPath: "/resolved", claudeVersion: "2.1.500", nameEnvelope: true });
      expect(f.endpoints.get(b)).toMatchObject({ probeResult: "fail:exec_path_unresolved", execPath: "/bin/claude" });
      expect(f.endpoints.get(a)?.registration.text).toBe("2026-10-30T12:00:00.000Z");
      f.endpoints.upsert(endpoint);
      f.endpoints.repairProbe({ ...repair, nameEnvelope: false });
      expect(f.endpoints.get(a)?.nameEnvelope).toBe(false);
    } finally { f.close(); }
  });

  it("lists only named sessions and their transcripts", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); f.endpoints.upsert({ ...endpoint, nodeId: b, sessionName: null, transcriptPath: "/unnamed" });
      expect(f.endpoints.sessions()).toEqual([{ seat: "dev-impl@rig1", transcript: "/transcript-a" }]);
    } finally { f.close(); }
  });

  it("preserves registration text and treats offset and malformed times as unknown", () => {
    const f = make(); try {
      for (const [text, at] of [["2026-10-30T13:00:00+01:00", null],
        ["not a registration time", null], ["2026-10-30T12:00:00.000Z", "2026-10-30T12:00:00.000Z"]] as const) {
        f.endpoints.upsert({ ...endpoint, registeredAtText: timeTextOf(text) });
        expect(f.endpoints.get(a)?.registration).toEqual({ text, at });
      }
    } finally { f.close(); }
  });
});
