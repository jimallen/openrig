import http from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionOwnership, InspectionReason, WithheldReason } from "../src/connection-ownership.js";
import { Command } from "commander";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError, transportErrorMayHaveArrived, type DaemonResponse } from "../src/client.js";
import { renderDaemonTransportError, runProgram } from "../src/cli-error.js";
import { realDeps } from "../src/commands/daemon.js";
import { sendCommand } from "../src/commands/send.js";
import { queueCommand } from "../src/commands/queue.js";
import { healthCommand } from "../src/commands/health.js";
import { seatCommand } from "../src/commands/seat.js";
import { startCommand } from "../src/commands/start.js";
import { upCommand } from "../src/commands/up.js";
import { launchAcceptedFreshSeats } from "../src/fresh-seat-accept.js";
import { runRemoteHttpOp } from "../src/remote-host-ops.js";
import { PeerUidUnverifiedError } from "../src/peer-uid-unverified.js";
import { verifiedLocalFetch } from "../src/verified-home-fetch.js";
import type { LifecycleDeps } from "../src/daemon-lifecycle.js";
import { answersPeerProof, lacksPeerProofRoute } from "./helpers/peer-proof-daemon.js";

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
  healthzHeaders: http.IncomingHttpHeaders[];
  close: () => Promise<void>;
}

async function startServer(
  onHealthz: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TestServer> {
  const openSockets: Set<Socket> = new Set();
  const state: TestServer = {
    url: "",
    port: 0,
    sendHits: 0,
    healthzHits: 0,
    healthzHeaders: [],
    close: async () => {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve, reject) => server.close((err) => { if (err) reject(err); else resolve(); }));
    },
  };
  const server = http.createServer((req, res) => {
    // workspaces-9rjou: a daemon without the proof route, so the socket-owner check this file pins decides (the one-release fallback).
    if (lacksPeerProofRoute(req, res)) return;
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
  state.url = `http://127.0.0.1:${String(address.port)}`;
  return state;
}

function makeUnverifiedClient(
  url: string,
  reason: WithheldReason,
  opts: { realVerifiedFetch?: boolean; timeoutMs?: number; retryBudgetMs?: number } = {},
): DaemonClient {
  const inspectionReason: InspectionReason =
    reason === "socket-coordinates-missing" || reason === "cross-origin-redirect" || reason === "peer-proof-failed" || reason === "peer-proof-unknown-credential"
      || reason === "peer-proof-timeout" || reason === "peer-proof-connection-lost"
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
  it("retries a provably unsent stalled send twice and delivers exactly once", async () => {
    stubSeatEnv();
    const server = await startServer(() => { /* noop */ });
    const messages: string[] = [];
    const oldLog = console.log;
    const oldError = console.error;
    const oldCode = process.exitCode;
    let ownerChecks = 0;
    vi.stubEnv("OPENRIG_URL", server.url);
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => messages.push(args.join(" "));
    console.error = (...args: unknown[]) => messages.push(args.join(" "));
    const readExitCode = () => process.exitCode;
    try {
      const client = new DaemonClient(server.url, {
        fetchImpl: (input, init) => fetch(input, init),
        timeoutMs: 400,
        homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
        connectionOwnership: fakeOwnership("no-matching-socket"),
        protectFetch: (transport) => (input, init) => {
          ownerChecks += 1;
          if (ownerChecks <= 2) return Promise.reject(new PeerUidUnverifiedError(new URL(server.url).origin, false, "no-matching-socket"));
          return transport(input, init);
        },
      });
      const program = new Command();
      program.addCommand(sendCommand({ lifecycleDeps: fakeLifecycleDeps(), clientFactory: () => client }));
      await program.parseAsync(["node", "rig", "send", "exec-cos@eztrack", "hello"]);
      expect(server.healthzHits).toBe(2);
      expect(ownerChecks).toBe(3);
      expect(server.sendHits).toBe(1);
      expect(messages.join("\n")).toContain("Sent to exec-cos@eztrack");
      expect(readExitCode() ?? 0).toBe(0);
    } finally {
      console.log = oldLog;
      console.error = oldError;
      process.exitCode = oldCode;
      await server.close();
    }
  });

  it.each(["exhausted", "unknown", "contradictory", "different-cause"])("handles %s send outcome safely", async (scenario) => {
    stubSeatEnv();
    const server = await startServer(() => { /* noop */ });
    const oldLog = console.log;
    const oldError = console.error;
    const oldCode = process.exitCode;
    const messages: string[] = [];
    vi.stubEnv("OPENRIG_URL", server.url);
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => messages.push(args.join(" "));
    console.error = (...args: unknown[]) => messages.push(args.join(" "));
    try {
      const client = new DaemonClient(server.url);
      const failure = new DaemonTimeoutError("test timeout", scenario === "different-cause" ? "OTHER_TIMEOUT" : "ERR_CREDENTIAL_OWNER_UNVERIFIED");
      if (scenario !== "unknown") failure.provablyNotSent = true;
      if (scenario === "unknown" || scenario === "contradictory") failure.writeOutcome = "unknown";
      const post = vi.spyOn(client, "post").mockRejectedValue(failure);
      const program = new Command();
      program.addCommand(sendCommand({ lifecycleDeps: fakeLifecycleDeps(), clientFactory: () => client }));
      await program.parseAsync(["node", "rig", "send", "exec-cos@eztrack", "hello"]);
      expect(post).toHaveBeenCalledTimes(scenario === "exhausted" ? 3 : 1);
      if (scenario === "exhausted") {
        expect(post.mock.calls[0]?.[1]).toEqual(post.mock.calls[1]?.[1]);
        expect(post.mock.calls[1]?.[1]).toEqual(post.mock.calls[2]?.[1]);
        expect(messages.join("\n")).toContain("NOT SENT");
        expect(messages.join("\n")).toContain("queue");
        expect(process.exitCode).toBe(75);
      } else {
        expect(messages.join("\n")).toContain(scenario === "different-cause" ? "The message was not sent." : "Delivery UNCONFIRMED");
        expect(process.exitCode).toBe(1);
      }
      expect(server.sendHits).toBe(0);
    } finally {
      console.log = oldLog;
      console.error = oldError;
      process.exitCode = oldCode;
      await server.close();
    }
  });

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
          out: () => { /* noop */ },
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
        expect(headers.authorization).toBeUndefined();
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
    "peer-proof-failed",
    "peer-proof-unknown-credential",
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
      expect(stalled.healthzHeaders[0]?.authorization).toBeUndefined();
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
    expect(renderDaemonTransportError(postSend, { out: () => { /* noop */ }, err: (l) => postSendLines.push(l), json: false })).toBe(true);
    expect(postSendLines.join("\n")).toContain("outcome is UNKNOWN");

    const preSend = new DaemonTimeoutError(
      "The OpenRig daemon at http://127.0.0.1:7433 did not respond in time (socket owner verification failed with no-matching-socket and /healthz timed out after 1000ms); credential and request were not sent.",
      "ERR_CREDENTIAL_OWNER_UNVERIFIED",
    );
    preSend.provablyNotSent = true;
    const jsonOut: string[] = [];
    expect(renderDaemonTransportError(preSend, { out: (l) => jsonOut.push(l), err: () => { /* noop */ }, json: true })).toBe(true);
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
          exit: () => { /* noop */ },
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
        private readonly err: Error;
        constructor(url: string, err: Error) {
          super(url);
          this.err = err;
        }
        override post(): Promise<never> {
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

  it("pins rig seat handover, rig seat restart, rig start, rig up, and launchAcceptedFreshSeats to honour provablyNotSent on DaemonTimeoutError while preserving unknown-outcome rendering for post-send timeouts (F1)", async () => {
    stubSeatEnv();

    const preSendTimeout = new DaemonTimeoutError(
      "The OpenRig daemon at http://127.0.0.1:7433 did not respond in time (socket owner verification failed with no-matching-socket and /healthz timed out after 1000ms); credential and request were not sent.",
      "ERR_CREDENTIAL_OWNER_UNVERIFIED",
    );
    preSendTimeout.provablyNotSent = true;
    const postSendTimeout = new DaemonTimeoutError("The OpenRig daemon at http://127.0.0.1:7433 did not respond in time: timed out");

    class TimeoutSeatClient extends DaemonClient {
      private readonly err: Error;
      constructor(url: string, err: Error) {
        super(url);
        this.err = err;
      }
      override post<T = unknown>(): Promise<DaemonResponse<T>> {
        return Promise.reject(this.err);
      }
    }

    async function runSeatVerb(args: string[], err: Error): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
      const out: string[] = [];
      const errLines: string[] = [];
      const origLog = console.log;
      const origErr = console.error;
      const origCode = process.exitCode;
      process.exitCode = undefined;
      console.log = (...a: unknown[]) => out.push(a.join(" "));
      console.error = (...a: unknown[]) => errLines.push(a.join(" "));
      try {
        const prog = new Command();
        prog.exitOverride();
        prog.addCommand(seatCommand({
          lifecycleDeps: fakeLifecycleDeps(7433),
          clientFactory: (url) => new TimeoutSeatClient(url, err),
        }));
        await prog.parseAsync(["node", "rig", ...args]);
        return { out, err: errLines, exitCode: process.exitCode };
      } finally {
        console.log = origLog;
        console.error = origErr;
        process.exitCode = origCode;
      }
    }

    // 1. rig seat handover — human & JSON (pre-send vs post-send)
    const handoverHuman = await runSeatVerb(["seat", "handover", "dev-impl@seat-rig", "--reason", "probe"], preSendTimeout);
    expect(handoverHuman.exitCode).toBe(1);
    const handoverHumanText = handoverHuman.err.join("\n");
    expect(handoverHumanText).toContain("Handover was not sent");
    expect(handoverHumanText).toContain("stalled or overloaded");
    expect(handoverHumanText).not.toContain("outcome is unknown");
    expect(handoverHumanText).not.toContain("after 120 seconds");

    const handoverJson = await runSeatVerb(["seat", "handover", "dev-impl@seat-rig", "--reason", "probe", "--json"], preSendTimeout);
    expect(handoverJson.exitCode).toBe(1);
    const handoverParsed: unknown = JSON.parse(handoverJson.out.join("\n"));
    if (typeof handoverParsed !== "object" || handoverParsed === null) throw new Error("expected JSON object");
    expect("code" in handoverParsed && handoverParsed.code).toBe("handover_not_sent");
    expect("status" in handoverParsed && handoverParsed.status).toBe("not_sent");
    expect("message" in handoverParsed && typeof handoverParsed.message === "string" && handoverParsed.message).toContain("not sent");

    const handoverPostSend = await runSeatVerb(["seat", "handover", "dev-impl@seat-rig", "--reason", "probe", "--json"], postSendTimeout);
    expect(handoverPostSend.exitCode).toBe(1);
    const handoverPostParsed: unknown = JSON.parse(handoverPostSend.out.join("\n"));
    if (typeof handoverPostParsed !== "object" || handoverPostParsed === null) throw new Error("expected JSON object");
    expect("code" in handoverPostParsed && handoverPostParsed.code).toBe("handover_outcome_unknown");

    // 2. rig seat restart (seat.ts:1020 family) — pre-send vs post-send
    const restartPre = await runSeatVerb(["seat", "restart", "dev-impl@seat-rig", "--keep-conversation", "--reason", "probe", "--json"], preSendTimeout);
    expect(restartPre.exitCode).toBe(1);
    const restartPreParsed: unknown = JSON.parse(restartPre.out.join("\n"));
    if (typeof restartPreParsed !== "object" || restartPreParsed === null) throw new Error("expected JSON object");
    expect("code" in restartPreParsed && restartPreParsed.code).toBe("restart_not_sent");
    expect("status" in restartPreParsed && restartPreParsed.status).toBe("not_sent");
    expect("message" in restartPreParsed && typeof restartPreParsed.message === "string" && restartPreParsed.message).not.toContain("may still be in progress");

    const restartPost = await runSeatVerb(["seat", "restart", "dev-impl@seat-rig", "--keep-conversation", "--reason", "probe", "--json"], postSendTimeout);
    expect(restartPost.exitCode).toBe(1);
    const restartPostParsed: unknown = JSON.parse(restartPost.out.join("\n"));
    if (typeof restartPostParsed !== "object" || restartPostParsed === null) throw new Error("expected JSON object");
    expect("code" in restartPostParsed && restartPostParsed.code).toBe("restart_outcome_unknown");

    // 3. rig start --last (start.ts:720) — pre-send vs post-send (zero casts, real local HTTP server)
    async function runStartWithRestoreErr(restoreErr: Error): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
      const openSockets: Set<Socket> = new Set();
      const srv = http.createServer((req, res) => {
        if (answersPeerProof(req, res, FAKE_CREDENTIAL)) return; // workspaces-9rjou: this listener is the daemon that minted it
        if (req.url === "/api/rigs/summary") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify([{ id: "r1", name: "alpha", lifecycleState: "stopped", nodeCount: 1 }]),
          );
          return;
        }
        if (req.url === "/api/rigs/r1/up") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              status: "plan",
              mode: "plan",
              rigId: "r1",
              rigName: "alpha",
              snapshot: { id: "s1", kind: "manual", createdAt: "2026-12-07T00:00:00Z" },
              wouldCaptureCurrentState: false,
              nodes: [{ logicalId: "exec.cos", intendedAction: "resume" }],
              mutated: false,
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, kernel_state: "ready" }));
      });
      srv.on("connection", (socket) => {
        openSockets.add(socket);
        socket.once("close", () => openSockets.delete(socket));
      });
      await new Promise<void>((resolve, reject) => srv.once("error", reject).listen(0, "127.0.0.1", resolve));
      const addr = srv.address();
      if (!addr || typeof addr === "string") throw new Error("expected TCP listener");
      const port = addr.port;

      class RestoreFailingClient extends DaemonClient {
        override post<T = unknown>(p: string, body?: unknown, opts?: Parameters<DaemonClient["post"]>[2]): Promise<DaemonResponse<T>> {
          if (p === "/api/rigs/r1/up" && typeof body === "object" && body !== null && "plan" in body && body.plan === false) {
            return Promise.reject(restoreErr);
          }
          return super.post<T>(p, body, opts);
        }
      }

      const out: string[] = [];
      const errLines: string[] = [];
      const origLog = console.log;
      const origErr = console.error;
      const origCode = process.exitCode;
      process.exitCode = undefined;
      console.log = (...a: unknown[]) => out.push(a.join(" "));
      console.error = (...a: unknown[]) => errLines.push(a.join(" "));
      try {
        const prog = new Command();
        prog.exitOverride();
        prog.addCommand(startCommand({
          lifecycleDeps: fakeLifecycleDeps(port),
          clientFactory: (url) => new RestoreFailingClient(url),
        }));
        await prog.parseAsync(["node", "rig", "start", "--last"]);
        return { out, err: errLines, exitCode: process.exitCode };
      } finally {
        console.log = origLog;
        console.error = origErr;
        process.exitCode = origCode;
        for (const s of openSockets) s.destroy();
        await new Promise<void>((resolve, reject) => srv.close((e) => { if (e) reject(e); else resolve(); }));
      }
    }

    const startPre = await runStartWithRestoreErr(preSendTimeout);
    expect(startPre.exitCode).toBe(1);
    const startPreText = startPre.err.join("\n");
    expect(startPreText).toContain("request not sent");
    expect(startPreText).toContain("stalled or overloaded");
    expect(startPreText).not.toContain("may still be processing");

    const startPost = await runStartWithRestoreErr(postSendTimeout);
    expect(startPost.exitCode).toBe(1);
    expect(startPost.err.join("\n")).toContain("may still be processing");

    // 4. rig up (up.ts:531 printHonestTimeout) — pre-send vs post-send (zero casts, real local HTTP server)
    async function runUpWithErrNoCast(upErr: Error): Promise<{ err: string[]; exitCode: number | undefined }> {
      const openSockets: Set<Socket> = new Set();
      const srv = http.createServer((req, res) => {
        if (answersPeerProof(req, res, FAKE_CREDENTIAL)) return; // workspaces-9rjou: this listener is the daemon that minted it
        if (req.url === "/api/rigs/summary") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify([{ id: "r1", name: "alpha", lifecycleState: "stopped", nodeCount: 1 }]),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      });
      srv.on("connection", (socket) => {
        openSockets.add(socket);
        socket.once("close", () => openSockets.delete(socket));
      });
      await new Promise<void>((resolve, reject) => srv.once("error", reject).listen(0, "127.0.0.1", resolve));
      const addr = srv.address();
      if (!addr || typeof addr === "string") throw new Error("expected TCP listener");
      class UpFailingClient extends DaemonClient {
        override post<T = unknown>(p: string, body?: unknown, opts?: Parameters<DaemonClient["post"]>[2]): Promise<DaemonResponse<T>> {
          if (p.endsWith("/up")) return Promise.reject(upErr);
          return super.post<T>(p, body, opts);
        }
      }
      const errLines: string[] = [];
      const origErr = console.error;
      const origCode = process.exitCode;
      process.exitCode = undefined;
      console.error = (...a: unknown[]) => errLines.push(a.join(" "));
      try {
        const prog = new Command();
        prog.exitOverride();
        prog.addCommand(upCommand({
          lifecycleDeps: fakeLifecycleDeps(addr.port),
          clientFactory: (url) => new UpFailingClient(url),
        }));
        await prog.parseAsync(["node", "rig", "up", "alpha"]);
        return { err: errLines, exitCode: process.exitCode };
      } finally {
        console.error = origErr;
        process.exitCode = origCode;
        for (const s of openSockets) s.destroy();
        await new Promise<void>((resolve, reject) => srv.close((e) => { if (e) reject(e); else resolve(); }));
      }
    }

    const upPre = await runUpWithErrNoCast(preSendTimeout);
    expect(upPre.exitCode).toBe(1);
    const upPreText = upPre.err.join("\n");
    expect(upPreText).toContain("request was not sent");
    expect(upPreText).not.toContain("may STILL BE IN PROGRESS");
    expect(upPreText).not.toContain("may still be processing");

    const upPost = await runUpWithErrNoCast(postSendTimeout);
    expect(upPost.exitCode).toBe(1);
    expect(upPost.err.join("\n")).toContain("may STILL BE IN PROGRESS");

    // 5. launchAcceptedFreshSeats (fresh-seat-accept.ts:65) — pre-send vs post-send
    class RejectingPostClient extends DaemonClient {
      private readonly err: Error;
      constructor(err: Error) {
        super("http://127.0.0.1:1");
        this.err = err;
      }
      override post<T = unknown>(): Promise<DaemonResponse<T>> {
        return Promise.reject(this.err);
      }
    }
    const [freshPre] = await launchAcceptedFreshSeats(new RejectingPostClient(preSendTimeout), ["exec.cos"], "alpha", "probe", 5_000);
    expect(freshPre?.ok).toBe(false);
    expect(freshPre?.message).toContain("request not sent");
    expect(freshPre?.message).not.toContain("may still be launching");

    const [freshPost] = await launchAcceptedFreshSeats(new RejectingPostClient(postSendTimeout), ["exec.cos"], "alpha", "probe", 5_000);
    expect(freshPost?.ok).toBe(false);
    expect(freshPost?.message).toContain("may still be launching");
  });
});
