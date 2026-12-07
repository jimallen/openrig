import http from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionOwnership, InspectionReason, WithheldReason } from "../src/connection-ownership.js";
import { Command } from "commander";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError, transportErrorMayHaveArrived } from "../src/client.js";
import { renderDaemonTransportError, runProgram } from "../src/cli-error.js";
import { realDeps } from "../src/commands/daemon.js";
import { sendCommand } from "../src/commands/send.js";
import { queueCommand } from "../src/commands/queue.js";
import { healthCommand } from "../src/commands/health.js";
import { runRemoteHttpOp } from "../src/remote-host-ops.js";
import { PeerUidUnverifiedError } from "../src/peer-uid-unverified.js";
import { verifiedLocalFetch } from "../src/verified-home-fetch.js";
import type { LifecycleDeps } from "../src/daemon-lifecycle.js";

const FAKE_CREDENTIAL = "orseat1_" + "V".repeat(43);

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubSeatEnv(): void {
  vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", FAKE_CREDENTIAL);
  vi.stubEnv("OPENRIG_SESSION", "");
  vi.stubEnv("RIGGED_SESSION", "");
  vi.stubEnv("OPENRIG_URL", "");
  vi.stubEnv("RIGGED_URL", "");
}

function fakeOwnership(reason: InspectionReason): ConnectionOwnership {
  return {
    ownedByCurrentUser: () => false,
    lastInspection: () => ({ ok: false, reason }),
    inspect: () => ({ ok: false, reason }),
  };
}

function fakeLifecycleDeps(port?: number): LifecycleDeps {
  const stateJson = port === undefined ? null : JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" });
  return {
    ...realDeps(),
    fetch: () => Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ status: "ok", pid: process.pid })),
      json: () => Promise.resolve({ status: "ok", pid: process.pid }),
    }),
    fetchListenerHealth: () => Promise.reject(new Error("unused")),
    exists: () => stateJson !== null,
    readFile: () => stateJson,
    readStateFile: () => stateJson,
    isProcessAlive: () => true,
    processLiveness: () => "alive",
  };
}

interface TestServer {
  url: string;
  port: number;
  sendHits: number;
  healthzHits: number;
  healthzHeaders: Array<http.IncomingHttpHeaders>;
  close: () => Promise<void>;
}

async function startServer(
  onHealthz: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TestServer> {
  const openSockets = new Set<Socket>();
  const state: TestServer = {
    url: "",
    port: 0,
    sendHits: 0,
    healthzHits: 0,
    healthzHeaders: [],
    close: async () => {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      state.healthzHits += 1;
      state.healthzHeaders.push({ ...req.headers });
      onHealthz(req, res);
      return;
    }
    if (req.url === "/api/transport/send") {
      state.sendHits += 1;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP listener");
  state.port = address.port;
  state.url = `http://127.0.0.1:${address.port}`;
  return state;
}

function makeUnverifiedClient(
  url: string,
  reason: WithheldReason,
  opts: { realVerifiedFetch?: boolean; timeoutMs?: number; retryBudgetMs?: number } = {},
): DaemonClient {
  const inspectionReason: InspectionReason =
    reason === "socket-coordinates-missing" || reason === "cross-origin-redirect"
      ? "inspection-unavailable"
      : reason;
  const ownership = fakeOwnership(inspectionReason);
  const protectFetch = opts.realVerifiedFetch
    ? (transport: typeof fetch, own: ConnectionOwnership) =>
        verifiedLocalFetch(transport, own, { isLocal: () => true }, false, undefined, opts.retryBudgetMs ?? 120)
    : () => () => Promise.reject(new PeerUidUnverifiedError(new URL(url).origin, false, reason));
  return new DaemonClient(url, {
    fetchImpl: (input, init) => fetch(input, init),
    timeoutMs: opts.timeoutMs ?? 200,
    homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
    connectionOwnership: ownership,
    protectFetch,
  });
}

describe("workspaces-vgjv: stalled daemon diagnosis on credential ownership refusal", () => {
  it("reclassifies no-matching-socket and inspection-timeout as a provably-not-sent DaemonTimeoutError when /healthz is unresponsive, while keeping ERR_CREDENTIAL_OWNER_UNVERIFIED when /healthz responds or on uid-mismatch", async () => {
    stubSeatEnv();

    // 1. Stalled daemon (/healthz never responds) + real verifiedLocalFetch:
    //    both inspection-timeout and no-matching-socket must reclassify as provably-not-sent DaemonTimeoutError.
    const stalled = await startServer(() => {
      // Intentionally hold connection open without sending response headers.
    });
    try {
      for (const [reason, timeoutMs] of [
        ["inspection-timeout", 400],
        ["no-matching-socket", 400],
      ] as const) {
        const client = makeUnverifiedClient(stalled.url, reason, { realVerifiedFetch: true, timeoutMs, retryBudgetMs: 120 });
        let caught: unknown;
        try {
          await client.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DaemonTimeoutError);
        if (!(caught instanceof DaemonTimeoutError)) throw new Error("expected DaemonTimeoutError");
        expect(caught.provablyNotSent).toBe(true);
        expect(caught.causeCode).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
        expect(caught.message).toContain(reason);
        expect(caught.message).toContain("/healthz");

        const errLines: string[] = [];
        const rendered = renderDaemonTransportError(caught, {
          out: () => {},
          err: (line) => errLines.push(line),
          json: false,
        });
        expect(rendered).toBe(true);
        const text = errLines.join("\n");
        expect(text).toContain("not sent");
        expect(text).toContain("not an ownership mismatch");
        expect(text).not.toContain("outcome is UNKNOWN");
      }

      expect(stalled.sendHits).toBe(0);
      expect(stalled.healthzHits).toBe(2);
      for (const headers of stalled.healthzHeaders) {
        expect(headers["x-openrig-seat-credential"]).toBeUndefined();
        expect(headers["authorization"]).toBeUndefined();
      }

      // 2. Negative control: uid-mismatch against the SAME stalled daemon must stay PeerUidUnverifiedError with 0 /healthz probes.
      const beforeMismatchProbes = stalled.healthzHits;
      const mismatchClient = makeUnverifiedClient(stalled.url, "uid-mismatch", { realVerifiedFetch: true, timeoutMs: 200 });
      let mismatchErr: unknown;
      try {
        await mismatchClient.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" });
      } catch (err) {
        mismatchErr = err;
      }
      expect(mismatchErr).toBeInstanceOf(PeerUidUnverifiedError);
      if (!(mismatchErr instanceof PeerUidUnverifiedError)) throw new Error("expected PeerUidUnverifiedError");
      expect(mismatchErr.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
      expect(mismatchErr.reason).toBe("uid-mismatch");
      expect(stalled.healthzHits).toBe(beforeMismatchProbes);
      expect(stalled.sendHits).toBe(0);
    } finally {
      await stalled.close();
    }

    // 3. Negative control: responding daemon (/healthz 200) must keep PeerUidUnverifiedError for both reasons.
    const healthy = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok" }));
    });
    try {
      for (const reason of ["inspection-timeout", "no-matching-socket"] as const) {
        const client = makeUnverifiedClient(healthy.url, reason, { timeoutMs: 300 });
        let caught: unknown;
        try {
          await client.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(PeerUidUnverifiedError);
        if (!(caught instanceof PeerUidUnverifiedError)) throw new Error("expected PeerUidUnverifiedError");
        expect(caught.code).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
        expect(caught.reason).toBe(reason);
      }
      expect(healthy.sendHits).toBe(0);
      expect(healthy.healthzHits).toBe(2);
    } finally {
      await healthy.close();
    }
  });

  it.each<WithheldReason>([
    "uid-mismatch",
    "ambiguous-socket",
    "inspection-nonzero",
    "inspection-stderr",
    "inspection-spawn-failed",
    "inspection-unavailable",
    "socket-coordinates-missing",
    "cross-origin-redirect",
  ])("never reclassifies or probes /healthz for non-stall reason %s", async (reason) => {
    stubSeatEnv();
    const stalled = await startServer(() => {
      // Never responds.
    });
    try {
      const client = makeUnverifiedClient(stalled.url, reason, { timeoutMs: 150 });
      let caught: unknown;
      try {
        await client.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PeerUidUnverifiedError);
      if (!(caught instanceof PeerUidUnverifiedError)) throw new Error("expected PeerUidUnverifiedError");
      expect(caught.reason).toBe(reason);
      expect(stalled.healthzHits).toBe(0);
      expect(stalled.sendHits).toBe(0);
    } finally {
      await stalled.close();
    }
  });

  it("never carries seat credential or Authorization header on the /healthz diagnostic probe", async () => {
    stubSeatEnv();
    const stalled = await startServer(() => {
      // Never responds.
    });
    try {
      const client = makeUnverifiedClient(stalled.url, "inspection-timeout", { timeoutMs: 150 });
      await expect(
        client.post(
          "/api/transport/send",
          { target: "exec-cos@eztrack", text: "ping" },
          { headers: { Authorization: "Bearer synthetic-caller-token" } },
        ),
      ).rejects.toBeInstanceOf(DaemonTimeoutError);

      expect(stalled.healthzHits).toBe(1);
      expect(stalled.sendHits).toBe(0);
      expect(stalled.healthzHeaders[0]?.["x-openrig-seat-credential"]).toBeUndefined();
      expect(stalled.healthzHeaders[0]?.["authorization"]).toBeUndefined();
    } finally {
      await stalled.close();
    }
  });

  it("never follows a redirect on the /healthz probe and keeps ERR_CREDENTIAL_OWNER_UNVERIFIED on any HTTP response", async () => {
    stubSeatEnv();
    let trapHits = 0;
    const trap = await startServer((_req, res) => {
      trapHits += 1;
      res.writeHead(200).end("trap");
    });
    const redirecting = await startServer((_req, res) => {
      res.writeHead(302, { location: `${trap.url}/healthz` }).end();
    });
    const errorStatus = await startServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "busy" }));
    });
    try {
      for (const srv of [redirecting, errorStatus]) {
        const client = makeUnverifiedClient(srv.url, "no-matching-socket", { timeoutMs: 300 });
        await expect(
          client.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" }),
        ).rejects.toBeInstanceOf(PeerUidUnverifiedError);
        expect(srv.healthzHits).toBe(1);
        expect(srv.sendHits).toBe(0);
      }
      expect(trapHits).toBe(0);
    } finally {
      await redirecting.close();
      await errorStatus.close();
      await trap.close();
    }
  });

  it("reclassifies ECONNREFUSED on /healthz probe as a provably-not-sent DaemonConnectionError", async () => {
    stubSeatEnv();
    const dead = await startServer((_req, res) => res.writeHead(200).end("ok"));
    const deadUrl = dead.url;
    await dead.close();

    const client = makeUnverifiedClient(deadUrl, "no-matching-socket", { timeoutMs: 300 });
    let caught: unknown;
    try {
      await client.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DaemonConnectionError);
    expect(caught).not.toBeInstanceOf(DaemonTimeoutError);
    if (!(caught instanceof DaemonConnectionError)) throw new Error("expected DaemonConnectionError");
    expect(caught.provablyNotSent).toBe(true);
    expect(caught.causeCode).toBe("ECONNREFUSED");
  });

  it("preserves PeerUidUnverifiedError when the /healthz probe fails with a non-timeout, non-refused error", async () => {
    stubSeatEnv();
    const resetServer = await startServer((req) => {
      req.socket.destroy();
    });
    try {
      const client = makeUnverifiedClient(resetServer.url, "inspection-timeout", { timeoutMs: 300 });
      await expect(
        client.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" }),
      ).rejects.toBeInstanceOf(PeerUidUnverifiedError);
      expect(resetServer.sendHits).toBe(0);
    } finally {
      await resetServer.close();
    }
  });

  it("preserves unknown-outcome rendering for regular post-send DaemonTimeoutError while rendering provably-not-sent timeout honestly in json and human modes", () => {
    const postSend = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: timed out");
    const postSendLines: string[] = [];
    expect(renderDaemonTransportError(postSend, { out: () => {}, err: (l) => postSendLines.push(l), json: false })).toBe(true);
    expect(postSendLines.join("\n")).toContain("outcome is UNKNOWN");

    const preSend = new DaemonTimeoutError(
      "The OpenRig daemon at http://127.0.0.1:7433 did not respond in time (socket owner verification failed with no-matching-socket and /healthz timed out after 1000ms); credential and request were not sent.",
      "ERR_CREDENTIAL_OWNER_UNVERIFIED",
    );
    preSend.provablyNotSent = true;
    const jsonOut: string[] = [];
    expect(renderDaemonTransportError(preSend, { out: (l) => jsonOut.push(l), err: () => {}, json: true })).toBe(true);
    const parsed: unknown = JSON.parse(jsonOut[0] ?? "");
    if (typeof parsed !== "object" || parsed === null || !("error" in parsed)) throw new Error("expected error JSON envelope");
    const errObj = parsed.error;
    if (typeof errObj !== "object" || errObj === null) throw new Error("expected error object");
    expect("fact" in errObj && errObj.fact).toBe(preSend.message);
    expect("consequence" in errObj && typeof errObj.consequence === "string" && errObj.consequence).toContain("not sent");
    expect("action" in errObj && typeof errObj.action === "string" && errObj.action).toContain("not an ownership mismatch");
    expect("causeCode" in errObj && errObj.causeCode).toBe("ERR_CREDENTIAL_OWNER_UNVERIFIED");
  });

  it("does not probe /healthz or reclassify when the caller signal is already aborted", async () => {
    stubSeatEnv();
    const stalled = await startServer(() => {
      // Never responds.
    });
    try {
      const controller = new AbortController();
      const ownership = fakeOwnership("inspection-timeout");
      const client = new DaemonClient(stalled.url, {
        fetchImpl: (input, init) => fetch(input, init),
        timeoutMs: 200,
        homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
        connectionOwnership: ownership,
        protectFetch: () => () => {
          controller.abort(new Error("caller canceled"));
          return Promise.reject(new PeerUidUnverifiedError(new URL(stalled.url).origin, false, "inspection-timeout"));
        },
      });
      await expect(
        client.post("/api/transport/send", { target: "exec-cos@eztrack", text: "ping" }, { signal: controller.signal }),
      ).rejects.toBeInstanceOf(PeerUidUnverifiedError);
      expect(stalled.healthzHits).toBe(0);
    } finally {
      await stalled.close();
    }
  });

  it("pins transportErrorMayHaveArrived and CLI surfaces (send, queue, health, remote-host-ops) for provably-not-sent DaemonTimeoutError", async () => {
    stubSeatEnv();

    const preSendTimeout = new DaemonTimeoutError(
      "The OpenRig daemon at http://127.0.0.1:7433 did not respond in time (socket owner verification failed with no-matching-socket and /healthz timed out after 1000ms); credential and request were not sent.",
      "ERR_CREDENTIAL_OWNER_UNVERIFIED",
    );
    preSendTimeout.provablyNotSent = true;
    const postSendTimeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: timed out");

    expect(transportErrorMayHaveArrived(preSendTimeout)).toBe(false);
    expect(transportErrorMayHaveArrived(postSendTimeout)).toBe(true);

    const stalled = await startServer(() => {
      // Never responds.
    });
    try {
      vi.stubEnv("OPENRIG_URL", stalled.url);
      const sendLogs: string[] = [];
      const origErr = console.error;
      const origLog = console.log;
      const origCode = process.exitCode;
      process.exitCode = undefined;
      console.error = (...args: unknown[]) => sendLogs.push(args.join(" "));
      console.log = (...args: unknown[]) => sendLogs.push(args.join(" "));
      try {
        const prog = new Command();
        prog.addCommand(sendCommand({
          lifecycleDeps: fakeLifecycleDeps(),
          clientFactory: (baseUrl) => makeUnverifiedClient(baseUrl, "inspection-timeout", { timeoutMs: 150 }),
        }));
        await prog.parseAsync(["node", "rig", "send", "exec-cos@eztrack", "hello"]);
      } finally {
        console.error = origErr;
        console.log = origLog;
        process.exitCode = origCode;
      }
      const sendText = sendLogs.join("\n");
      expect(sendText).toContain("The message was not sent.");
      expect(sendText).not.toContain("Delivery UNCONFIRMED");
      expect(stalled.sendHits).toBe(0);

      // 2. rig queue update against stalled server -> renders "not sent", never prints INDETERMINATE.
      vi.stubEnv("OPENRIG_URL", "");
      vi.stubEnv("OPENRIG_HOME", "");
      vi.stubEnv("OPENRIG_SESSION_NAME", "verify-sec@eztrack@stu");
      const queueStderr: string[] = [];
      const queueOut: string[] = [];
      const origErr2 = console.error;
      console.error = (...args: unknown[]) => queueStderr.push(args.join(" "));
      let queueExit = 0;
      try {
        const prog = new Command();
        prog.addCommand(queueCommand({
          lifecycleDeps: fakeLifecycleDeps(stalled.port),
          clientFactory: (baseUrl) => makeUnverifiedClient(baseUrl, "inspection-timeout", { timeoutMs: 150 }),
        }));
        queueExit = await runProgram(prog, ["node", "rig", "queue", "update", "qitem-1", "--note", "hi"], {
          out: (l) => queueOut.push(l),
          err: (l) => queueStderr.push(l),
          exit: () => {},
        });
      } finally {
        console.error = origErr2;
      }
      expect(queueExit).toBe(1);
      const queueText = queueStderr.join("\n");
      expect(queueText).toContain("not sent");
      expect(queueText).not.toContain("INDETERMINATE");

      // 3. rig health diagnose (write route with writeRecheck) against stalled server -> NOT unknown-outcome.
      const healthLogs: string[] = [];
      const origLog3 = console.log;
      const origErr3 = console.error;
      const origCode3 = process.exitCode;
      process.exitCode = undefined;
      console.log = (...args: unknown[]) => healthLogs.push(args.join(" "));
      console.error = (...args: unknown[]) => healthLogs.push(args.join(" "));
      try {
        const prog = new Command();
        prog.addCommand(healthCommand({
          lifecycleDeps: fakeLifecycleDeps(stalled.port),
          clientFactory: (baseUrl) => makeUnverifiedClient(baseUrl, "inspection-timeout", { timeoutMs: 150 }),
          resolveIdentity: () => null,
        }));
        await prog.parseAsync(["node", "rig", "health", "diagnose", "--json"]);
      } finally {
        console.log = origLog3;
        console.error = origErr3;
        process.exitCode = origCode3;
      }
      const healthText = healthLogs.join("\n");
      expect(healthText).not.toContain("write_outcome_unknown");
      expect(healthText).not.toContain("outcome is unknown");

      // 4. remote-host-ops: provablyNotSent DaemonTimeoutError -> outcomeUnknown undefined; post-send -> outcomeUnknown true.
      class RejectingClient extends DaemonClient {
        constructor(url: string, private readonly err: Error) {
          super(url);
        }
        override post<T = unknown>(): Promise<{ status: number; data: T }> {
          return Promise.reject(this.err);
        }
      }
      const hostEntry = { id: "stu", url: stalled.url, transport: "http" as const };
      const preSendRemote = await runRemoteHttpOp("stu", "POST", "/api/transport/send", { text: "hi" }, {
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [hostEntry] } }),
        clientFactory: (url) => new RejectingClient(url, preSendTimeout),
      }, {});
      expect(preSendRemote.ok).toBe(false);
      expect(preSendRemote.error).toContain("credential and request were not sent");
      expect(preSendRemote.outcomeUnknown).toBeUndefined();

      const postSendRemote = await runRemoteHttpOp("stu", "POST", "/api/transport/send", { text: "hi" }, {
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [hostEntry] } }),
        clientFactory: (url) => new RejectingClient(url, postSendTimeout),
      }, {});
      expect(postSendRemote.ok).toBe(false);
      expect(postSendRemote.outcomeUnknown).toBe(true);
    } finally {
      await stalled.close();
    }
  });
});
