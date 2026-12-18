import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TranscriptRotator } from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { WhoamiService } from "../src/domain/whoami-service.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { whoamiRoutes } from "../src/routes/whoami.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { SeatCredentialAnswer } from "../src/domain/seat-identity/seat-credentials.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";
interface WhoamiResponse {
  resolvedBy?: string;
  identity?: { logicalId: string; sessionName: string };
  transcript?: unknown;
  commands?: unknown;
  seatCredentialAccepted?: boolean;
  permissionDrift?: Record<string, unknown>;
  error?: string;
}

async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function setupDb(): Database.Database {
  return createFullTestDb();
}

describe("whoami routes", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  });

  afterEach(() => { db.close(); });

  function createApp(permissionDriftObserver?: { diagnose(nodeId: string): unknown }, credentialAnswer?: SeatCredentialAnswer) {
    const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: "/tmp/transcripts", enabled: true, rotator: new TranscriptRotator({ timers: nodeTimerPort }) });
    const svc = new WhoamiService({ sessionNames: new SqliteSessionNameLookup(db), env: {}, records: new SqliteWhoamiRecords(db), podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, transcriptStore, seatReader: new SqliteSeatReader(db) });
    const app: Hono<{ Variables: { whoamiService: WhoamiService; permissionDriftObserver: typeof permissionDriftObserver; seatCredentialAnswer: SeatCredentialAnswer | undefined } }> = new Hono();
    app.use("*", async (c, next) => {
      c.set("whoamiService", svc);
      c.set("permissionDriftObserver", permissionDriftObserver);
      c.set("seatCredentialAnswer", credentialAnswer);
      await next();
    });
    app.route("/api/whoami", whoamiRoutes());
    return app;
  }

  function seedRig() {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, sess.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@my-rig" });
    return { rig, node, sess };
  }

  it("GET /api/whoami?nodeId=... returns 200 with WhoamiResult", async () => {
    const { node } = seedRig();
    const app = createApp();
    const res = await app.request(`/api/whoami?nodeId=${node.id}`);

    expect(res.status).toBe(200);
    const body = await jsonOf<WhoamiResponse>(res);
    expect(body.resolvedBy).toBe("node_id");
    expect(must(body.identity).logicalId).toBe("dev.impl");
    expect(must(body.identity).sessionName).toBe("dev-impl@my-rig");
    expect(body.transcript).toBeDefined();
    expect(body.commands).toBeDefined();
  });

  it("reports whether this request's seat credential is accepted", async () => {
    const { node } = seedRig();
    for (const [answer, accepted] of [[{ kind: "seat", seat: node.id, generation: "g", sessionName: "dev-impl@my-rig" }, true], [{ kind: "unknown" }, false]] as const) {
      const app = createApp(undefined, answer);
      const response = await app.request(`/api/whoami?nodeId=${node.id}`);
      expect(await jsonOf<WhoamiResponse>(response)).toMatchObject({ seatCredentialAccepted: accepted });
    }
  });

  it("GET /api/whoami?sessionName=... returns 200", async () => {
    seedRig();
    const app = createApp();
    const res = await app.request("/api/whoami?sessionName=dev-impl@my-rig");

    expect(res.status).toBe(200);
    const body = await jsonOf<WhoamiResponse>(res);
    expect(body.resolvedBy).toBe("session_name");
    expect(must(body.identity).logicalId).toBe("dev.impl");
  });

  it("runs the permission observer only for the explicit current-seat diagnostic", async () => {
    const { node } = seedRig();
    const diagnose = vi.fn(() => ({
      transport: { state: "healthy" },
      cwdRead: { state: "visible" },
      commandPath: { state: "available" },
      enforcement: { axis: "permission", state: "drift", expected: "acceptEdits", effective: { defaultMode: "denyAll", allow: [], ask: [], deny: [] }, sourcePath: "/work/.claude/settings.local.json" },
      observedAt: "2026-08-08T00:00:00.000Z",
    }));
    const app = createApp({ diagnose });

    const ordinary = await app.request(`/api/whoami?nodeId=${node.id}`);
    expect(ordinary.status).toBe(200);
    expect((await jsonOf<WhoamiResponse>(ordinary)).permissionDrift).toBeUndefined();
    expect(diagnose).not.toHaveBeenCalled();

    const diagnostic = await app.request(`/api/whoami?nodeId=${node.id}&diagnostics=permission`);
    expect(diagnostic.status).toBe(200);
    expect((await jsonOf<WhoamiResponse>(diagnostic)).permissionDrift).toMatchObject({
      enforcement: { state: "drift", sourcePath: "/work/.claude/settings.local.json" },
    });
    expect(diagnose).toHaveBeenCalledOnce();
    expect(diagnose).toHaveBeenCalledWith(node.id);
  });

  it("GET /api/whoami with no params returns 400", async () => {
    seedRig();
    const app = createApp();
    const res = await app.request("/api/whoami");

    expect(res.status).toBe(400);
    const body = await jsonOf<WhoamiResponse>(res);
    expect(body.error).toContain("nodeId");
  });

  it("GET /api/whoami?sessionName=unknown returns 404 with guidance", async () => {
    seedRig();
    const app = createApp();
    const res = await app.request("/api/whoami?sessionName=nonexistent-session");

    expect(res.status).toBe(404);
    const body = await jsonOf<WhoamiResponse>(res);
    expect(body.error).toBe("Session or node 'nonexistent-session' not found in any managed rig. Check available sessions with: rig ps --nodes");
    const emptyNode = await app.request("/api/whoami?nodeId=&sessionName=nonexistent-session");
    expect(emptyNode.status).toBe(404);
    expect((await jsonOf<WhoamiResponse>(emptyNode)).error).toBe("Session or node '' not found in any managed rig. Check available sessions with: rig ps --nodes");
  });

  it("GET /api/whoami?sessionName=ambiguous returns 409", async () => {
    // Two rigs with same session name
    const rig1 = rigRepo.createRig("rig-a");
    const node1 = rigRepo.addNode(rig1.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node1.id, mintSessionName("dev-impl@shared"));

    const rig2 = rigRepo.createRig("rig-b");
    const node2 = rigRepo.addNode(rig2.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node2.id, mintSessionName("dev-impl@shared"));

    const app = createApp();
    const res = await app.request("/api/whoami?sessionName=dev-impl@shared");

    expect(res.status).toBe(409);
    const body = await jsonOf<WhoamiResponse>(res);
    expect(body.error).toContain("ambiguous");
  });
});
