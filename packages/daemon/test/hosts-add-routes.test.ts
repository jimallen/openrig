import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// OPR.0.4.6.MH1 FR-5 — the narrow named host add route (arch pins P1–P4) + the daemon writer twin.
// workspaces-06u5 D4: pairing is deleted (a host is added by URL alone); its FR-6 handshake and pair-client suites went with it.
//
// Pins under test:
//   P2 — the daemon add route NEVER accepts secret VALUES (named negative).
//   P3 — the daemon writer is BYTE-PARITY-pinned to the CLI addHostEntry
//        (same entries in → identical yaml bytes out) and shares the
//        reader twin's validation (reserved ids surface verbatim).

import { nodeCredentialFileReader } from "../src/adapters/node-credential-file-reader.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
// 044/048 carry the summary + evidence_ref columns — without them the
// repo's persistSummary/persistEvidenceRef silently no-op (the WF-2
// fixture lesson: migrate what you assert on).
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { addHostEntry as daemonAddHostEntry, SECRET_SHAPED_FIELDS } from "../src/domain/hosts/hosts-registry-writer.js";
import { nodeHostRegistryFileWriter } from "../src/adapters/node-host-registry-writer.js";
import { addHostEntry as cliAddHostEntry, SECRET_SHAPED_FIELDS as CLI_SECRET_SHAPED_FIELDS } from "../../cli/src/host-registry.js";
import { hostsRoutes } from "../src/routes/hosts.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

type HostsApp = Hono<{ Variables: { queueRepo: QueueRepository } }>;
function buildApp(queueRepo: QueueRepository): HostsApp {
  const app: HostsApp = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo", queueRepo);
    await next();
  });
  app.route("/api/hosts", hostsRoutes());
  return app;
}

describe("hosts-registry writer twin — P3 byte parity with the CLI addHostEntry", () => {
  let dirA: string;
  let dirB: string;

  beforeEach(() => {
    dirA = mkdtempSync(join(tmpdir(), "mh1-parity-cli-"));
    dirB = mkdtempSync(join(tmpdir(), "mh1-parity-daemon-"));
  });
  afterEach(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  const SEQUENCE: Record<string, unknown>[] = [
    { id: "vm-a", transport: "ssh", target: "vm-a.local", user: "admin" },
    { id: "vps-b", transport: "http", url: "http://vps-b:7433" },
    { id: "vps-c", transport: "http", url: "http://vps-c:7433", notes: "added 2026-07-07" },
  ];

  it("same entry sequence in → identical yaml bytes out", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    for (const entry of SEQUENCE) {
      expect(cliAddHostEntry(entry, pathA).ok).toBe(true);
      expect(daemonAddHostEntry(nodeCredentialFileReader, entry, pathB, nodeHostRegistryFileWriter).ok).toBe(true);
    }
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
  });

  it("keeps configured userinfo in both registry files when adding another host", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    const entry = { id: "private-host", transport: "http", url: "https://alice:synthetic-secret-bzttc@host.invalid:7433/path" };
    for (const next of [entry, { id: "later", transport: "http", url: "http://later.invalid:7433" }]) {
      expect(cliAddHostEntry(next, pathA).ok).toBe(true);
      expect(daemonAddHostEntry(nodeCredentialFileReader, next, pathB, nodeHostRegistryFileWriter).ok).toBe(true);
    }
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
    expect(readFileSync(pathA, "utf8")).toContain("alice:synthetic-secret-bzttc@");
  });

  it("identical validation verdicts: reserved id, escaping id and an old bearer pointer rejected by BOTH, same error text", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    for (const bad of [
      { id: "local", transport: "ssh", target: "a" },
      { id: "../escape", transport: "ssh", target: "a" },
      // workspaces-06u5: a host is added by its URL alone; either old bearer pointer is refused by both writer twins.
      { id: "x", transport: "http", url: "http://x", bearer_env: "T" },
      { id: "x", transport: "http", url: "http://x", bearer_file: "/f" },
    ]) {
      const a = cliAddHostEntry(bad, pathA);
      const b = daemonAddHostEntry(nodeCredentialFileReader, bad, pathB, nodeHostRegistryFileWriter);
      expect(a.ok).toBe(false);
      expect(b.ok).toBe(false);
      // The error text embeds each writer's own registry PATH — normalize
      // it away; the parity pin is the validation message, not the tmp dir.
      if (!a.ok && !b.ok) expect(b.error.replaceAll(pathB, "<path>")).toBe(a.error.replaceAll(pathA, "<path>"));
    }
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(false);
  });

  it("P2 parity (workspaces-43k2.90 F233): both daemon and CLI addHostEntry reject every SECRET_SHAPED_FIELD, case variant, and nested secret with identical code/error and zero writes", () => {
    expect(CLI_SECRET_SHAPED_FIELDS).toEqual(SECRET_SHAPED_FIELDS);
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    const sentinel = "SUPER-SECRET-SENTINEL-VALUE-99182";
    const nullProtoEntry: Record<string, unknown> = {
      id: "vps-null",
      transport: "http",
      url: "http://vps-null:7433",
      password: sentinel,
    };
    Object.setPrototypeOf(nullProtoEntry, null);
    const cyclicEntry: Record<string, unknown> = {
      id: "vps-cyc",
      transport: "http",
      url: "http://vps-cyc:7433",
      nested: { secret: sentinel },
    };
    cyclicEntry["self"] = cyclicEntry;

    const cases: { label: string; entry: Record<string, unknown>; expectedField: string }[] = [
      ...SECRET_SHAPED_FIELDS.map((field) => ({
        label: `exact ${field}`,
        entry: { id: "vps-p2", transport: "http", url: "http://vps-p2:7433", [field]: sentinel },
        expectedField: field,
      })),
      {
        label: "mixed-case Token",
        entry: { id: "vps-p2", transport: "http", url: "http://vps-p2:7433", Token: sentinel },
        expectedField: "Token",
      },
      {
        label: "uppercase PASSWORD",
        entry: { id: "vps-p2", transport: "http", url: "http://vps-p2:7433", PASSWORD: sentinel },
        expectedField: "PASSWORD",
      },
      {
        label: "nested auth.bearer_token",
        entry: { id: "vps-p2", transport: "http", url: "http://vps-p2:7433", auth: { bearer_token: sentinel } },
        expectedField: "bearer_token",
      },
      {
        label: "nested array item secret",
        entry: { id: "vps-p2", transport: "http", url: "http://vps-p2:7433", extra: [{ bearer_value: sentinel }] },
        expectedField: "bearer_value",
      },
      {
        label: "null-prototype object password",
        entry: nullProtoEntry,
        expectedField: "password",
      },
      {
        label: "cyclic object with nested secret",
        entry: cyclicEntry,
        expectedField: "secret",
      },
      {
        label: "secret precedes legacy bearer_env",
        entry: { id: "vps-p2", transport: "http", url: "http://vps-p2:7433", bearer_env: "X", token: sentinel },
        expectedField: "token",
      },
    ];

    let writerCalls = 0;
    const spyingWriter = {
      exists: () => {
        writerCalls += 1;
        return false;
      },
      writeAtomically: () => {
        writerCalls += 1;
      },
    };
    const throwingReader = {
      read: () => {
        writerCalls += 1;
        throw new Error("reader must not be called when P2 rejects");
      },
      inspect: () => {
        writerCalls += 1;
        throw new Error("reader.inspect must not be called when P2 rejects");
      },
    };

    for (const tc of cases) {
      const a = cliAddHostEntry(tc.entry, pathA);
      const b = daemonAddHostEntry(throwingReader, tc.entry, pathB, spyingWriter);
      expect(a.ok, tc.label).toBe(false);
      expect(b.ok, tc.label).toBe(false);
      if (!a.ok && !b.ok) {
        expect(a.code, tc.label).toBe("no_secret_values");
        expect(b.code, tc.label).toBe("no_secret_values");
        expect(b.error, tc.label).toBe(a.error);
        expect(b.error, tc.label).toContain(`field '${tc.expectedField}'`);
        expect(b.error, tc.label).not.toContain(sentinel);
      }
    }
    expect(writerCalls).toBe(0);
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(false);
  });

  it("keeps routes/hosts.ts thin by delegating P2 secret-field rejection to domain addHostEntry", () => {
    const daemonRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    const routeSource = readFileSync(join(daemonRoot, "src/routes/hosts.ts"), "utf8");
    expect(routeSource).toContain("addHostEntry");
    expect(routeSource).not.toContain("SECRET_SHAPED_FIELDS");
    expect(routeSource).not.toContain("bearer_value");
    expect(routeSource).not.toContain("bearer_token");
  });
});

describe("POST /api/hosts/add — the narrow named add seam", () => {
  let db: Database.Database;
  let app: HostsApp;
  let home: string;
  let repo: ComposedQueueRepository;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "mh1-hosts-add-"));
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueItemSummarySchema, queueItemEvidenceRefSchema]);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    app = buildApp(repo);
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
  });

  const auth = { "Content-Type": "application/json" };

  it("writes a valid entry through the writer twin and the CLI-visible registry file", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vps-a", transport: "http", url: "http://vps-a:7433" }),
    });
    expect(res.status).toBe(200);
    const yaml = readFileSync(join(home, "hosts.yaml"), "utf8");
    expect(yaml).toContain("vps-a");
    expect(yaml).toContain("url: http://vps-a:7433");
    expect(yaml).not.toMatch(/bearer/);
  });

  it("returns a public URL while retaining the transport URL in the registry", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "edge", transport: "http", url: "https://alice:synthetic-secret@host.invalid:7433/path" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { entry: { url: string } };
    expect(body.entry.url).toBe("https://host.invalid:7433/path");
    expect(JSON.stringify(body)).not.toContain("synthetic-secret");
    expect(readFileSync(join(home, "hosts.yaml"), "utf8")).toContain("synthetic-secret");
  });

  it.each(["bearer_env", "bearer_file"])("an add naming the old %s pointer is refused with the writer's reason, and nothing is written (workspaces-06u5)", async (key) => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vps-a", transport: "http", url: "http://vps-a:7433", [key]: "X" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe("invalid_host_entry");
    expect(body.message).toContain(`'${key}' is no longer a host field`);
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  it("P2 named negative: a secret-value-shaped field is rejected and NOTHING is written", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vps-a", transport: "http", url: "http://vps-a:7433", token: "s3cr3t-value" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("no_secret_values");
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  it("R214 N1 (workspaces-43k2.90): refuses padded secret key (' token ') as no_secret_values and legacy case variant ('Bearer_Env') as invalid_host_entry", async () => {
    const sentinel = "PADDED-SECRET-SENTINEL-7741";
    const paddedRes = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vps-a", transport: "http", url: "http://vps-a:7433", " token ": sentinel }),
    });
    expect(paddedRes.status).toBe(400);
    const paddedRaw = await paddedRes.text();
    expect(paddedRaw).not.toContain(sentinel);
    const paddedBody: unknown = JSON.parse(paddedRaw);
    expect(paddedBody).toMatchObject({ error: "no_secret_values" });
    expect(typeof paddedBody === "object" && paddedBody !== null && "message" in paddedBody && typeof paddedBody.message === "string" ? paddedBody.message : "").toContain("field 'token'");

    const legacyCaseRes = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "vps-a", transport: "http", url: "http://vps-a:7433", Bearer_Env: "X" }),
    });
    expect(legacyCaseRes.status).toBe(400);
    const legacyCaseBody: unknown = JSON.parse(await legacyCaseRes.text());
    expect(legacyCaseBody).toMatchObject({ error: "invalid_host_entry" });
    expect(typeof legacyCaseBody === "object" && legacyCaseBody !== null && "message" in legacyCaseBody && typeof legacyCaseBody.message === "string" ? legacyCaseBody.message : "").toContain("'Bearer_Env' is no longer a host field");
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  it("reserved ids surface the validator error verbatim (FR-7 at the daemon door)", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ id: "kernel", transport: "ssh", target: "a" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { message: string };
    expect(body.message).toContain("reserved host id");
    expect(existsSync(join(home, "hosts.yaml"))).toBe(false);
  });

  it("the add seam needs no bearer (workspaces-06u5): an Authorization header is neither needed nor read", async () => {
    const res = await app.request("/api/hosts/add", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer anything" },
      body: JSON.stringify({ id: "vps-a", transport: "ssh", target: "a" }),
    });
    expect(res.status).toBe(200);
  });

  // rev1-r1 D: P1's "no generic registry-write route" pinned as a
  // NEGATIVE — the surface is exactly add (D4: the pair routes are gone too); anything
  // remove/edit- or pair-shaped does not exist.
  it("R1-D: no generic registry-write route exists (remove/edit/PUT/DELETE all 404)", async () => {
    for (const [method, url] of [
      ["POST", "/api/hosts/remove"],
      ["POST", "/api/hosts/edit"],
      ["PUT", "/api/hosts"],
      ["PUT", "/api/hosts/vps-a"],
      ["DELETE", "/api/hosts/vps-a"],
      ["PATCH", "/api/hosts/vps-a"],
      ["POST", "/api/hosts/pair-request"],
      ["GET", "/api/hosts/pair-request/p1"],
      ["POST", "/api/hosts/pair"],
      ["GET", "/api/hosts/pair/p1"],
    ] as const) {
      const res = await app.request(url, { method, headers: auth, ...(method === "PUT" || method === "POST" || method === "PATCH" ? { body: JSON.stringify({ id: "vps-a" }) } : {}) });
      expect(res.status, `${method} ${url} must not exist`).toBe(404);
    }
  });
});
