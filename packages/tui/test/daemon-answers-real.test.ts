// workspaces-2avb: the real-TUI harness can serve a chosen daemon answer (test/helpers/daemon-answers.ts, the harness's daemonAnswers option). Before it,
// startTuiHarness started its own private daemon and nothing could make that daemon give a malformed, refused, guided or missing answer, so no reviewer
// could check the TUI's handling of a daemon answer end to end (the opho review, 2026-12-05).
//
// A malformed 200 for the startup rig list stops the TUI with the terminal restored (workspaces-opho).
import { createServer, request, type Server } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "../../daemon/test/helpers/wait-timeout.js";
import { checkDaemonAnswers, DaemonAnswersRefused, startDaemonAnswerServer, type DaemonAnswerServer } from "./helpers/daemon-answers.js";
import { canRunTuiHarness, PAST_STARTUP, startTuiHarness, TuiHarnessRefused, type TuiHarness } from "./helpers/tui-harness.js";
import type { HcAttachEnd } from "../../daemon/src/adapters/hc-attach.js";

const RIG_LIST = "GET /api/rigs/summary";
const HEALTHZ = "GET /healthz";
/** A 200 whose body is JSON but not a rig list. */
const MALFORMED_RIG_LIST = { status: 200, body: JSON.stringify({ rigs: "not a list" }) };
const SCREEN_WAIT_MS = 30_000;
const START_MS = 60_000;
const ROW_MS = (START_MS + SCREEN_WAIT_MS) * MAX_LOAD_SCALE;

/** One plain GET against `url`, as a client sees it: the status and body, or the error when the connection closed with nothing written. */
function get(url: string): Promise<{ status: number; body: string } | { error: string }> {
  return new Promise((resolve) => {
    const req = request(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => { resolve({ status: res.statusCode ?? 0, body }); });
    });
    req.on("error", (e) => { resolve({ error: e.message }); });
    req.end();
  });
}

describe("workspaces-2avb: the answers the harness may serve are a closed shape, checked before anything starts", () => {
  it("accepts a status with a text body and \"no-answer\", by method and exact path", () => {
    const answers = checkDaemonAnswers({ [RIG_LIST]: MALFORMED_RIG_LIST, "POST /api/startup/kernel": "no-answer" });
    expect([...answers.keys()]).toEqual([RIG_LIST, "POST /api/startup/kernel"]);
  });

  it.each([
    ["an empty map", {}],
    ["a route with a query", { "GET /api/rigs/summary?x=1": "no-answer" }],
    ["a route with no method", { "/api/rigs/summary": "no-answer" }],
    ["a status out of range", { [RIG_LIST]: { status: 99, body: "" } }],
    ["a status that is not an integer", { [RIG_LIST]: { status: 200.5, body: "" } }],
    ["a body that is not text", { [RIG_LIST]: { status: 200, body: { rigs: [] } } }],
    ["an unknown answer key", { [RIG_LIST]: { status: 200, body: "", headers: {} } }],
    ["a content type over two lines", { [RIG_LIST]: { status: 200, body: "", contentType: "text/plain\r\nx-injected: 1" } }],
    ["a body over the cap", { [RIG_LIST]: { status: 200, body: "x".repeat(65_537) } }],
    ["an answer that is neither", { [RIG_LIST]: "close" }],
  ])("refuses %s", (_what, answers) => {
    expect(() => checkDaemonAnswers(answers)).toThrow(DaemonAnswersRefused);
  });

  it("startTuiHarness refuses a bad answer before it starts anything", async () => {
    await expect(startTuiHarness({ cols: 80, rows: 24, daemonAnswers: { "/api/rigs/summary": "no-answer" } })).rejects.toThrow(TuiHarnessRefused);
  });
});

describe("workspaces-2avb: the answer server answers listed routes itself and forwards everything else unchanged", () => {
  let upstream: Server;
  let upstreamUrl = "";
  const seen: string[] = [];
  let server: DaemonAnswerServer;
  let stopServer: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    upstream = createServer((req, res) => {
      seen.push(`${req.method ?? "?"} ${req.url ?? "?"} host=${req.headers.host ?? "none"} forwarded=${String(req.headers["x-forwarded-for"] ?? "none")}`);
      res.writeHead(201, { "content-type": "text/plain", "x-upstream": "yes" });
      res.end(`upstream ${req.url ?? "?"}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamUrl = `http://127.0.0.1:${String((upstream.address() as AddressInfo).port)}`;
    server = await startDaemonAnswerServer(checkDaemonAnswers({ [RIG_LIST]: MALFORMED_RIG_LIST, [HEALTHZ]: "no-answer" }), upstreamUrl);
    stopServer = () => server.close();
  });
  afterAll(async () => {
    await stopServer?.();
    await new Promise<void>((resolve) => upstream.close(() => { resolve(); }));
  });

  it("a listed route gets its answer, and the daemon never sees it", async () => {
    expect(await get(`${server.url}/api/rigs/summary?fresh=1`)).toEqual(MALFORMED_RIG_LIST);
    expect(server.served(RIG_LIST)).toBe(1);
    expect(seen.filter((s) => s.includes("/api/rigs/summary"))).toEqual([]);
  });

  it("a \"no-answer\" route closes the connection with nothing written", async () => {
    const answer = await get(`${server.url}/healthz`);
    expect("error" in answer, `the client saw ${JSON.stringify(answer)}`).toBe(true);
    expect(server.served(HEALTHZ)).toBe(1);
  });

  it("an unlisted route is forwarded with its query, its status and body come back, and no proxy header is added", async () => {
    expect(await get(`${server.url}/api/other?a=b`)).toEqual({ status: 201, body: "upstream /api/other?a=b" });
    expect(server.forwarded("GET /api/other")).toBe(1);
    expect(seen).toContain(`GET /api/other?a=b host=${new URL(upstreamUrl).host} forwarded=none`);
  });

  it("forwards only to a loopback http daemon", async () => {
    await expect(startDaemonAnswerServer(new Map(), "http://192.0.2.1:7433")).rejects.toThrow(DaemonAnswersRefused);
  });

  it("only replaces an already-configured answer after validation", async () => {
    expect(() => { server.setAnswer("GET /new", { status: 200, body: "{}" }); }).toThrow(DaemonAnswersRefused);
    expect(() => { server.setAnswer(HEALTHZ, { status: 99, body: "" }); }).toThrow(DaemonAnswersRefused);
    const before = server.total();
    server.setAnswer(HEALTHZ, { status: 403, body: "refused" });
    try {
      expect(await get(`${server.url}/healthz`)).toEqual({ status: 403, body: "refused" });
      expect(server.total()).toBe(before + 1);
    } finally { server.setAnswer(HEALTHZ, "no-answer"); }
  });
});

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`expected ${label} to be defined`);
  return value;
}

/** The harness TUI's read-only view socket reports when the first live snapshot has settled. */
function liveSettled(h: TuiHarness): Promise<boolean> {
  const socketPath = h.tuiEnv["OPENRIG_TUI_SOCKET"] ?? join(must(h.tuiEnv["OPENRIG_HOME"], "OPENRIG_HOME"), "run", "tui-tui-1.sock");
  return new Promise((resolve) => {
    const socket = createConnection(socketPath, () => socket.write("view\n"));
    let text = "";
    socket.setTimeout(1_000, () => { socket.destroy(); resolve(false); });
    socket.on("error", () => { resolve(false); });
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (!text.includes("\n")) return;
      socket.destroy();
      try {
        const reply = JSON.parse(text.slice(0, text.indexOf("\n"))) as { ok?: boolean; view?: { settled?: boolean } };
        resolve(reply.ok === true && reply.view?.settled === true);
      } catch { resolve(false); }
    });
  });
}

/** The startup page's diagnostic details ("d"), once they name the crash cart's probe: the crash-cart probe runs in a CLI child (main.ts execFile, no
 *  env given), so what they say about the probe is what that child saw. */
async function diagnostics(h: TuiHarness): Promise<string> {
  h.keys("d");
  return h.waitForScreen(/Crash cart: [^\n]*\S/, SCREEN_WAIT_MS, "the diagnostic details naming the crash cart's probe");
}

describe.skipIf(!canRunTuiHarness())("workspaces-2avb: a malformed 200 for the startup rig list, in the real TUI", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  let end: HcAttachEnd;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 120, rows: 36, daemonAnswers: { [RIG_LIST]: MALFORMED_RIG_LIST } });
    stopHarness = () => h.stop();
    end = await h.waitForEnd(SCREEN_WAIT_MS);
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);

  it("the TUI talks to the answer server, not the private daemon, and got the malformed answer", () => {
    expect(h.answers, "the harness started the answer server").not.toBeNull();
    const answers = must(h.answers, "h.answers");
    expect(h.tuiEnv["OPENRIG_URL"]).toBe(answers.url);
    expect(answers.url).not.toBe(h.daemon.baseUrl);
    expect(answers.served(RIG_LIST), "the TUI asked for the rig list and got the malformed answer").toBeGreaterThan(0);
  });

  it("exits with code 1 and restores the terminal", () => {
    expect(end).toMatchObject({ reason: "program_ended", exitCode: 1 });
    expect(h.output()).toContain("\x1b[?25h\x1b[?1049l");
  });
});

describe.skipIf(!canRunTuiHarness())("workspaces-2avb: the recovery probe is answered", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 120, rows: 36, daemonAnswers: { [RIG_LIST]: "no-answer" } });
    stopHarness = () => h.stop();
    await h.waitForScreen(/no answer.*GET \/api\/rigs\/summary/, SCREEN_WAIT_MS, "the recovery page after the rig-list connection closes");
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);
  it("with /healthz forwarded, the crash cart's probe is answered", async () => {
    expect(await diagnostics(h)).toContain("Crash cart: the daemon answered its recovery probe.");
  }, SCREEN_WAIT_MS * MAX_LOAD_SCALE);
});

describe.skipIf(!canRunTuiHarness())("workspaces-2avb: \"no-answer\" for /healthz reaches the TUI's crash-cart CLI child", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 120, rows: 36, daemonAnswers: { [RIG_LIST]: "no-answer", [HEALTHZ]: "no-answer" } });
    stopHarness = () => h.stop();
    await h.waitForScreen(/no answer.*GET \/api\/rigs\/summary/, SCREEN_WAIT_MS, "the recovery page after the rig-list connection closes");
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);

  it("the child's probe went to the answer server (its URL is in the probe's evidence) and timed out there", async () => {
    const details = await diagnostics(h);
    expect(details, "the daemon's own /healthz always answers, so a timeout here is the answer server's").toMatch(/Crash cart: the daemon could not be verified/);
    // The content column only, its wrapped lines joined: a wrap may fall inside the evidence line.
    const content = details.split("\n").map((l) => (l.includes("┃") ? l.slice(l.indexOf("┃") + 1) : "")).join(" ").replace(/\s+/g, " ");
    const answers = must(h.answers, "h.answers");
    expect(content).toContain(`healthz timeout at ${answers.url}/healthz`);
    expect(answers.served(HEALTHZ)).toBeGreaterThan(0);
    expect(answers.forwarded(HEALTHZ), "no /healthz reached the daemon").toBe(0);
  }, SCREEN_WAIT_MS * MAX_LOAD_SCALE);
});

describe.skipIf(!canRunTuiHarness())("workspaces-y8cd: guided recovery probe in the real TUI", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  let end: HcAttachEnd;
  const hint = "Connect this host before retrying recovery.";
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 120, rows: 36, daemonAnswers: {
      [RIG_LIST]: "no-answer",
      [HEALTHZ]: { status: 403, body: JSON.stringify({ error: "outside_tailnet", what_to_do: hint }) },
    } });
    stopHarness = () => h.stop();
    end = await h.waitForEnd(SCREEN_WAIT_MS);
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);
  it("restores the terminal, reports the hint once, and exits 1", () => {
    const answers = must(h.answers, "h.answers");
    expect(answers.served(RIG_LIST)).toBeGreaterThan(0);
    expect(answers.served(HEALTHZ)).toBeGreaterThan(0);
    expect(end).toMatchObject({ reason: "program_ended", exitCode: 1 });
    const output = h.output();
    expect(output.split(hint)).toHaveLength(2);
    expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeGreaterThanOrEqual(0);
    expect(output.lastIndexOf("\x1b[?25h\x1b[?1049l")).toBeLessThan(output.indexOf(hint));
  });
});

describe.skipIf(!canRunTuiHarness())("workspaces-m0xj: a guided action refusal blocks further requests", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  const hint = "Connect before another attempt.";
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 120, rows: 36, daemonAnswers: {
      [RIG_LIST]: "no-answer", [HEALTHZ]: { status: 200, body: "{}" },
    } });
    stopHarness = () => h.stop();
    await h.waitForScreen(/no answer.*GET \/api\/rigs\/summary/, SCREEN_WAIT_MS, "the recovery page after the rig-list connection closes");
    must(h.answers, "h.answers").setAnswer(HEALTHZ, { status: 403, body: JSON.stringify({ error: "outside_tailnet", what_to_do: hint }) });
    h.keys("r");
    await h.waitForScreen(/Connect before another attempt\./, SCREEN_WAIT_MS, "the action refusal hint");
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);
  it("keeps the hint open and makes zero requests after r, s and Enter", async () => {
    const answers = must(h.answers, "h.answers");
    const before = answers.total();
    for (const key of ["r", "s", "enter", "w", "esc"]) {
      h.keys(key);
      await new Promise(resolve => setTimeout(resolve, 2_000));
      expect(answers.total() - before, `requests after ${key}`).toBe(0);
      expect(h.screen(), `hint after ${key}`).toContain(hint);
      expect(h.pid()).not.toBeNull();
    }
  }, SCREEN_WAIT_MS * MAX_LOAD_SCALE);
});


describe.skipIf(!canRunTuiHarness())("workspaces-m0xj: a guided refusal stops an already-live refresh", () => {
  let h: TuiHarness;
  let stopHarness: (() => Promise<void>) | undefined;
  const hint = "Connect before continuing.";
  beforeAll(async () => {
    h = await startTuiHarness({ cols: 120, rows: 36, daemonAnswers: {
      [RIG_LIST]: { status: 200, body: "[]" }, [HEALTHZ]: { status: 200, body: "{}" },
    } });
    stopHarness = () => h.stop();
    await h.waitForScreen(PAST_STARTUP, SCREEN_WAIT_MS, "the live TUI before opening startup");
    const answers = must(h.answers, "h.answers");
    expect(answers.served(RIG_LIST)).toBeGreaterThan(0);
    // Let initial live hydration settle before changing the answer; its quiet timer remains armed.
    const settled = waitBound(15_000);
    let last = answers.total();
    let unchangedSince = Date.now();
    for (;;) {
      if (settled.expired()) throw waitTimedOut("initial live hydration did not settle", settled, String(last));
      const liveIsSettled = await liveSettled(h);
      const current = answers.total();
      if (current !== last || !liveIsSettled) { last = current; unchangedSince = Date.now(); }
      if (liveIsSettled && Date.now() - unchangedSince >= 1_000) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    answers.setAnswer(RIG_LIST, "no-answer");
    answers.setAnswer(HEALTHZ, { status: 403, body: JSON.stringify({ error: "outside_tailnet", what_to_do: hint }) });
    h.keys("shift+s");
    await h.waitForScreen(/Connect before continuing\./, SCREEN_WAIT_MS, "the guided action refusal");
  }, ROW_MS);
  afterAll(async () => { await stopHarness?.(); }, ROW_MS);
  it("leaves the hint visible without requests or redraws through the quiet refresh window", async () => {
    const answers = must(h.answers, "h.answers");
    const before = answers.total();
    try { h.keys("r", "s", "enter"); } catch (error) { throw new Error(`TUI ended; captured: ${h.output().slice(-2000)}`, { cause: error }); }
    await new Promise(resolve => setTimeout(resolve, 2_000));
    // The harness keeps a capped output tail: compare content, since its length can stay fixed after a redraw.
    const outputBefore = h.output();
    await new Promise(resolve => setTimeout(resolve, 32_000));
    expect(answers.total() - before, "no requests after the refusal").toBe(0);
    expect(h.output(), "no timer-driven redraw after the refusal").toBe(outputBefore);
    expect(h.screen()).toContain(hint);
    expect(h.pid()).not.toBeNull();
  }, (SCREEN_WAIT_MS + 35_000) * MAX_LOAD_SCALE);
});
