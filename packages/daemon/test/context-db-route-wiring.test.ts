import { expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import type { TranscriptStore } from "../src/domain/transcript-store.js";
import type { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";

it("the production composition supplies all three route lookup ports", async () => {
  const db = createFullTestDb();
  try {
    // The requests use a missing session, so no compaction can be triggered.
    const { app } = createTestApp(db, { appDeps: { compactionEnforcer: {} as ClaudeCompactionEnforcer, sessionTransport: Object.assign(Object.create(null), { resolveSessions: () => Promise.resolve({ ok: true, sessions: [] }) }) as SessionTransport, transcriptStore: Object.assign(Object.create(null), { enabled: true }) as TranscriptStore } });
    const transcript = await app.request("/api/transcripts/no-such-session/tail");
    expect(transcript.status).toBe(404);
    expect((await transcript.json() as { error: string }).error).toContain("not found");
    const compaction = await app.request("/api/compaction/trigger", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: "no-such-session" }),
    });
    expect(compaction.status).toBe(404);
    const fork = await app.request("/api/agent-images/fork", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceSession: "no-such-session", rigId: "missing", pod: "dev", member: "fork" }),
    });
    expect(fork.status).toBe(404);
    expect((await fork.json() as { error: string }).error).toBe("session_not_found");
  } finally { db.close(); }
});
