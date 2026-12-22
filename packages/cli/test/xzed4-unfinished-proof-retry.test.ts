// workspaces-xzed4: a daemon too slow to finish the peer proof is a stalled daemon. rig send and every queue write try again (a new
// connection and a fresh proof each time) and, when the stall outlasts that, say nothing was sent. A daemon that answers the proof
// wrongly, or does not know the credential, is refused at once, as before.
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, DaemonTimeoutError } from "../src/client.js";
import { renderDaemonTransportError, runProgram } from "../src/cli-error.js";
import { queueCommand } from "../src/commands/queue.js";
import { realDeps } from "../src/commands/daemon.js";
import { sendCommand } from "../src/commands/send.js";
import { retryableUnsentStall } from "../src/unsent-stall.js";
import type { LifecycleDeps } from "../src/daemon-lifecycle.js";
import { PeerUidUnverifiedError } from "../src/peer-uid-unverified.js";
import { answersPeerProof, PEER_PROOF_PATH } from "./helpers/peer-proof-daemon.js";

const CREDENTIAL = "orseat1_" + "X".repeat(43);
type ProofStep = "stall" | "drop" | "reset" | "wrong" | "unknown" | "right";
interface FakeDaemon { url: string; port: number; proofs: () => number; writes: { path: string; credential: unknown }[] }

const servers: http.Server[] = [];
beforeEach(() => {
  vi.stubEnv("OPENRIG_SEAT_CREDENTIAL", CREDENTIAL);
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev@rig");
  for (const name of ["OPENRIG_SESSION", "RIGGED_SESSION", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOME"]) vi.stubEnv(name, "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => { resolve(); }); })));
});

async function listen(handler: http.RequestListener): Promise<{ url: string; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}`, port };
}

type Answer = (path: string, body: Record<string, unknown>) => Record<string, unknown> | "lost";

/** A loopback daemon that takes one step of the plan per proof request (the last repeats) and records every write that reaches it. */
async function daemon(...plan: ProofStep[]): Promise<FakeDaemon> {
  return daemonAnswering(() => ({ ok: true, qitemId: "q1", sessionName: "peer@rig" }), ...plan);
}

/** The same daemon with its own answer to each write; "lost" drops the connection after the write arrived. */
async function daemonAnswering(answer: Answer, ...plan: ProofStep[]): Promise<FakeDaemon> {
  let proofs = 0;
  const writes: FakeDaemon["writes"] = [];
  const at = await listen((req, res) => {
    if (req.url === PEER_PROOF_PATH) {
      const step = plan[Math.min(proofs++, plan.length - 1)];
      if (step === "right") { answersPeerProof(req, res, CREDENTIAL); return; }
      req.resume();
      if (step === "drop") req.socket.destroy();
      if (step === "reset") req.socket.resetAndDestroy();
      if (step === "wrong") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ proof: "0".repeat(64) }));
      if (step === "unknown") res.writeHead(403, { "content-type": "application/json" }).end('{"error":"peer-proof-unknown-key"}');
      return; // "stall": never answers
    }
    let text = "";
    req.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
    req.on("end", () => {
      if (req.method !== "GET") writes.push({ path: req.url ?? "", credential: req.headers["x-openrig-seat-credential"] });
      const reply = answer(req.url ?? "", text === "" ? {} : JSON.parse(text) as Record<string, unknown>);
      if (reply === "lost") { req.socket.destroy(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  return { ...at, proofs: () => proofs, writes };
}

function lifecycle(port: number): LifecycleDeps {
  const state = JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" });
  const health = { status: "ok", pid: process.pid };
  return {
    ...realDeps(),
    fetch: () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(health)), json: () => Promise.resolve(health) }),
    fetchListenerHealth: () => Promise.reject(new Error("unused")),
    exists: () => true,
    readFile: () => state,
    readStateFile: () => state,
    isProcessAlive: () => true,
    processLiveness: () => "alive",
  };
}

async function run(at: { url: string; port: number }, argv: readonly string[]): Promise<{ code: number; exitCode: unknown; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const saved = { log: console.log, error: console.error, code: process.exitCode };
  process.exitCode = undefined;
  console.log = (...args: unknown[]) => { stdout.push(args.join(" ")); };
  console.error = (...args: unknown[]) => { stderr.push(args.join(" ")); };
  try {
    const deps = { lifecycleDeps: lifecycle(at.port), clientFactory: () => new DaemonClient(at.url) };
    const program = new Command().name("rig");
    program.addCommand(sendCommand(deps));
    program.addCommand(queueCommand(deps));
    const code = await runProgram(program, ["node", "rig", ...argv], { out: () => { /* noop */ }, err: (l) => stderr.push(l), exit: () => { /* noop */ } });
    return { code, exitCode: process.exitCode, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    process.exitCode = saved.code;
  }
}

type WriteCase = readonly [route: string, argv: readonly string[]];
const SEND: WriteCase = ["/api/transport/send", ["send", "peer@rig", "hello"]];
/** Every rig queue verb that writes, with the route it writes to. The census below fails when a write is missing here. */
const QUEUE_WRITES: readonly WriteCase[] = [
  ["/api/queue/create", ["queue", "create", "--destination", "peer@rig", "--body", "b"]],
  ["/api/queue/q1/claim", ["queue", "claim", "q1"]],
  ["/api/queue/q1/unclaim", ["queue", "unclaim", "q1"]],
  ["/api/queue/q1/update", ["queue", "update", "q1", "--note", "n"]],
  ["/api/queue/q1/update", ["queue", "block", "q1", "--on", "q2"]],
  ["/api/mission-control/action", ["queue", "resolve", "q1", "--decision", "yes"]],
  ["/api/queue/q1/handoff", ["queue", "handoff", "q1", "--to", "peer@rig", "--body", "b"]],
  ["/api/queue/q1/handoff-and-complete", ["queue", "handoff-and-complete", "q1", "--to", "peer@rig", "--body", "b"]],
  ["/api/queue/q1/fallback", ["queue", "fallback", "q1", "--destination", "peer@rig"]],
  ["/api/queue/inbox/drop", ["queue", "inbox-drop", "peer@rig", "--body", "b"]],
  ["/api/queue/inbox/i1/absorb", ["queue", "inbox-absorb", "i1", "--receiver", "dev@rig"]],
  ["/api/queue/inbox/i1/deny", ["queue", "inbox-deny", "i1", "--receiver", "dev@rig", "--reason", "r"]],
  ["/api/queue/outbox/record", ["queue", "outbox-record", "--destination", "peer@rig", "--body", "b"]],
];
const verb = (argv: readonly string[]): string => argv.slice(0, 2).join(" ");
const refusedPost = (at: { url: string }): Promise<unknown> =>
  new DaemonClient(at.url, { timeoutMs: 400 }).post("/api/transport/send", {}).then(() => null, (e: unknown) => e);

describe("xzed4: an unfinished peer proof is reported as a stalled daemon", () => {
  for (const [step, reason] of [["stall", "peer-proof-timeout"], ["drop", "peer-proof-connection-lost"], ["reset", "peer-proof-connection-lost"]] as const) {
    it(`${step}: a provably unsent timeout that names ${reason}, says nothing was sent and names the retry`, async () => {
      const d = await daemon(step);
      const caught = await refusedPost(d);
      expect(caught).toBeInstanceOf(DaemonTimeoutError);
      expect(caught).toMatchObject({ provablyNotSent: true, causeCode: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
      const lines: string[] = [];
      renderDaemonTransportError(caught, { out: (l) => lines.push(l), err: (l) => lines.push(l), json: false });
      const text = lines.join("\n");
      expect(text).toContain(reason);
      expect(text).toContain("credential and request were not sent");
      expect(text).toContain("Retry once the daemon recovers");
      expect(text).toContain("not an ownership mismatch");
      expect(d.proofs()).toBe(1);
      expect(d.writes).toEqual([]);
    });
  }

  for (const [step, reason] of [["wrong", "peer-proof-failed"], ["unknown", "peer-proof-unknown-credential"]] as const) {
    it(`${step}: a completed proof still refuses with ${reason}`, async () => {
      const d = await daemon(step);
      const caught = await refusedPost(d);
      expect(caught).toBeInstanceOf(PeerUidUnverifiedError);
      expect(caught).toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason });
      expect(d.writes).toEqual([]);
    });
  }
});

describe("xzed4: rig send and the queue writes retry an unfinished proof", () => {
  for (const [route, argv] of [SEND, ...QUEUE_WRITES]) {
    it(`${verb(argv)}: two unfinished proofs, then one write, with the credential only after a finished proof`, async () => {
      const d = await daemon("drop", "reset", "right");
      const result = await run(d, argv);
      expect(d.writes).toEqual([{ path: route, credential: CREDENTIAL }]);
      expect(result.code).toBe(0);
      expect(result.exitCode ?? 0).toBe(0);
    });

    it(`${verb(argv)}: a stall that outlasts the retries is three proofs, no write, and says nothing was sent`, async () => {
      const d = await daemon("drop");
      const result = await run(d, argv);
      expect(d.proofs()).toBe(3);
      expect(d.writes).toEqual([]);
      expect(result.stderr).toMatch(/not sent/i);
      expect(result.stderr).not.toContain("INDETERMINATE");
      expect(result.stderr).not.toContain("UNKNOWN");
      expect([result.code, result.exitCode]).toEqual(argv[0] === "send" ? [0, 75] : [1, undefined]);
    });

    for (const step of ["wrong", "unknown"] as const) {
      it(`${verb(argv)}: a proof answered "${step}" is refused at once, with no retry`, async () => {
        const d = await daemon(step, "right");
        const result = await run(d, argv);
        expect(d.proofs()).toBe(1);
        expect(d.writes).toEqual([]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("ERR_CREDENTIAL_OWNER_UNVERIFIED");
      });
    }
  }

  it("a queue write whose reply is lost is never sent again", async () => {
    const posts: string[] = [];
    const at = await listen((req, res) => {
      if (answersPeerProof(req, res, CREDENTIAL)) return;
      posts.push(req.url ?? "");
      req.socket.destroy();
    });
    const result = await run(at, ["queue", "update", "q1", "--note", "n"]);
    expect(posts).toEqual(["/api/queue/q1/update"]);
    expect(result.stderr).toContain("UNKNOWN");
  });

  it("only a timeout marked not sent, with a known outcome and this cause, is retried", () => {
    const stall = (change: Partial<DaemonTimeoutError> = {}, cause = "ERR_CREDENTIAL_OWNER_UNVERIFIED"): DaemonTimeoutError =>
      Object.assign(new DaemonTimeoutError("stalled", cause), { provablyNotSent: true }, change);
    expect(retryableUnsentStall(stall())).toBe(true);
    expect(retryableUnsentStall(new DaemonTimeoutError("not marked", "ERR_CREDENTIAL_OWNER_UNVERIFIED"))).toBe(false);
    expect(retryableUnsentStall(stall({ writeOutcome: "unknown" }))).toBe(false);
    expect(retryableUnsentStall(stall({}, "ETIMEDOUT"))).toBe(false);
    expect(retryableUnsentStall(Object.assign(new Error("not a timeout"), { provablyNotSent: true, causeCode: "ERR_CREDENTIAL_OWNER_UNVERIFIED" }))).toBe(false);
  });

  it("census: every write in queue.ts goes through the retrying post, and every one is in the table above", () => {
    const source = readFileSync(new URL("../src/commands/queue.ts", import.meta.url), "utf8");
    const writes = source.match(/(?:retryUnsentStall\(\(\) => )?\bclient\s*\.\s*(?:post|put|patch|delete)\w*\s*[<(]/g) ?? [];
    expect(writes.filter((call) => !call.startsWith("retryUnsentStall"))).toEqual([]);
    expect(writes).toHaveLength(QUEUE_WRITES.length);
  });
});

describe("xzed4 review F1: rig send --verify retries an unfinished proof of the guarded Enter, and only the Enter", () => {
  /** Seats whose prompt holds the text until their guarded Enter arrives. `landed` lists what reached the daemon, in order. A fan-out
   *  reaches every seat it names except gone@rig, whose row failed. */
  async function stagedSeat(enterReply: "answered" | "lost", ...plan: ProofStep[]): Promise<FakeDaemon & { landed: string[] }> {
    const landed: string[] = [];
    const entered: Set<unknown> = new Set();
    const d = await daemonAnswering((path, body) => {
      if (path === "/api/transport/capture") {
        landed.push("capture");
        return { content: entered.has(body["session"]) ? "❯ " : "❯ hello there" };
      }
      if (body["submitOnly"] === true) {
        landed.push("enter");
        entered.add(body["session"]);
        return enterReply === "lost" ? "lost" : { ok: true };
      }
      landed.push("text");
      const delivered = { ok: true, verified: true, outcome: "delivered" };
      if (path !== "/api/transport/broadcast") return { sessionName: "peer@rig", ...delivered };
      const results = (body["sessions"] as string[]).map((sessionName) =>
        sessionName === "gone@rig" ? { sessionName, ok: false, error: "session not found" } : { sessionName, ...delivered });
      const sent = results.filter((r) => r.ok).length;
      return { ok: true, total: results.length, sent, failed: results.length - sent, results };
    }, ...plan);
    return { ...d, landed };
  }

  /** workspaces-5zkyt: the text reached the prompt, so nothing printed may say the message was not sent or ask for it again. */
  function expectStagedReport(result: { code: number; exitCode: unknown; stdout: string; stderr: string }): void {
    expect([result.code, result.exitCode]).toEqual([0, 76]);
    expect(result.stdout).toMatch(/do not resend/i);
    expect(result.stdout).toMatch(/capture \S*peer@rig/);
    expect(result.stdout).not.toMatch(/\b(repeat|retry)\b|seat launch/i);
    expect(result.stdout).not.toMatch(/^Sent to|^peer@rig: sent\b/m);
    expect(result.stderr).toBe("");
  }

  interface Verdict { ok?: boolean; error?: string; effectCheck?: unknown }
  interface VerdictJson extends Verdict { results?: Verdict[]; effectChecks?: { effect: unknown }[] }
  for (const [shape, argv, staged] of [
    ["one seat", ["send", "peer@rig", "hello there", "--verify", "--raw"], "Typed to peer@rig, still staged (not submitted)"],
    ["fan-out", ["send", "--to", "peer@rig", "--verify", "--raw", "hello there"], "peer@rig: staged, not consumed — "],
  ] as const) {
    it(`${shape}: two unfinished proofs, then one Enter; the text is typed once`, async () => {
      const d = await stagedSeat("answered", "right", "right", "drop", "reset", "right");
      const result = await run(d, argv);
      expect(d.landed).toEqual(["text", "capture", "enter", "capture"]);
      expect(d.proofs()).toBe(6);
      expect(d.writes.every((w) => w.credential === CREDENTIAL)).toBe(true);
      expect([result.code, result.exitCode ?? 0]).toEqual([0, 0]);
    });

    it(`${shape}: a stall that outlasts the retries is three proofs and no Enter, and the text is not typed again`, async () => {
      const d = await stagedSeat("answered", "right", "right", "drop");
      const result = await run(d, argv);
      expect(d.landed).toEqual(["text", "capture"]);
      expect(d.proofs()).toBe(5);
      expectStagedReport(result);
      expect(result.stdout).toContain(staged);
      expect(result.stdout).toContain("the one guarded Enter was not sent");
      expect(result.stdout).toContain("peer-proof-connection-lost");
    });

    it(`${shape}, --json: the same stall is ok false, staged-not-consumed, remedy submit-not-sent, exit 76`, async () => {
      const result = await run(await stagedSeat("answered", "right", "right", "drop"), [...argv, "--json"]);
      expect([result.code, result.exitCode, result.stderr]).toEqual([0, 76, ""]);
      const out = JSON.parse(result.stdout) as VerdictJson;
      expect(out.ok).toBe(false);
      expect(out.results?.[0] ?? out).toMatchObject({ ok: false, verified: false, outcome: "staged-not-consumed" });
      expect(out.effectChecks?.[0]?.effect ?? out.effectCheck).toMatchObject({ checked: true, state: "staged", remedy: "submit-not-sent" });
    });

    for (const step of ["wrong", "unknown"] as const) {
      it(`${shape}: an Enter whose proof is answered "${step}" is refused at once`, async () => {
        const d = await stagedSeat("answered", "right", "right", step, "right");
        const result = await run(d, argv);
        expect(d.landed).toEqual(["text", "capture"]);
        expect(d.proofs()).toBe(3);
        expectStagedReport(result);
        expect(result.stdout).toContain(staged);
        expect(result.stdout).toContain(`the one guarded Enter was not sent (the daemon's identity was not verified: ${step === "wrong" ? "peer-proof-failed" : "peer-proof-unknown-credential"})`);
      });
    }

    it(`${shape}: an Enter whose reply is lost may have been pressed and is never sent again`, async () => {
      const d = await stagedSeat("lost", "right");
      const result = await run(d, argv);
      expect(d.landed).toEqual(["text", "capture", "enter"]);
      expect(d.proofs()).toBe(3);
      expectStagedReport(result);
      expect(result.stdout).toMatch(/no answer came back for the Enter/);
      expect(result.stdout).not.toMatch(/was not sent|staged, not consumed/);
    });

    it(`${shape}, --json: a lost Enter reply is submit-unconfirmed, remedy submit-unanswered, exit 76`, async () => {
      const result = await run(await stagedSeat("lost", "right"), [...argv, "--json"]);
      expect([result.code, result.exitCode, result.stderr]).toEqual([0, 76, ""]);
      const out = JSON.parse(result.stdout) as VerdictJson;
      const row = out.results?.[0] ?? out;
      expect(row).toMatchObject({ ok: false, verified: false, outcome: "submit-unconfirmed" });
      expect(row.error ?? "").not.toContain("recheck");
      expect(out.effectChecks?.[0]?.effect ?? out.effectCheck).toMatchObject({ remedy: "submit-unanswered" });
    });
  }

  it("5zkyt fan-out: an Enter that cannot be sent to one seat leaves the other seat checked and reported", async () => {
    const d = await stagedSeat("answered", "right", "right", "drop", "drop", "drop", "right");
    const result = await run(d, ["send", "--to", "peer@rig,other@rig", "--verify", "--raw", "hello there"]);
    expect(d.landed).toEqual(["text", "capture", "capture", "enter", "capture"]);
    expectStagedReport(result);
    expect(result.stdout).toContain("other@rig: sent — staged at the prompt, cleared by one guarded Enter (consumed)");
    expect(result.stdout).toContain("1/2 delivered, 1 staged-not-consumed");
  });

  it.each([false, true])("5zkyt fan-out: a seat that got nothing makes the exit 1, beside a staged one (json=%s)", async (json) => {
    const d = await stagedSeat("answered", "right", "right", "drop");
    const result = await run(d, ["send", "--to", "peer@rig,gone@rig", "--verify", "--raw", ...(json ? ["--json"] : []), "hello there"]);
    expect([result.code, result.exitCode]).toEqual([0, 1]);
    expect(result.stdout).toContain("peer-proof-connection-lost");
    expect(result.stdout).toContain("session not found");
  });

  it("census: every post in send.ts goes through the retry, except the pane read", () => {
    const source = readFileSync(new URL("../src/commands/send.ts", import.meta.url), "utf8");
    const posts = source.match(/(?:retryUnsentStall\(\(\) => )?\bclient\s*\.\s*(?:post|put|patch|delete)\w*\s*[<(].*/g) ?? [];
    const direct = posts.filter((call) => !call.startsWith("retryUnsentStall"));
    expect(posts).toHaveLength(5);
    expect(direct).toHaveLength(1);
    expect(direct[0]).toContain("/api/transport/capture");
  });
});
