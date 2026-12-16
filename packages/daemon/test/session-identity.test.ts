import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { isCodex013xOrLater } from "../src/adapters/codex-runtime-adapter.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const require = createRequire(import.meta.url);

describe("resume provenance + precedence", () => {
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "codex" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-worker@test-rig"));
  });

  afterEach(() => db.close());

  function getSessionId(): string {
    const row = db.prepare("SELECT id FROM sessions LIMIT 1").get() as { id: string };
    return row.id;
  }

  function getProvenance(): string | null {
    const row = db.prepare("SELECT resume_provenance FROM sessions LIMIT 1").get() as { resume_provenance: string | null };
    return row.resume_provenance;
  }

  function getToken(): string | null {
    const row = db.prepare("SELECT resume_token FROM sessions LIMIT 1").get() as { resume_token: string | null };
    return row.resume_token;
  }

  it("hook write sets provenance=hook", () => {
    updateResumeToken(sessionRegistry, getSessionId(), "codex_id", "thread-123", "hook");
    expect(getProvenance()).toBe("hook");
    expect(getToken()).toBe("thread-123");
  });

  it("scrape write sets provenance=scrape when no existing token", () => {
    updateResumeToken(sessionRegistry, getSessionId(), "codex_id", "thread-456", "scrape");
    expect(getProvenance()).toBe("scrape");
    expect(getToken()).toBe("thread-456");
  });

  it("scrape write does NOT overwrite hook-provenance token", () => {
    const id = getSessionId();
    updateResumeToken(sessionRegistry, id, "codex_id", "hook-thread", "hook");
    updateResumeToken(sessionRegistry, id, "codex_id", "scrape-thread", "scrape");
    expect(getToken()).toBe("hook-thread");
    expect(getProvenance()).toBe("hook");
  });

  it("hook write CAN overwrite scrape-provenance token", () => {
    const id = getSessionId();
    updateResumeToken(sessionRegistry, id, "codex_id", "scrape-thread", "scrape");
    updateResumeToken(sessionRegistry, id, "codex_id", "hook-thread", "hook");
    expect(getToken()).toBe("hook-thread");
    expect(getProvenance()).toBe("hook");
  });

  it("same hook token re-applied is idempotent", () => {
    const id = getSessionId();
    updateResumeToken(sessionRegistry, id, "codex_id", "thread-123", "hook");
    updateResumeToken(sessionRegistry, id, "codex_id", "thread-123", "hook");
    expect(getToken()).toBe("thread-123");
    expect(getProvenance()).toBe("hook");
  });

  it("startup-orchestrator scrape does NOT overwrite hook", () => {
    const id = getSessionId();
    updateResumeToken(sessionRegistry, id, "codex_id", "hook-thread", "hook");
    updateResumeToken(sessionRegistry, id, "codex_id", "launch-scrape-thread", "scrape");
    expect(getToken()).toBe("hook-thread");
    expect(getProvenance()).toBe("hook");
  });
});

describe("isCodex013xOrLater", () => {
  it("0.139.0 is 013x+", () => { expect(isCodex013xOrLater("0.139.0")).toBe(true); });
  it("0.130.0 is 013x+", () => { expect(isCodex013xOrLater("0.130.0")).toBe(true); });
  it("0.120.0 is NOT 013x+", () => { expect(isCodex013xOrLater("0.120.0")).toBe(false); });
  it("0.125.0 is NOT 013x+", () => { expect(isCodex013xOrLater("0.125.0")).toBe(false); });
  it("1.0.0 is 013x+", () => { expect(isCodex013xOrLater("1.0.0")).toBe(true); });
  it("empty string is NOT 013x+", () => { expect(isCodex013xOrLater("")).toBe(false); });
});

interface SessionIdentityPayload {
  eventFamily: string;
  sessionId: string;
  sessionName: string;
  runtime: string;
}

interface ActivityRelayModule {
  buildSessionIdentityPayload: (
    input: Record<string, unknown>,
    env: Record<string, string | undefined>,
  ) => SessionIdentityPayload | null;
}

describe("activity-relay session identity", () => {
  const { buildSessionIdentityPayload } = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as ActivityRelayModule;

  it("buildSessionIdentityPayload reads OpenRig identity from env, session_id from stdin", () => {
    const env = { OPENRIG_SESSION_NAME: "dev-worker@test-rig", OPENRIG_NODE_ID: "node-1", OPENRIG_RUNTIME: "codex" };
    const payload = buildSessionIdentityPayload(
      { hookEvent: "SessionStart", session_id: "thread-abc-123" },
      env,
    );
    expect(payload).not.toBeNull();
    expect(must(payload).eventFamily).toBe("session_identity");
    expect(must(payload).sessionId).toBe("thread-abc-123");
    expect(must(payload).sessionName).toBe("dev-worker@test-rig");
    expect(must(payload).runtime).toBe("codex");
  });

  it("buildSessionIdentityPayload returns null for non-SessionStart", () => {
    const env = { OPENRIG_SESSION_NAME: "dev-worker@test-rig", OPENRIG_RUNTIME: "codex" };
    const payload = buildSessionIdentityPayload({ hookEvent: "UserPromptSubmit", session_id: "thread-abc-123" }, env);
    expect(payload).toBeNull();
  });

  it("buildSessionIdentityPayload returns null when no session_id", () => {
    const env = { OPENRIG_SESSION_NAME: "dev-worker@test-rig", OPENRIG_RUNTIME: "codex" };
    const payload = buildSessionIdentityPayload({ hookEvent: "SessionStart" }, env);
    expect(payload).toBeNull();
  });

  it("returns null when provider payload has identity but env does not", () => {
    const payload = buildSessionIdentityPayload(
      { hookEvent: "SessionStart", session_id: "thread-123", sessionName: "foo", runtime: "codex" },
      {},
    );
    expect(payload).toBeNull();
  });
});

describe("clearResumeToken clears provenance", () => {
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "codex" });
    sessionRegistry.registerSession(node.id, mintSessionName("dev-worker@test-rig"));
  });

  afterEach(() => db.close());

  function getSessionId(): string {
    return (db.prepare("SELECT id FROM sessions LIMIT 1").get() as { id: string }).id;
  }

  it("clearResumeToken clears provenance so scrape can write after", () => {
    const id = getSessionId();
    updateResumeToken(sessionRegistry, id, "codex_id", "hook-thread", "hook");
    sessionRegistry.clearResumeToken(id);

    const row = db.prepare("SELECT resume_provenance FROM sessions WHERE id = ?").get(id) as { resume_provenance: string | null };
    expect(row.resume_provenance).toBeNull();

    updateResumeToken(sessionRegistry, id, "codex_id", "scrape-thread", "scrape");
    const after = db.prepare("SELECT resume_token, resume_provenance FROM sessions WHERE id = ?").get(id) as { resume_token: string; resume_provenance: string };
    expect(after.resume_token).toBe("scrape-thread");
    expect(after.resume_provenance).toBe("scrape");
  });
});

// F3 version-aware tests moved to codex-hooks-feature-flag.test.ts using real CodexRuntimeAdapter.
