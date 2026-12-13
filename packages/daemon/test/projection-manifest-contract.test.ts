import { afterEach, describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteProjectionManifest } from "../src/adapters/sqlite-projection-manifest.js";
import { storedTimeOf, timeTextOf } from "../src/domain/time-values.js";
import { classifyResourceProjection, hashContent } from "../src/domain/conflict-detector.js";

interface RecordInput { targetPath: string; lastHash: string; writtenAt: import("../src/domain/time-values.js").TimeText; sourceSpec?: string | null; category?: string | null }
class FakeManifest {
  rows: Map<string, RecordInput> = new Map();
  readable = true;
  record(row: RecordInput): void { this.rows.set(row.targetPath, { ...row }); }
  get(path: string) { if (!this.readable) throw new Error("unreadable"); const row = this.rows.get(path); return row ? { ...row, writtenAt: storedTimeOf(row.writtenAt), sourceSpec: row.sourceSpec ?? null, category: row.category ?? null } : null; }
  lastHash(path: string): string | null { return this.get(path)?.lastHash ?? null; }
  forget(path: string): void { this.rows.delete(path); }
  isReadable(): boolean { return this.readable; }
}
const databases: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe.each(["sqlite", "fake"] as const)("projection manifest contract (%s)", (kind) => {
  it("upserts by path, protects operator edits and forgets only the requested path", () => {
    const db = kind === "sqlite" ? createFullTestDb() : null;
    if (db) databases.push(db);
    const manifest = db ? new SqliteProjectionManifest(db) : new FakeManifest();
    const files: Record<string, string> = { src: "new", target: "old" };
    const fs = { exists: (p: string) => p in files, readFile: (p: string) => files[p] ?? "" };
    manifest.record({ targetPath: "target", lastHash: hashContent("old"), writtenAt: timeTextOf("T0") });
    manifest.record({ targetPath: "other", lastHash: "other-hash", writtenAt: timeTextOf("T0") });
    expect(classifyResourceProjection("src", "target", "skill", undefined, fs, p => manifest.lastHash(p))).toBe("stale_overwrite");
    files["target"] = "operator";
    expect(classifyResourceProjection("src", "target", "skill", undefined, fs, p => manifest.lastHash(p))).toBe("operator_conflict");
    manifest.record({ targetPath: "target", lastHash: "new-hash", writtenAt: timeTextOf("T1"), category: "skill" });
    expect(manifest.get("target")).toMatchObject({ lastHash: "new-hash", category: "skill", writtenAt: { at: null, text: "T1" } });
    manifest.forget("target");
    expect(manifest.lastHash("target")).toBeNull();
    expect(manifest.lastHash("other")).toBe("other-hash");
    expect(manifest.isReadable()).toBe(true);
    if (db) db.exec("DROP TABLE projection_manifest"); else if (manifest instanceof FakeManifest) manifest.readable = false;
    expect(manifest.isReadable()).toBe(false);
    expect(classifyResourceProjection("src", "target", "skill", undefined, fs, p => manifest.lastHash(p))).toBe("operator_conflict");
  });
});
