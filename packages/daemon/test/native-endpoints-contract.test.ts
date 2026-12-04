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
const endpoint: NativeEndpointWrite = { node_id: a, session_name: sessionName("dev-impl@rig1"), generation: "gen-1", socket_path: "/socket/4242.sock",
  transcript_path: "/transcript-a", claude_pid: 4242, exec_path: "/bin/claude", claude_version: "2.1.314", probe_result: "fail:exec_path_unresolved",
  name_envelope: 0, registeredAtText: timeTextOf("2026-10-30T12:00:00.000Z") };
type Fixture = { endpoints: NativeEndpoints; drop(): void; close(): void };
const cases: Array<[string, () => Fixture]> = [
  ["memory", () => { const endpoints = new FakeNativeEndpoints(); return { endpoints, drop: () => endpoints.drop(), close: () => endpoints.close() }; }],
  ["sqlite", () => { const db = createFullTestDb(); migrate(db, [outboxEntriesSchema, nativeInboxSchema, nativeNameEnvelopeSchema]);
    return { endpoints: new SqliteNativeEndpoints(db), drop: () => { db.exec("DROP TABLE seat_native_endpoints"); }, close: () => db.close() }; }],
];

describe.each(cases)("NativeEndpoints contract: %s", (_name, make) => {
  it("reports missing and closed endpoint storage", () => {
    const f = make(); expect(f.endpoints.available()).toBe(true); f.drop(); expect(f.endpoints.available()).toBe(false);
    expect(() => f.endpoints.get(a)).toThrow(); f.close(); expect(() => f.endpoints.available()).toThrow();
  });

  it("upserts and reads only the requested endpoint", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); f.endpoints.upsert({ ...endpoint, exec_path: "/new/claude", claude_version: "2.1.400" });
      f.endpoints.upsert({ ...endpoint, node_id: b, session_name: sessionName("other@rig1") });
      expect(f.endpoints.get(a)).toMatchObject({ node_id: a, exec_path: "/new/claude", claude_version: "2.1.400" });
      expect(f.endpoints.get(b)).toMatchObject({ node_id: b, session_name: "other@rig1" });
      expect(f.endpoints.get(nodeId("absent"))).toBeNull();
    } finally { f.close(); }
  });

  it("returns detached endpoint records", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); const row = f.endpoints.get(a); if (!row) throw new Error("fixture missing");
      row.exec_path = "/changed"; expect(f.endpoints.get(a)?.exec_path).toBe("/bin/claude");
    } finally { f.close(); }
  });

  it("repairs only the matching process and failed probe", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); f.endpoints.upsert({ ...endpoint, node_id: b });
      const noProcess = nodeId("endpoint-no-process");
      f.endpoints.upsert({ ...endpoint, node_id: noProcess, claude_pid: null, probe_result: null });
      const repair = { nodeId: a, claudePid: 4242, was: "fail:exec_path_unresolved", execPath: "/resolved", version: "2.1.500", nameEnvelope: true };
      f.endpoints.repairProbe({ ...repair, claudePid: 9999 }); f.endpoints.repairProbe({ ...repair, was: "other" });
      f.endpoints.repairProbe({ ...repair, nodeId: noProcess, claudePid: null, was: null });
      expect(f.endpoints.get(a)?.probe_result).toBe("fail:exec_path_unresolved");
      expect(f.endpoints.get(noProcess)).toMatchObject({ probe_result: null, exec_path: "/bin/claude" });
      f.endpoints.repairProbe(repair);
      expect(f.endpoints.get(a)).toMatchObject({ probe_result: "pass", exec_path: "/resolved", claude_version: "2.1.500", name_envelope: 1 });
      expect(f.endpoints.get(b)).toMatchObject({ probe_result: "fail:exec_path_unresolved", exec_path: "/bin/claude" });
      expect(f.endpoints.get(a)?.registration.text).toBe("2026-10-30T12:00:00.000Z");
      f.endpoints.upsert(endpoint);
      f.endpoints.repairProbe({ ...repair, nameEnvelope: false });
      expect(f.endpoints.get(a)?.name_envelope).toBe(0);
    } finally { f.close(); }
  });

  it("lists only named sessions and their transcripts", () => {
    const f = make(); try {
      f.endpoints.upsert(endpoint); f.endpoints.upsert({ ...endpoint, node_id: b, session_name: null, transcript_path: "/unnamed" });
      expect(f.endpoints.sessions()).toEqual([{ seat: "dev-impl@rig1", transcript: "/transcript-a" }]);
    } finally { f.close(); }
  });

  it("preserves legacy offset, malformed and UTC registration times", () => {
    const f = make(); try {
      for (const [text, at] of [["2026-10-30T13:00:00+01:00", "2026-10-30T12:00:00.000Z"],
        ["not a registration time", null], ["2026-10-30T12:00:00.000Z", "2026-10-30T12:00:00.000Z"]] as const) {
        f.endpoints.upsert({ ...endpoint, registeredAtText: timeTextOf(text) });
        expect(f.endpoints.get(a)?.registration).toEqual({ text, at });
      }
    } finally { f.close(); }
  });
});
