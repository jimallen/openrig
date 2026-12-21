// workspaces-xzed4: a peer proof that never finished (the daemon was slow, or the connection went away first) is not a failed proof.
// The credential is withheld exactly as before; only the reason, and what the reader is told to do, differ. A peer that answers, but
// wrongly, or that does not know the credential, keeps the refusal it had (9rjou-peer-proof.test.ts pins those too).
import { createHash, createHmac } from "node:crypto";
import net from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { verifiedHomeFetch, verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";

const CREDENTIAL = `orseat1_${"A".repeat(20)}synthetic${"b".repeat(14)}`; // a well-formed, synthetic seat credential
const HEADER = "x-openrig-seat-credential";
const BUDGET_MS = 250;

type Answer = (socket: Socket, request: string) => void;

const servers: net.Server[] = [];
const sockets: Set<Socket> = new Set();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.close(() => { resolve(); }); })));
});

/** A raw loopback listener: it records every byte it receives and answers each request with the next of the answers (the last repeats). */
async function peer(...answers: Answer[]): Promise<{ url: string; received: () => string; connections: () => number }> {
  let received = "";
  let connections = 0;
  let asked = 0;
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on("error", () => { /* a reset is part of the scenario */ });
    let pending = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
      pending += chunk.toString("latin1");
      const headEnd = pending.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const length = Number(/content-length: (\d+)/i.exec(pending)?.[1] ?? "0");
      if (pending.length < headEnd + 4 + length) return;
      const request = pending;
      pending = "";
      const answer = answers[Math.min(asked++, answers.length - 1)];
      answer?.(socket, request);
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}`, received: () => received, connections: () => connections };
}

const reply = (status: string, body: string, extra = ""): string =>
  `HTTP/1.1 ${status}\r\ncontent-type: application/json\r\ncontent-length: ${String(Buffer.byteLength(body))}\r\n${extra}\r\n${body}`;

/** The right answer, computed from node:crypto and the wire format, not from the code under test. */
function rightProof(socket: Socket, request: string): string {
  const asked = JSON.parse(request.slice(request.indexOf("\r\n\r\n") + 4)) as { nonce: string };
  const key = createHash("sha256").update(CREDENTIAL).digest();
  const ends = `client=${String(socket.remoteAddress)}:${String(socket.remotePort)}\nserver=${String(socket.localAddress)}:${String(socket.localPort)}`;
  return JSON.stringify({ proof: createHmac("sha256", key).update(`openrig-peer-proof/1\nnonce=${asked.nonce}\n${ends}`).digest("hex") });
}
const proves: Answer = (socket, request) => { socket.write(reply("200 OK", rightProof(socket, request))); };

const silent: Answer = () => { /* a stalled event loop: the connection is open and nothing comes back */ };
const headersOnly: Answer = (socket) => { socket.write("HTTP/1.1 200 OK\r\ncontent-length: 80\r\n\r\n{"); };
/** One header byte at a time, each well inside the budget: an idle timer never fires, a deadline does. */
const trickle: Answer = (socket) => {
  socket.write("HTTP/1.1 200 OK\r\nx-slow: ");
  const timer = setInterval(() => { if (socket.destroyed) clearInterval(timer); else socket.write("a"); }, 40);
  socket.once("close", () => { clearInterval(timer); });
};
const closes: Answer = (socket) => { socket.end(); };
const resets: Answer = (socket) => { socket.resetAndDestroy(); };
const closesMidBody: Answer = (socket) => { socket.end("HTTP/1.1 200 OK\r\ncontent-length: 80\r\n\r\n{"); };
const resetsMidBody: Answer = (socket) => {
  socket.write("HTTP/1.1 200 OK\r\ncontent-length: 80\r\n\r\n{", () => { setTimeout(() => { socket.resetAndDestroy(); }, 30); });
};
const answersWith = (status: string, body: string): Answer => (socket) => { socket.write(reply(status, body)); };

const owner = (): { ownedByCurrentUser: () => boolean; asked: () => number } => {
  let asked = 0;
  return { ownedByCurrentUser: () => { asked++; return true; }, asked: () => asked };
};
const credentialed = { method: "POST", headers: { [HEADER]: CREDENTIAL, "content-type": "application/json" }, body: "{}" };

async function refusal(promise: Promise<Response>): Promise<{ code?: unknown; reason?: unknown; message: string }> {
  try {
    await (await promise).text();
  } catch (error) {
    const e = error as { code?: unknown; reason?: unknown; message?: string };
    return { code: e.code, reason: e.reason, message: String(e.message) };
  }
  throw new Error("expected the credentialed request to be refused");
}

describe("xzed4: a proof that did not finish is a stalled daemon, not a failed proof", () => {
  for (const [name, answer, reason] of [
    ["the peer never answers", silent, "peer-proof-timeout"],
    ["the peer sends headers and stalls in the body", headersOnly, "peer-proof-timeout"],
    ["the peer trickles bytes past the deadline", trickle, "peer-proof-timeout"],
    ["the peer closes without answering", closes, "peer-proof-connection-lost"],
    ["the peer resets without answering", resets, "peer-proof-connection-lost"],
    ["the peer closes mid-body", closesMidBody, "peer-proof-connection-lost"],
    ["the peer resets mid-body", resetsMidBody, "peer-proof-connection-lost"],
  ] as const) {
    it(`${name}: ${reason}, and nothing was sent`, async () => {
      const p = await peer(answer);
      const o = owner();
      const started = Date.now();
      const refused = await refusal(verifiedHomeFetch(fetch, o, undefined, BUDGET_MS)(`${p.url}/api/x`, credentialed));
      expect(refused).toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason });
      expect(refused.message).toContain("The credential and request were not sent.");
      expect(refused.message).toContain("Repeat the command");
      // The two readings that sent a seat away for good: another instance, or a revoked credential.
      expect(refused.message).not.toContain("did not prove");
      expect(refused.message).not.toContain("revoked");
      expect(refused.message).not.toContain("rig seat launch");
      expect(Date.now() - started).toBeLessThan(5_000); // inside the caller's budget, not the 10 s default
      expect(p.received()).not.toContain(CREDENTIAL);
      expect(p.received()).not.toContain("/api/x");
      expect(p.connections()).toBe(1);
      expect(o.asked()).toBe(0); // an unfinished proof never falls back to the socket owner
    });
  }

  it("the local path reports it the same way", async () => {
    const p = await peer(silent);
    const refused = await refusal(verifiedLocalFetch(fetch, owner(), undefined, false, undefined, BUDGET_MS)(`${p.url}/api/x`, credentialed));
    expect(refused).toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "peer-proof-timeout" });
    expect(p.received()).not.toContain(CREDENTIAL);
  });

  it("a right answer that arrives after the deadline gets no credential", async () => {
    const p = await peer((socket, request) => { setTimeout(() => { if (!socket.destroyed) proves(socket, request); }, BUDGET_MS + 150); });
    const refused = await refusal(verifiedHomeFetch(fetch, owner(), undefined, BUDGET_MS)(`${p.url}/api/x`, credentialed));
    expect(refused.reason).toBe("peer-proof-timeout");
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(p.received()).not.toContain(CREDENTIAL);
  });

  it("the deadline covers the proof only: a slow reply to the request itself is not cut short", async () => {
    const p = await peer(proves, (socket) => { setTimeout(() => { socket.write(reply("200 OK", "{}")); }, BUDGET_MS + 150); });
    const response = await verifiedHomeFetch(fetch, owner(), undefined, BUDGET_MS)(`${p.url}/api/x`, credentialed);
    expect(await response.text()).toBe("{}");
    expect(p.received()).toContain(CREDENTIAL);
    expect(p.connections()).toBe(1);
  });

  it("a finished proof leaves no deadline running, so a command that is done can exit at once", async () => {
    const timers = (): number => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const p = await peer(proves, (socket) => { socket.end(reply("200 OK", "{}", "connection: close\r\n")); });
    const before = timers();
    await (await verifiedHomeFetch(fetch, owner(), undefined, 9_000)(`${p.url}/api/x`, credentialed)).text();
    expect(timers()).toBeLessThanOrEqual(before);
  });

  it("a reset after the credential was sent stays a plain connection failure: its outcome is unknown, never 'not sent'", async () => {
    const p = await peer(proves, resets);
    const refused = await refusal(verifiedHomeFetch(fetch, owner(), undefined, BUDGET_MS)(`${p.url}/api/x`, credentialed));
    expect(p.received()).toContain(CREDENTIAL);
    expect(refused.message).toBe("fetch failed");
    expect(refused.reason).toBeUndefined();
  });

  it("a caller's abort during the proof is the caller's abort, not a stall", async () => {
    const p = await peer(silent);
    const controller = new AbortController();
    setTimeout(() => { controller.abort(new Error("caller gave up")); }, 50);
    const refused = await refusal(verifiedHomeFetch(fetch, owner(), undefined, 5_000)(`${p.url}/api/x`, { ...credentialed, signal: controller.signal }));
    expect(refused.message).toBe("caller gave up");
    expect(p.received()).not.toContain(CREDENTIAL);
  });

  it("after a redirect the earlier request did reach a server, so an unfinished second proof is an unknown outcome", async () => {
    const p = await peer(proves, (socket) => { socket.end(reply("307 Temporary Redirect", "", "location: /api/y\r\nconnection: close\r\n")); }, closes);
    const refused = await refusal(verifiedHomeFetch(fetch, owner(), undefined, BUDGET_MS)(`${p.url}/api/x`, credentialed));
    expect(refused.code).toBe("ERR_CREDENTIAL_REDIRECT_UNKNOWN");
    expect(p.received()).not.toContain("POST /api/y");
  });
});

const WRONG_PROOF = JSON.stringify({ proof: "0".repeat(64) });
describe("xzed4: a proof the peer did answer, but not rightly, refuses as before", () => {
  const cases: readonly (readonly [name: string, answer: Answer, reason: string])[] = [
    ["a wrong proof", answersWith("200 OK", WRONG_PROOF), "peer-proof-failed"],
    ["an unreadable body", answersWith("200 OK", "not json"), "peer-proof-failed"],
    ["a server error", answersWith("500 Internal Server Error", "{}"), "peer-proof-failed"],
    ["a wrong proof, then a close", (socket) => { socket.end(reply("200 OK", WRONG_PROOF)); }, "peer-proof-failed"],
    ["bytes that are not HTTP", (socket) => { socket.end("SSH-2.0-OpenSSH_9.6\r\n"); }, "peer-proof-failed"],
    ["an unknown credential", answersWith("403 Forbidden", '{"error":"peer-proof-unknown-key"}'), "peer-proof-unknown-credential"],
  ];
  for (const [name, answer, reason] of cases) {
    it(`${name}: ${reason}`, async () => {
      const p = await peer(answer);
      const refused = await refusal(verifiedHomeFetch(fetch, owner(), undefined, BUDGET_MS)(`${p.url}/api/x`, credentialed));
      expect(refused).toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason });
      expect(refused.message).toContain("did not prove");
      expect(p.received()).not.toContain(CREDENTIAL);
    });
  }
});
