// workspaces-9rjou (ue6n, option B; Jim 2026-12-15 "Build it as proposed"): before a seat credential is sent, the peer on that very
// connection proves it is the daemon that minted it. The client sends POST /api/peer-proof { key, nonce } on the socket it will send the
// credentialed request on; the daemon answers HMAC-SHA256(K, message), with K = sha256(credential) (the digest the daemon already stores)
// and the message binding the nonce and both ends of the connection as each side sees them. The wire format below is written out here,
// from node:crypto, so these pins do not take their oracle from the code under test.
import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { verifiedHomeFetch, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { PeerProofKey, PeerProofNonce, plainPeerAddress } from "../src/domain/seat-identity/peer-proof.js";
import { SeatCredential } from "../src/domain/seat-identity/seat-credential.js";
import { must } from "./helpers/must.js";

const CREDENTIAL = `orseat1_${"A".repeat(20)}synthetic${"b".repeat(14)}`; // a well-formed, synthetic seat credential (43-character body)
const OTHER_CREDENTIAL = `orseat1_${"Z".repeat(43)}`;
const HEADER = "x-openrig-seat-credential";
const PROOF_PATH = "/api/peer-proof";

const keyOf = (credential: string): Buffer => createHash("sha256").update(credential).digest();
const nameOf = (key: Buffer): string => createHash("sha256").update(key).digest("hex");
const plain = (address: string | undefined): string => (address ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");
const message = (nonce: string, client: { address: string; port: number }, server: { address: string; port: number }): string =>
  `openrig-peer-proof/1\nnonce=${nonce}\nclient=${client.address}:${String(client.port)}\nserver=${server.address}:${String(server.port)}`;
const answer = (key: Buffer, nonce: string, socket: Socket, tweakClientPort = 0): string =>
  createHmac("sha256", key).update(message(nonce,
    { address: plain(socket.remoteAddress), port: (socket.remotePort ?? 0) + tweakClientPort },
    { address: plain(socket.localAddress), port: socket.localPort ?? 0 })).digest("hex");

interface Seen { path: string | undefined; socket: Socket; credential: boolean; body: string }
type ProofMode = "right" | "wrong-key" | "replay" | "relay" | "unknown-key" | "forbidden-other" | "server-error" | "absent" | "close-after-proof" | "exact-4kib" | "over-4kib";

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => { resolve(); }); })));
});

/** A loopback listener playing the daemon (or something posing as it) for the proof request, and recording every request it receives. */
async function daemon(mode: ProofMode, key: Buffer = keyOf(CREDENTIAL)): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  let replayed: string | undefined;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      seen.push({ path: req.url, socket: req.socket, credential: req.headers[HEADER] !== undefined, body });
      if (req.url !== PROOF_PATH) { res.end("{}"); return; }
      if (mode === "absent") { res.writeHead(404); res.end("{}"); return; }
      if (mode === "forbidden-other") { res.writeHead(403, { "content-type": "application/json" }); res.end('{"error":"other-error"}'); return; }
      if (mode === "server-error") { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); return; }
      const asked = JSON.parse(body) as { key?: string; nonce?: string };
      if (mode === "unknown-key" || asked.key !== nameOf(key)) { res.writeHead(403, { "content-type": "application/json" }); res.end('{"error":"peer-proof-unknown-key"}'); return; }
      const nonce = asked.nonce ?? "";
      let proof: string;
      if (mode === "wrong-key") proof = answer(keyOf(OTHER_CREDENTIAL), nonce, req.socket);
      else if (mode === "replay") { replayed ??= answer(key, "00".repeat(32), req.socket); proof = replayed; }
      else if (mode === "relay") proof = answer(key, nonce, req.socket, 1); // a valid answer, but for another connection's ends
      else proof = answer(key, nonce, req.socket);
      res.writeHead(200, { "content-type": "application/json", ...(mode === "close-after-proof" ? { connection: "close" } : {}) });
      if (mode === "exact-4kib" || mode === "over-4kib") {
        const targetBytes = mode === "exact-4kib" ? 4 * 1024 : 4 * 1024 + 1;
        const shell = JSON.stringify({ proof, pad: "" });
        const padded = JSON.stringify({ proof, pad: "x".repeat(targetBytes - Buffer.byteLength(shell)) });
        res.end(padded);
        return;
      }
      res.end(JSON.stringify({ proof }));
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, seen };
}

function ownership(owned: boolean): { ownedByCurrentUser: () => boolean; asked: () => number } {
  let asked = 0;
  return { ownedByCurrentUser: () => { asked++; return owned; }, asked: () => asked };
}

const credentialed = { method: "POST", headers: { [HEADER]: CREDENTIAL, "content-type": "application/json" }, body: "{}" };

async function refusal(promise: Promise<Response>): Promise<{ code?: unknown; reason?: unknown; message: string; json: string }> {
  try {
    await (await promise).text();
  } catch (error) {
    const e = error as { code?: unknown; reason?: unknown; message?: string };
    return { code: e.code, reason: e.reason, message: String(e.message), json: JSON.stringify(error, Object.getOwnPropertyNames(error)) };
  }
  throw new Error("expected the credentialed request to be refused");
}

describe("9rjou: the peer proves it is the daemon that minted the credential, on the connection the credential would travel", () => {
  for (const [name, make] of [["home path (trusts loopback today)", verifiedHomeFetch], ["local path (socket owner today)", verifiedLocalFetch]] as const) {
    it(`${name}: a daemon holding the key answers, and the credential follows on that same socket without any socket inspection`, async () => {
      const d = await daemon("right");
      const owner = ownership(false);
      const response = await make(fetch, owner)(`${d.url}/api/x`, credentialed);
      expect(response.status).toBe(200);
      await response.text();
      expect(d.seen.map((s) => [s.path, s.credential])).toEqual([[PROOF_PATH, false], ["/api/x", true]]);
      expect(must(d.seen[0]).socket).toBe(must(d.seen[1]).socket);
      expect(owner.asked()).toBe(0);
    });
  }

  for (const mode of ["wrong-key", "replay", "relay", "unknown-key", "forbidden-other", "server-error"] as const) {
    it(`${mode}: the credential is never sent, the socket owner is not consulted, and the refusal names the failed proof`, async () => {
      const d = await daemon(mode);
      const owner = ownership(true); // even a peer whose socket reads as ours is refused once it fails the proof
      const refused = await refusal(verifiedHomeFetch(fetch, owner)(`${d.url}/api/x`, credentialed));
      expect(refused.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
      expect(refused.reason).toBe(mode === "unknown-key" ? "peer-proof-unknown-credential" : "peer-proof-failed");
      // workspaces-y6h49: the remedy is the one command that replaces a running seat's occupant, run without this seat's credential.
      expect(refused.message).toContain('rig seat launch <seat> --fresh --stop --reason "<why>"');
      expect(refused.message).not.toContain("needs a fresh launch");
      expect(d.seen.filter((s) => s.credential)).toEqual([]);
      expect(d.seen.map((s) => s.path)).toEqual([PROOF_PATH]);
      expect(owner.asked()).toBe(0);
    });
  }

  it("a replayed answer fails for every fresh nonce: two requests in a row are both refused", async () => {
    const d = await daemon("replay");
    for (let i = 0; i < 2; i++) await refusal(verifiedHomeFetch(fetch, ownership(true))(`${d.url}/api/x`, credentialed));
    const nonces = d.seen.map((s) => (JSON.parse(s.body) as { nonce: string }).nonce);
    expect(new Set(nonces).size).toBe(2);
    for (const nonce of nonces) expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(d.seen.filter((s) => s.credential)).toEqual([]);
  });

  it("a peer that closes the connection after a right answer gets no credential on a second connection", async () => {
    const d = await daemon("close-after-proof");
    await refusal(verifiedHomeFetch(fetch, ownership(true))(`${d.url}/api/x`, credentialed));
    expect(d.seen.filter((s) => s.credential)).toEqual([]);
  });

  it("the proof request names the key by its digest and never carries the credential or the key", async () => {
    const d = await daemon("right");
    await (await verifiedHomeFetch(fetch, ownership(false))(`${d.url}/api/x`, credentialed)).text();
    const proofRequest = must(d.seen[0]);
    expect(proofRequest.credential).toBe(false);
    expect(JSON.parse(proofRequest.body)).toEqual({ key: nameOf(keyOf(CREDENTIAL)), nonce: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown });
    expect(proofRequest.body).not.toContain(CREDENTIAL);
    expect(proofRequest.body).not.toContain(keyOf(CREDENTIAL).toString("hex"));
  });

  it("no refusal ever prints the credential or the key", async () => {
    for (const mode of ["wrong-key", "replay", "unknown-key"] as const) {
      const d = await daemon(mode);
      const refused = await refusal(verifiedHomeFetch(fetch, ownership(true))(`${d.url}/api/x`, credentialed));
      for (const secret of [CREDENTIAL, keyOf(CREDENTIAL).toString("hex"), keyOf(CREDENTIAL).toString("base64")]) {
        expect(refused.message).not.toContain(secret);
        expect(refused.json).not.toContain(secret);
      }
    }
  });

  it("normalizes ::ffff: IPv4-mapped addresses in the proof message so dual-stack listeners agree with IPv4 clients (workspaces-ky8mv L701 / 9rjou D8)", () => {
    expect(plainPeerAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(plainPeerAddress("::FFFF:10.0.0.1")).toBe("10.0.0.1");
    expect(plainPeerAddress("127.0.0.1")).toBe("127.0.0.1");
    expect(plainPeerAddress("::1")).toBe("::1");
    const cred = SeatCredential.parse(CREDENTIAL);
    expect(cred).not.toBeNull();
    if (!cred) return;
    const key = PeerProofKey.fromCredential(cred);
    const nonce = PeerProofNonce.fromBytes(Buffer.alloc(32, 0xab));
    const ipv4Ends = { client: { address: "127.0.0.1", port: 54321 }, server: { address: "127.0.0.1", port: 7433 } };
    const mappedEnds = { client: { address: "::ffff:127.0.0.1", port: 54321 }, server: { address: "::ffff:127.0.0.1", port: 7433 } };
    const wrongEnds = { client: { address: "::ffff:127.0.0.2", port: 54321 }, server: { address: "::ffff:127.0.0.1", port: 7433 } };
    expect(key.accepts(nonce, ipv4Ends, key.answer(nonce, mappedEnds))).toBe(true);
    expect(key.accepts(nonce, ipv4Ends, key.answer(nonce, wrongEnds))).toBe(false);
  });

  it("enforces the 4 KiB proof-answer body limit: accepts an exact 4096-byte valid answer and refuses a 4097-byte valid answer (workspaces-ky8mv L702 / 9rjou C6)", async () => {
    const exact = await daemon("exact-4kib");
    const exactOwner = ownership(false);
    const okRes = await verifiedHomeFetch(fetch, exactOwner)(`${exact.url}/api/x`, credentialed);
    expect(okRes.status).toBe(200);
    await okRes.text();
    expect(exact.seen.map((s) => [s.path, s.credential])).toEqual([[PROOF_PATH, false], ["/api/x", true]]);
    expect(exactOwner.asked()).toBe(0);

    const over = await daemon("over-4kib");
    const overOwner = ownership(true);
    const refused = await refusal(verifiedHomeFetch(fetch, overOwner)(`${over.url}/api/x`, credentialed));
    expect(refused.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(refused.reason).toBe("peer-proof-failed");
    expect(over.seen.filter((s) => s.credential)).toEqual([]);
    expect(over.seen.map((s) => s.path)).toEqual([PROOF_PATH]);
    expect(overOwner.asked()).toBe(0);
  });
});

describe("9rjou: a peer with no proof route falls back to the socket-owner check, for one release", () => {
  it("404 on the proof route: the owner check decides (not ours: refused, ours: sent), on the same socket", async () => {
    const d = await daemon("absent");
    const notOurs = ownership(false);
    const refused = await refusal(verifiedHomeFetch(fetch, notOurs)(`${d.url}/api/x`, credentialed));
    expect(refused.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(notOurs.asked()).toBeGreaterThan(0);
    expect(d.seen.filter((s) => s.credential)).toEqual([]);
    const ours = ownership(true);
    await (await verifiedHomeFetch(fetch, ours)(`${d.url}/api/x`, credentialed)).text();
    const sent = d.seen.filter((s) => s.credential);
    expect(sent).toHaveLength(1);
    expect(ours.asked()).toBeGreaterThan(0);
    expect(must(d.seen.at(-2)).path).toBe(PROOF_PATH);
    expect(must(d.seen.at(-2)).socket).toBe(must(sent[0]).socket);
  });
});

describe("9rjou: a request without a seat credential runs no proof (behaviour unchanged)", () => {
  it("no credential at all: sent as before, no proof request, no inspection", async () => {
    const d = await daemon("right");
    const owner = ownership(false);
    await (await verifiedHomeFetch(fetch, owner)(`${d.url}/api/x`, { method: "POST", body: "{}" })).text();
    expect(d.seen.map((s) => s.path)).toEqual(["/api/x"]);
    expect(owner.asked()).toBe(0);
  });
  it("a caller-supplied Authorization alone: no proof (there is no seat key); the existing path decides as before", async () => {
    const d = await daemon("right");
    const auth = { method: "POST", headers: { authorization: "Bearer synthetic-token" }, body: "{}" };
    await (await verifiedHomeFetch(fetch, ownership(false))(`${d.url}/api/x`, auth)).text(); // home path: loopback trusted, as before
    expect(d.seen.map((s) => s.path)).toEqual(["/api/x"]);
    const local = ownership(false);
    const refused = await refusal(verifiedLocalFetch(fetch, local)(`${d.url}/api/y`, auth)); // local path: the socket owner, as before
    expect(refused.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
    expect(local.asked()).toBeGreaterThan(0);
    expect(d.seen.map((s) => s.path)).toEqual(["/api/x"]);
  });
});
