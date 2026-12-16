// workspaces-9rjou: the daemon's side of the peer proof, through the real app (server.ts) on a real loopback listener. The expected answer is
// computed here from node:crypto and the wire format the client pins state (9rjou-peer-proof.test.ts), not from the code under test.
import { serve } from "@hono/node-server";
import type Database from "better-sqlite3";
import { createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { verifiedHomeFetch } from "../src/adapters/verified-credential-fetch.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const PROOF_PATH = "/api/peer-proof";
const keyOf = (credential: string): Buffer => createHash("sha256").update(credential).digest();
const nameOf = (credential: string): string => createHash("sha256").update(keyOf(credential)).digest("hex");
const plain = (address: string | undefined): string => (address ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
interface Ends { client: string; clientPort: number; server: string; serverPort: number }
const expected = (credential: string, nonce: string, ends: Ends, clientPortShift = 0): string =>
  createHmac("sha256", keyOf(credential)).update(
    `openrig-peer-proof/1\nnonce=${nonce}\nclient=${ends.client}:${String(ends.clientPort + clientPortShift)}`
    + `\nserver=${ends.server}:${String(ends.serverPort)}`).digest("hex");

const open: Database.Database[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await must(closers.pop())();
  while (open.length) must(open.pop()).close();
});

async function daemon(): Promise<{ url: string; live: string; revoked: string; creds: SeatCredentials; app: ReturnType<typeof createTestApp>["app"] }> {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); open.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("rig").id;
  const me = rigRepo.addNode(rig, mintLogicalId("me")).id;
  const gone = rigRepo.addNode(rig, mintLogicalId("gone")).id;
  const records = new SqliteSessionRecords(db);
  const creds = new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records });
  const launch = (seat: typeof me, name: string, generation: string): string => {
    const minted = must(creds.mint(seat, generation, "launch"));
    records.registerSession(seat, mintSessionName(name), { reservedGeneration: generation });
    return minted.credential.reveal();
  };
  const live = launch(me, "me@rig", "g-me");
  const revoked = launch(gone, "gone@rig", "g-gone");
  creds.revoke(gone, "operator");
  const { app } = createTestApp(db, { seatCredentials: creds });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  closers.push(() => new Promise<void>((resolve) => { if (server instanceof http.Server) server.closeAllConnections(); server.close(() => { resolve(); }); }));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, live, revoked, creds, app };
}

/** POST a proof request on one fresh connection; returns the reply and that connection's ends, read while it was open. */
async function ask(url: string, body: unknown): Promise<{ status: number; json: unknown; ends: Ends }> {
  const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
  return new Promise((resolve, reject) => {
    let ends: Ends | undefined;
    const request = http.request(`${url}${PROOF_PATH}`, { method: "POST", agent, headers: { "content-type": "application/json" } }, (response) => {
      const socket: Socket = response.socket;
      ends = { client: plain(socket.localAddress), clientPort: socket.localPort ?? 0, server: plain(socket.remoteAddress), serverPort: socket.remotePort ?? 0 };
      let raw = "";
      response.on("data", (chunk: Buffer) => { raw += chunk.toString(); });
      response.on("end", () => { resolve({ status: response.statusCode ?? 0, json: JSON.parse(raw) as unknown, ends: must(ends) }); });
    });
    request.once("error", reject);
    request.end(JSON.stringify(body));
  });
}

const fresh = (): string => randomBytes(32).toString("hex");

describe("9rjou: the daemon answers the peer proof for the credentials it minted", () => {
  it("a live credential's key: the answer is HMAC-SHA256(sha256(credential)) over the nonce and this connection's ends, and no other", async () => {
    const d = await daemon();
    const nonce = fresh();
    const reply = await ask(d.url, { key: nameOf(d.live), nonce });
    expect(reply.status).toBe(200);
    const proof = (reply.json as { proof: string }).proof;
    expect(proof).toBe(expected(d.live, nonce, reply.ends));
    expect(proof).not.toBe(expected(d.live, nonce, reply.ends, 1)); // bound to this connection: another client port gets another answer
    expect(proof).not.toBe(expected(d.live, fresh(), reply.ends));
    expect(JSON.stringify(reply.json)).not.toContain(d.live);
  });

  it("a revoked credential's key, and a key it never minted, are unknown (403)", async () => {
    const d = await daemon();
    for (const credential of [d.revoked, `orseat1_${"Q".repeat(43)}`]) {
      const reply = await ask(d.url, { key: nameOf(credential), nonce: fresh() });
      expect(reply.status).toBe(403);
      expect(reply.json).toEqual({ error: "peer-proof-unknown-key" });
    }
  });

  it("a malformed request is refused (400), and an in-process call, with no connection to bind, gets no answer", async () => {
    const d = await daemon();
    for (const body of [{}, { key: nameOf(d.live) }, { key: nameOf(d.live), nonce: "zz" }, { key: "short", nonce: fresh() }, [1]]) {
      const reply = await ask(d.url, body);
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(reply.json, JSON.stringify(body)).toEqual({ error: "peer-proof-malformed" });
    }
    const inProcess = await d.app.request(PROOF_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: nameOf(d.live), nonce: fresh() }) });
    expect(inProcess.status).toBe(400);
    expect(await inProcess.json()).toEqual({ error: "peer-proof-no-connection" });
  });

  it("end to end: the client proves the real daemon and sends a live credential without inspecting the socket; a revoked one is withheld", async () => {
    const d = await daemon();
    let asked = 0;
    const notInspected = { ownedByCurrentUser: () => { asked++; return false; } };
    const ok = await verifiedHomeFetch(fetch, notInspected)(`${d.url}/healthz`, { headers: { "x-openrig-seat-credential": d.live } });
    expect(ok.status).toBe(200);
    await ok.text();
    expect(asked).toBe(0);
    const refused = await verifiedHomeFetch(fetch, notInspected)(`${d.url}/healthz`, { headers: { "x-openrig-seat-credential": d.revoked } })
      .then(() => null, (error: unknown) => error as { code?: unknown; reason?: unknown; message?: unknown });
    expect(refused?.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(refused?.reason).toBe("peer-proof-unknown-credential");
    expect(String(refused?.message)).not.toContain(d.revoked);
  });
});
