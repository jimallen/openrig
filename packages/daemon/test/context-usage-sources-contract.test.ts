import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ContextUsageSources } from "../src/domain/context-usage-sources.js";
import { NodeContextUsageSources } from "../src/adapters/node-context-usage-sources.js";
import { sessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { FakeContextUsageSources } from "./helpers/fake-context-usage-sources.js";

const seat = sessionName("owner@rig");
interface Fixture { source: ContextUsageSources; putCanonical(text: string): void; putLegacy(text: string): void; blockCanonical(): void; putCodex(lines: string): void; corruptCodex(): void; close(): void }
const cases: [string, () => Fixture][] = [
  ["memory", () => { const source = new FakeContextUsageSources(); return { source, putCanonical: (text) => { source.putCanonical(seat, text); },
    putLegacy: (text) => { source.putLegacy(seat, text); }, blockCanonical: () => { source.blockCanonical(seat); }, putCodex: (lines) => { source.putCodex("thread", lines); }, corruptCodex: () => { source.corruptCodex(); }, close: () => { return; } }; }],
  ["node", () => {
    const root = mkdtempSync(join(tmpdir(), "context-source-contract-")); const codex = join(root, "codex");
    mkdirSync(join(root, "state", "context-usage"), { recursive: true }); mkdirSync(join(root, "context"), { recursive: true }); mkdirSync(codex, { recursive: true });
    const source = new NodeContextUsageSources({ host: fixedHostEnvironment(), stateDir: root, codexHome: codex });
    const path = source.getSidecarPath(seat); const legacy = join(root, "context", `${seat}.json`); const rollout = join(codex, "rollout.jsonl");
    return { source, putCanonical: (text) => { writeFileSync(path, text); }, putLegacy: (text) => { writeFileSync(legacy, text); },
      blockCanonical: () => { mkdirSync(path); }, putCodex: (lines) => {
        const db = new Database(join(codex, "state_5.sqlite"));
        try { db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT)"); db.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)").run("thread", rollout); }
        finally { db.close(); }
        writeFileSync(rollout, lines);
      }, corruptCodex: () => { writeFileSync(join(codex, "state_5.sqlite"), "not sqlite"); }, close: () => { rmSync(root, { recursive: true, force: true }); } };
  }],
];
describe.each(cases)("ContextUsageSources contract: %s", (_name, make) => {
  it("uses canonical, falls back only when missing, and reports malformed input", () => {
    const f = make();
    try {
      expect(f.source.readSidecar(seat)).toEqual({ ok: false, reason: "missing_sidecar" });
      f.putLegacy('{"session_id":"legacy"}'); expect(f.source.readSidecar(seat)).toMatchObject({ ok: true, data: { session_id: "legacy" } });
      f.putCanonical('{"session_id":"canonical"}'); expect(f.source.readSidecar(seat)).toMatchObject({ ok: true, data: { session_id: "canonical" } });
      f.putCanonical("{bad"); expect(f.source.readSidecar(seat)).toEqual({ ok: false, reason: "parse_error" });
    } finally { f.close(); }
  });
  it("invalidates only canonical and tolerates missing or blocked paths", () => {
    const f = make();
    try {
      f.putLegacy('{"session_id":"legacy"}'); f.putCanonical('{"session_id":"old"}');
      f.source.invalidateOccupantSidecar(seat); expect(f.source.readSidecar(seat)).toMatchObject({ ok: true, data: { session_id: "legacy" } });
      expect(() => { f.source.invalidateOccupantSidecar(seat); }).not.toThrow();
      f.blockCanonical(); expect(() => { f.source.invalidateOccupantSidecar(seat); }).not.toThrow();
      expect(f.source.readSidecar(seat)).toEqual({ ok: false, reason: "parse_error" });
    } finally { f.close(); }
  });
  it("does not return a stale thread when the Codex state source is unreadable", () => {
    const f = make();
    try {
      f.putCodex(""); expect(f.source.readCodexThread("thread")).not.toBeNull();
      f.corruptCodex(); expect(f.source.readCodexThread("thread")).toBeNull();
    } finally { f.close(); }
  });
  it("selects a real token count past newer quota-only updates and keeps malformed samples visible", () => {
    const f = make();
    try {
      const sample = JSON.stringify({ timestamp: "1970-01-02T00:00:00.000Z", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 50 }, model_context_window: 100 } } });
      const quota = JSON.stringify({ payload: { type: "token_count", rate_limits: {} } });
      f.putCodex(`${sample}\n${quota}\n`);
      expect(f.source.readCodexThread("missing")).toBeNull();
      const thread = f.source.readCodexThread("thread"); if (!thread) throw new Error("fixture thread missing");
      expect(f.source.readLatestCodexTokenCount(thread.rolloutPath)).toMatchObject({ timestamp: "1970-01-02T00:00:00.000Z", payload: { info: { model_context_window: 100 } } });
      const malformed = JSON.stringify({ payload: { type: "token_count", info: {} } });
      f.putCodex(`${sample}\n${quota}\n${malformed}\n`);
      expect(f.source.readLatestCodexTokenCount(thread.rolloutPath)).toEqual({ payload: { type: "token_count", info: {} } });
    } finally { f.close(); }
  });
});
