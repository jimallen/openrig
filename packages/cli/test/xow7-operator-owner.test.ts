import http from "node:http";
import { expect, it, vi } from "vitest";
import { DaemonClient, remoteDaemonClient } from "../src/client.js";
import { PEER_PROOF_PATH } from "./helpers/peer-proof-daemon.js";

it("only sends a caller-supplied Authorization to a connection owned by the current user", async () => {
  const seen: (string | undefined)[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === "/operator-probe") seen.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    let own = false;
    const url = `http://localhost.:${String(address.port)}`;
    const client = new DaemonClient(url, { connectionOwnership: { ownedByCurrentUser: () => own } });
    const options = { headers: { Authorization: "Bearer synthetic-operator-token" } };
    await expect(client.get("/operator-probe", options)).rejects.toThrow();
    own = true;
    await client.get("/operator-probe", options);
    own = false;
    const host = remoteDaemonClient((target) => new DaemonClient(target, { connectionOwnership: { ownedByCurrentUser: () => own } }), url);
    await expect(host.get("/operator-probe", options)).rejects.toThrow();
    own = true;
    await host.get("/operator-probe", options);
    expect(seen).toEqual(["Bearer synthetic-operator-token", "Bearer synthetic-operator-token"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("reports a write as unknown when a later redirect fails the ownership check", async () => {
  let requests = 0;
  const server = http.createServer((_request, response) => {
    requests++;
    response.writeHead(307, { location: "/next" });
    response.end();
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    let checks = 0;
    const client = new DaemonClient(`http://localhost.:${String(address.port)}`, {
      connectionOwnership: { ownedByCurrentUser: () => ++checks === 1 },
    });
    await expect(client.post("/first", {}, { headers: { Authorization: "Bearer synthetic-operator-token" } }))
      .rejects.toMatchObject({ writeOutcome: "unknown", causeCode: "ERR_CREDENTIAL_REDIRECT_UNKNOWN" });
    expect(requests).toBe(1);
    expect(checks).toBe(2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("refuses caller bearer on an opaque injected fetch", async () => {
  const opaque = vi.fn<typeof fetch>();
  const client = new DaemonClient("http://203.0.113.1:1", { fetchImpl: opaque });
  await expect(client.get("/operator-probe", { headers: { Authorization: "Bearer synthetic-operator-token" } })).rejects.toThrow();
  expect(opaque).not.toHaveBeenCalled();
});

it("refuses a caller-supplied seat credential on an opaque injected fetch", async () => {
  const opaque = vi.fn<typeof fetch>();
  const client = new DaemonClient("http://203.0.113.1:1", { fetchImpl: opaque });
  await expect(client.get("/operator-probe", { headers: { "X-OpenRig-Seat-Credential": `orseat1_${"A".repeat(43)}` } })).rejects.toThrow();
  expect(opaque).not.toHaveBeenCalled();
});

it("refuses an unverified seat-origin POST before its body reaches the peer", async () => {
  let requests = 0;
  // workspaces-9rjou: the client first asks this peer (not ours) for a peer proof; that request carries neither the credential nor the body.
  const proofAsks: { seat: unknown; body: string }[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === PEER_PROOF_PATH) {
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      request.on("end", () => { proofAsks.push({ seat: request.headers["x-openrig-seat-credential"], body }); response.end("{}"); });
      return;
    }
    requests++;
    response.end("{}");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
  vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", `orseat1_${"A".repeat(43)}`);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const client = new DaemonClient(`http://localhost.:${String(address.port)}`, { homeAddresses: { tailnetAddress: null, recordedHost: "localhost.", port: address.port }, connectionOwnership: { ownedByCurrentUser: () => false } });
    await expect(client.post("/seat-probe", { private: "synthetic-body" })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    expect(requests).toBe(0);
    expect(proofAsks).toHaveLength(1);
    expect(proofAsks[0]?.seat).toBeUndefined();
    expect(proofAsks[0]?.body).not.toContain("synthetic-body");
    expect(proofAsks[0]?.body).not.toContain("orseat1_");
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("does not send a seat-origin POST through an opaque transport", async () => {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
  vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", `orseat1_${"A".repeat(43)}`);
  try {
    const opaque = vi.fn<typeof fetch>();
    const client = new DaemonClient("http://203.0.113.1:7433", { fetchImpl: opaque, homeAddresses: { tailnetAddress: null, recordedHost: "203.0.113.1", port: 7433 } });
    await expect(client.post("/seat-probe", { private: "synthetic-body" })).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    expect(opaque).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});
