import http from "node:http";
import { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { DaemonClient } from "../src/client.js";
import { must } from "./helpers/must.js";

afterEach(() => vi.unstubAllEnvs());

// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the home terminal token is gone. The optional credential a
// loopback request carries is now the seat's launch credential (the one credential DaemonClient adds), so the loopback rows below send
// that and read its header; the rule they pin (loopback needs no uid check, and the socket is never inspected) is unchanged.
const SEAT = "synthetic-b67f-seat-credential";
const seatHeader = SEAT_CREDENTIAL_HEADER.toLowerCase();

it("loopback accepts the optional seat credential without a uid check", async () => {
  let credential: string | string[] | undefined;
  const server = http.createServer((request, response) => {
    credential = request.headers[seatHeader];
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, SEAT);
    const client = new DaemonClient(`http://127.0.0.1:${String(address.port)}`, {
      homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
      connectionOwnership: { ownedByCurrentUser: () => false },
    });
    await client.get("/healthz");
    expect(credential).toBe(SEAT);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("loopback client sends without inspecting the connected socket", async () => {
  let dataSeen = false;
  let credential: string | string[] | undefined;
  const writes = vi.spyOn(Socket.prototype, "write");
  const server = http.createServer((request, response) => {
    credential = request.headers[seatHeader];
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  server.on("connection", (socket) => socket.once("data", () => { dataSeen = true; }));
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, SEAT);
    const observed: { local: { address: string; port: number }; peer: { address: string; port: number } }[] = [];
    const client = new DaemonClient(`http://127.0.0.1:${String(address.port)}`, {
      homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
      connectionOwnership: { ownedByCurrentUser: (socket) => {
        expect(dataSeen).toBe(false);
        expect(writes.mock.contexts.filter((stream) => stream instanceof Socket && stream.remotePort === address.port)).toHaveLength(0);
        observed.push(socket);
        return true;
      } },
    });
    await client.get("/healthz");
    expect(observed).toHaveLength(0);
    expect(credential).toBe(SEAT);
    expect(writes.mock.contexts.some((stream) => stream instanceof Socket && stream.remotePort === address.port)).toBe(true);
  } finally {
    writes.mockRestore();
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("permits exactly one matching established server socket owned by this uid", async () => {
  const { serverOwnedByUser } = await import("../src/connection-ownership.js");
  const local = { address: "127.0.0.1", port: 40000 };
  const peer = { address: "127.0.0.1", port: 7433 };
  const own = { local: peer, remote: local, uid: 1000 };
  expect(serverOwnedByUser({ local, peer }, [own], 1000)).toBe(true);
  expect(serverOwnedByUser({ local, peer }, [], 1000)).toBe(false);
  expect(serverOwnedByUser({ local, peer }, [{ ...own, uid: 2000 }], 1000)).toBe(false);
  expect(serverOwnedByUser({ local, peer }, [own, own], 1000)).toBe(false);
  expect(serverOwnedByUser({ local, peer }, [{ ...own, remote: { ...local, port: 40001 } }], 1000)).toBe(false);
  expect(serverOwnedByUser({ local, peer }, [{ ...own, local: { ...peer, port: 7434 } }], 1000)).toBe(false);
  expect(serverOwnedByUser({ local, peer }, [{ ...own, local: { ...peer, address: "127.0.0.2" } }], 1000)).toBe(false);
  expect(serverOwnedByUser({ local, peer }, [{ ...own, remote: { ...local, address: "127.0.0.2" } }], 1000)).toBe(false);
});

it("ignores listeners and reads established server tuples from Linux IPv4 and IPv6 tables", async () => {
  const { procEstablished, canonicalAddress } = await import("../src/adapters/connection-ownership.js");
  const header = "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode";
  const row = (local: string, remote: string, state: string, uid: number) => `0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${String(uid)} 0 1`;
  const table4 = [header, row("0100007F:1D09", "00000000:0000", "0A", 1000), "1: 0100007F:1D0A 0100007F:9C41 06", row("0100007F:1D09", "0100007F:9C40", "01", 1000)].join("\n");
  const table6 = [header, row("00000000000000000000000001000000:1D09", "00000000000000000000000001000000:9C40", "01", 2000)].join("\n");
  expect(procEstablished([table4, table6], "LE")).toEqual([
    { local: { address: "127.0.0.1", port: 7433 }, remote: { address: "127.0.0.1", port: 40000 }, uid: 1000 },
    { local: { address: "::1", port: 7433 }, remote: { address: "::1", port: 40000 }, uid: 2000 },
  ]);
  const bigEndian = [header, row("7F000001:1D09", "7F000001:9C40", "01", 1000),
    row("00000000000000000000000000000001:1D09", "00000000000000000000000000000001:9C40", "01", 2000)].join("\n");
  expect(procEstablished([bigEndian], "BE")).toEqual([
    { local: { address: "127.0.0.1", port: 7433 }, remote: { address: "127.0.0.1", port: 40000 }, uid: 1000 },
    { local: { address: "::1", port: 7433 }, remote: { address: "::1", port: 40000 }, uid: 2000 },
  ]);
  expect(canonicalAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
  expect(() => procEstablished([header + "\ninvalid"])).toThrow();
});

it("reads lsof established endpoints and refuses malformed observations", async () => {
  const { lsofEstablished, checkedLsofOutput } = await import("../src/adapters/connection-ownership.js");
  expect(lsofEstablished("p10\nu1000\nn127.0.0.1:7433->127.0.0.1:40000\n")).toEqual([
    { local: { address: "127.0.0.1", port: 7433 }, remote: { address: "127.0.0.1", port: 40000 }, uid: 1000 },
  ]);
  // Real macOS `lsof -nP -iTCP@<host>:<port> -sTCP:ESTABLISHED -Fpun` always emits `f<fd>` before every `n` line.
  expect(lsofEstablished(
    "p15926\nu501\nf3\nn127.0.0.1:54434->127.0.0.1:7433\np75123\nu501\nf20\nn127.0.0.1:7433->127.0.0.1:54434\n",
  )).toEqual([
    { local: { address: "127.0.0.1", port: 54434 }, remote: { address: "127.0.0.1", port: 7433 }, uid: 501 },
    { local: { address: "127.0.0.1", port: 7433 }, remote: { address: "127.0.0.1", port: 54434 }, uid: 501 },
  ]);
  expect(lsofEstablished(
    "p98024\nu501\nf4\nn[::1]:55539->[::1]:55538\nf5\nn[::1]:55538->[::1]:55539\n",
  )).toEqual([
    { local: { address: "::1", port: 55539 }, remote: { address: "::1", port: 55538 }, uid: 501 },
    { local: { address: "::1", port: 55538 }, remote: { address: "::1", port: 55539 }, uid: 501 },
  ]);
  expect(lsofEstablished("")).toEqual([]);
  expect(() => checkedLsofOutput({ status: 1, stdout: "", stderr: "" })).toThrow();
  expect(() => checkedLsofOutput({ status: 0, stdout: "", stderr: "warning" })).toThrow();
  expect(checkedLsofOutput({ status: 0, stdout: "p10\nu1000\n", stderr: "" })).toBe("p10\nu1000\n");
  expect(() => lsofEstablished("p10\nn127.0.0.1:7433->127.0.0.1:40000\n")).toThrow();
  expect(() => lsofEstablished("p10\nf3\nu1000\nn127.0.0.1:7433->127.0.0.1:40000\n")).toThrow();
  expect(() => lsofEstablished("f3\np10\nu1000\nn127.0.0.1:7433->127.0.0.1:40000\n")).toThrow();
  expect(() => lsofEstablished("p10\nu1000\nf3\n")).toThrow();
  expect(() => lsofEstablished("p10\nu1000\nf3\nf4\nn127.0.0.1:7433->127.0.0.1:40000\n")).toThrow();
  expect(() => lsofEstablished("p10\nu1000\nf\nn127.0.0.1:7433->127.0.0.1:40000\n")).toThrow();
  expect(() => lsofEstablished("p10\nu1000\nf3 extra\nn127.0.0.1:7433->127.0.0.1:40000\n")).toThrow();
  expect(() => lsofEstablished("p10\nu1000\nn127.0.0.1:7433\n")).toThrow();
  expect(() => lsofEstablished("p10\n")).toThrow();
  expect(() => lsofEstablished("p10\np11\nu1000\n")).toThrow();
  expect(() => lsofEstablished("p10\nu1000\nu2000\n")).toThrow();
});

it("0z7p B2: an lsof f line is a numeric fd only; fcwd and f12u are refused, a numeric fd is read", async () => {
  const { lsofEstablished } = await import("../src/adapters/connection-ownership.js");
  for (const fd of ["fcwd", "f12u"]) {
    expect(() => lsofEstablished(`p10\nu1000\n${fd}\nn127.0.0.1:7433->127.0.0.1:40000\n`), fd).toThrow("Unexpected lsof field");
  }
  expect(lsofEstablished("p10\nu1000\nf12\nn127.0.0.1:7433->127.0.0.1:40000\n")).toEqual([
    { local: { address: "127.0.0.1", port: 7433 }, remote: { address: "127.0.0.1", port: 40000 }, uid: 1000 },
  ]);
});

it("verifies ownership of a live loopback TCP peer through the host OS inspector", async () => {
  const net = await import("node:net");
  const { localConnectionOwnership } = await import("../src/adapters/connection-ownership.js");
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  let accepted: Socket | undefined;
  const acceptedReady: Promise<void> = new Promise((resolve) => {
    server.once("connection", (sock) => { accepted = sock; resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const client = net.createConnection({ host: "127.0.0.1", port: address.port });
  await Promise.all([
    new Promise<void>((resolve, reject) => client.once("error", reject).once("connect", resolve)),
    acceptedReady,
  ]);
  try {
    if (!localConnectionOwnership.inspect) {
      throw new Error("expected localConnectionOwnership.inspect to be defined");
    }
    const verdict = localConnectionOwnership.inspect({
      local: { address: must(client.localAddress, "client.localAddress"), port: must(client.localPort, "client.localPort") },
      peer: { address: must(client.remoteAddress, "client.remoteAddress"), port: must(client.remotePort, "client.remotePort") },
    });
    expect(verdict).toEqual({ ok: true });
  } finally {
    client.destroy();
    accepted?.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("sends to a real loopback peer with the optional seat credential", async () => {
  let credential: string | string[] | undefined;
  const server = http.createServer((request, response) => {
    credential = request.headers[seatHeader];
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, SEAT);
    const client = new DaemonClient(`http://127.0.0.1:${String(address.port)}`, { homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
    await client.get("/healthz");
    expect(credential).toBe(SEAT);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("fails closed on missing, foreign, duplicate, malformed and failed macOS observations", async () => {
  const { connectionOwnership } = await import("../src/adapters/connection-ownership.js");
  const tuple = { local: { address: "127.0.0.1", port: 40000 }, peer: { address: "127.0.0.1", port: 7433 } };
  const row = "n127.0.0.1:7433->127.0.0.1:40000\n";
  const fixture = { platform: "darwin", uid: () => 1000, readTable: () => "", inspectDarwin: () => `p10\nu1000\n${row}` };
  expect(connectionOwnership(fixture).ownedByCurrentUser(tuple)).toBe(true);
  expect(connectionOwnership({ ...fixture, inspectDarwin: () => "" }).ownedByCurrentUser(tuple)).toBe(false);
  expect(connectionOwnership({ ...fixture, inspectDarwin: () => `p10\nu2000\n${row}` }).ownedByCurrentUser(tuple)).toBe(false);
  expect(connectionOwnership({ ...fixture, inspectDarwin: () => `p10\nu1000\n${row}${row}` }).ownedByCurrentUser(tuple)).toBe(false);
  expect(connectionOwnership({ ...fixture, inspectDarwin: () => "p10\nnnot-a-tuple\n" }).ownedByCurrentUser(tuple)).toBe(false);
  expect(connectionOwnership({ ...fixture, inspectDarwin: () => { throw new Error("lsof exit 1"); } }).ownedByCurrentUser(tuple)).toBe(false);
  expect(connectionOwnership({ ...fixture, platform: "unsupported" }).ownedByCurrentUser(tuple)).toBe(false);
});

it("does not write an already-cancelled loopback request", async () => {
  let requests = 0;
  const server = http.createServer((_request, response) => { requests++; response.end("{}"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, SEAT);
    const controller = new AbortController();
    const client = new DaemonClient(`http://127.0.0.1:${String(address.port)}`, {
      homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
      connectionOwnership: { ownedByCurrentUser: () => { controller.abort(); return true; } },
    });
    controller.abort();
    await expect(client.get("/healthz", { signal: controller.signal })).rejects.toThrow();
    expect(requests).toBe(0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("doctor reaches loopback without inspecting ownership, and sends no token (workspaces-06u5)", async () => {
  const { fetchProtectedDoctorHostRows } = await import("../src/commands/doctor.js");
  const seen: (string | undefined)[] = [];
  const server = http.createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ rows: [] }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic-b67f-leftover");
    const base = `http://127.0.0.1:${String(address.port)}`;
    const input = { seatShell: false, runtimes: null };
    const inspected = vi.fn(() => false);
    await fetchProtectedDoctorHostRows(base, input, { ownedByCurrentUser: inspected });
    await fetchProtectedDoctorHostRows(base, input, { ownedByCurrentUser: () => true });
    expect(seen).toEqual([undefined, undefined]);
    expect(inspected).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("follows same-origin loopback redirects without ownership checks", async () => {
  const { verifiedHomeFetch } = await import("../src/verified-home-fetch.js");
  const seen: { path: string | undefined; auth: string | undefined }[] = [];
  const server = http.createServer((request, response) => {
    seen.push({ path: request.url, auth: request.headers.authorization });
    if (request.url === "/first") { response.writeHead(302, { location: "/second" }); response.end(); return; }
    response.writeHead(200); response.end("ok");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    let checks = 0;
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => ++checks === 1 });
    const response = await guarded(`http://127.0.0.1:${String(address.port)}/first`, { headers: { authorization: "Bearer synthetic-b67f" } });
    expect(await response.text()).toBe("ok");
    expect(checks).toBe(0);
    expect(seen).toEqual([{ path: "/first", auth: "Bearer synthetic-b67f" }, { path: "/second", auth: "Bearer synthetic-b67f" }]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("does not forward the home token across a redirect to another origin", async () => {
  const { verifiedHomeFetch } = await import("../src/verified-home-fetch.js");
  let received: { authorization: string | undefined; cookie: string | undefined; proxyAuthorization: string | undefined } | undefined;
  const destination = http.createServer((request, response) => {
    received = { authorization: request.headers.authorization, cookie: request.headers.cookie, proxyAuthorization: request.headers["proxy-authorization"] };
    response.end("ok");
  });
  await new Promise<void>((resolve, reject) => destination.once("error", reject).listen(0, "127.0.0.1", resolve));
  const target = destination.address();
  if (!target || typeof target === "string") throw new Error("Expected destination TCP listener");
  const source = http.createServer((_request, response) => { response.writeHead(302, { location: `http://127.0.0.1:${String(target.port)}/` }); response.end(); });
  await new Promise<void>((resolve, reject) => source.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = source.address();
    if (!address || typeof address === "string") throw new Error("Expected source TCP listener");
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true });
    const response = await guarded(`http://127.0.0.1:${String(address.port)}/`, { headers: { authorization: "Bearer synthetic-b67f", cookie: "synthetic-cookie", "proxy-authorization": "synthetic-proxy" } });
    expect(await response.text()).toBe("ok");
    expect(received).toEqual({ authorization: undefined, cookie: undefined, proxyAuthorization: undefined });
  } finally {
    await Promise.all([new Promise<void>((resolve, reject) => source.close((error) => { if (error) reject(error); else resolve(); })),
      new Promise<void>((resolve, reject) => destination.close((error) => { if (error) reject(error); else resolve(); }))]);
  }
});

it("preserves fetch redirect method rules for 302 and 307", async () => {
  const { verifiedHomeFetch } = await import("../src/verified-home-fetch.js");
  const seen: { path: string | undefined; method: string | undefined; body: string }[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (part: string) => { body += part; });
    request.on("end", () => {
      seen.push({ path: request.url, method: request.method, body });
      if (request.url === "/302" || request.url === "/307") { response.writeHead(Number(request.url.slice(1)), { location: "/done" }); response.end(); return; }
      response.end("ok");
    });
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true });
    for (const route of ["302", "307"]) {
      const response = await guarded(`http://127.0.0.1:${String(address.port)}/${route}`, { method: "post", body: "payload", headers: { authorization: "Bearer synthetic-b67f" } });
      expect(await response.text()).toBe("ok");
    }
    expect(seen).toEqual([
      { path: "/302", method: "POST", body: "payload" }, { path: "/done", method: "GET", body: "" },
      { path: "/307", method: "POST", body: "payload" }, { path: "/done", method: "POST", body: "payload" },
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("checks credentials carried by a Request object", async () => {
  const { verifiedHomeFetch } = await import("../src/verified-home-fetch.js");
  let received: string | undefined;
  const server = http.createServer((request, response) => { received = request.headers.authorization; response.end("ok"); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const input = new Request(`http://127.0.0.1:${String(address.port)}/`, { headers: { authorization: "Bearer synthetic-b67f" } });
    const response = await verifiedHomeFetch(fetch, { ownedByCurrentUser: () => false })(input);
    expect(await response.text()).toBe("ok");
    expect(received).toBe("Bearer synthetic-b67f");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("honors manual and error redirect modes", async () => {
  const { verifiedHomeFetch } = await import("../src/verified-home-fetch.js");
  let requests = 0;
  const server = http.createServer((_request, response) => { requests++; response.writeHead(302, { location: "/next" }); response.end(); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const guarded = verifiedHomeFetch(fetch, { ownedByCurrentUser: () => true });
    const url = `http://127.0.0.1:${String(address.port)}/`;
    const headers = { authorization: "Bearer synthetic-b67f" };
    expect((await guarded(url, { headers, redirect: "manual" })).status).toBe(302);
    await expect(guarded(url, { headers, redirect: "error" })).rejects.toThrow();
    expect(requests).toBe(2);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});
