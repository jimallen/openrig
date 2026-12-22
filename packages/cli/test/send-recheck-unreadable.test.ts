// workspaces-b36y: after the one guarded Enter, `rig send --verify` captures the pane again to see whether the staged
// text left the prompt. A recheck it cannot read (refused 403, or no readable pane) proves nothing, so the delivery is
// unconfirmed, never "submitted-cleared", and a refusal's what_to_do is shown. A readable cleared recheck still reports
// cleared. Driven through the real send command against a stub daemon, in human and JSON mode, single send and fan-out.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { sendCommand } from "../src/commands/send.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";

const STAGED_PANE = "❯ hello there\n  ⏵⏵ accept edits on (shift+tab to cycle)";
const CLEARED_PANE = "· processing: hello there\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)";
// The cleared claim itself, in both renderings: the single-send remedy line and the fan-out row.
const CLEARED_CLAIM = /the staged text left the prompt|cleared by one guarded Enter/i;
const FIXTURE_WHAT_TO_DO = "fixture: ask the far operator to admit this host, then run rig capture refused-recheck";
const GUIDED200_WHAT_TO_DO = "fixture: a guided 200, admit this host, then run rig capture guided200-recheck";
/** How many times `needle` occurs in `hay`. */
const occurrences = (hay: string, needle: string): number => hay.split(needle).length - 1;

describe("b36y: an unreadable post-submit recheck is unconfirmed, never submitted-cleared", () => {
  let server: http.Server;
  let port: number;
  let captures: Record<string, number> = {};
  let submits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      req.on("end", () => {
        const parsed = (body ? JSON.parse(body) : {}) as Record<string, unknown>;
        const session = typeof parsed["session"] === "string" ? parsed["session"] : "";
        const reply = (status: number, data: unknown): void => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
        };
        if (req.method === "POST" && req.url === "/api/transport/capture") {
          const seen = captures[session] = (captures[session] ?? 0) + 1;
          if (seen === 1 && session.startsWith("guided-initial-")) {
            const status = session.endsWith("403") ? 403 : 200;
            reply(status, { ok: true, sessionName: session, content: session.includes("clear") ? CLEARED_PANE : STAGED_PANE, error: "denied", what_to_do: GUIDED200_WHAT_TO_DO }); return;
          }
          if (seen === 1 && session === "unguided-initial-503") { reply(503, { error: "capture unavailable" }); return; }
          // The first capture (the staged detector) always sees the text at the prompt; the recheck differs by seat.
          if (seen === 1) { reply(200, { ok: true, sessionName: session, content: STAGED_PANE }); return; }
          if (session === "refused-recheck") {
            reply(403, { error: "unauthorized", message: "capture refused", what_failed: "the pane capture",
              why_it_matters: "the pane could not be read", what_to_do: FIXTURE_WHAT_TO_DO }); return;
          }
          if (session === "unreadable-recheck") { reply(500, { error: "capture failed: pane gone" }); return; }
          // workspaces-b36y review F1: a guided body is a refusal at any status, even one that also carries a cleared pane.
          if (session === "guided200-recheck") { reply(200, { ok: true, sessionName: session, content: CLEARED_PANE, error: "unauthorized", what_to_do: GUIDED200_WHAT_TO_DO }); return; }
          // workspaces-b36y review N7: the Enter fired but the text is still at the prompt (a readable staged recheck).
          if (session === "still-staged-recheck") { reply(200, { ok: true, sessionName: session, content: STAGED_PANE }); return; }
          reply(200, { ok: true, sessionName: session, content: CLEARED_PANE }); return;
        }
        if (req.method === "POST" && req.url === "/api/transport/send") {
          if (parsed["submitOnly"]) {
            submits.push(session);
            // workspaces-b36y review N7: the one guarded Enter is refused, so the text stays staged.
            if (session === "refused-submit") { reply(409, { error: "fixture: submit refused" }); return; }
            // 43k2.54 F1: the daemon accepted the Enter but cannot say whether it landed (HTTP 202, ok false).
            // workspaces-5zkyt: the daemon took the Enter and its answer cannot be read.
            if (session === "garbled-submit") { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{"); return; }
            if (session === "unknown-submit") { reply(202, { ok: false, sessionName: session, reason: "delivery_outcome_unknown", error: "fixture: input may have landed" }); return; }
            reply(200, { ok: true, sessionName: session }); return;
          }
          reply(200, { ok: true, sessionName: session, verified: true, outcome: "delivered" }); return;
        }
        if (req.method === "POST" && req.url === "/api/transport/broadcast") {
          const sessions = (parsed["sessions"] as string[] | undefined) ?? [];
          reply(200, { total: sessions.length, sent: sessions.length, failed: 0, results: sessions.map((s) => ({ ok: true, sessionName: s })) }); return;
        }
        reply(404, { error: `no fixture for ${req.method ?? ""} ${req.url ?? ""}` });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    port = address.port;
  });
  afterAll(() => { server.close(); });

  beforeEach(() => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "sender@my-rig");
    vi.stubEnv("RIGGED_SESSION_NAME", "");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  function deps(): StatusDeps {
    return {
      lifecycleDeps: {
        fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
        spawn: vi.fn(() => { throw new Error("unexpected spawn"); }),
        fetch: vi.fn(() => Promise.resolve({ ok: true })),
        kill: vi.fn(() => true),
        readFile: vi.fn((p: string) => p === STATE_FILE
          ? JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-01T00:00:00Z" } satisfies DaemonState) : null),
        writeFile: vi.fn(),
        removeFile: vi.fn(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        mkdirp: vi.fn(),
        openForAppend: vi.fn(() => 3),
        isProcessAlive: vi.fn(() => true),
      },
      clientFactory: (baseUrl) => new DaemonClient(baseUrl),
    };
  }

  async function run(args: string[]): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | undefined }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origLog = console.log, origErr = console.error, origExit = process.exitCode;
    // Each send starts a fresh pane story: the first capture is the staged detector, the next is the recheck.
    captures = {};
    submits = [];
    process.exitCode = undefined;
    console.log = (...a: unknown[]) => stdout.push(a.join(" "));
    console.error = (...a: unknown[]) => stderr.push(a.join(" "));
    try {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(sendCommand(deps()));
      await prog.parseAsync(["node", "rig", "send", ...args]);
      return { stdout, stderr, exitCode: process.exitCode };
    } finally { console.log = origLog; console.error = origErr; process.exitCode = origExit; }
  }

  const envelopeOf = (lines: string[]): Record<string, unknown> =>
    JSON.parse(lines.find((l) => l.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;

  it.each([200, 403])("initial guided %s capture reports refusal in single human and JSON sends without Enter", async (status) => {
    const session = `guided-initial-${String(status)}`;
    const human = await run([session, "hello there", "--verify"]);
    const humanText = [...human.stdout, ...human.stderr].join("\n");
    expect(submits).toEqual([]);
    expect(occurrences(humanText, GUIDED200_WHAT_TO_DO)).toBe(1);
    expect(humanText).toMatch(/capture refused/i);
    expect(humanText).not.toMatch(/Sent to|Delivery: delivered|Verified: yes/);
    expect(human.exitCode).toBe(1);
    const json = await run([session, "hello there", "--verify", "--json"]);
    expect(submits).toEqual([]);
    expect(occurrences(json.stdout.join("\n"), GUIDED200_WHAT_TO_DO)).toBe(1);
    expect(envelopeOf(json.stdout)).toMatchObject({ ok: false, outcome: "capture-refused" });
    expect(json.exitCode).toBe(1);
  });
  it("43k2.54 F1: an Enter the daemon accepted without confirming (HTTP 202, ok false) is unanswered, never cleared; exit 76", async () => {
    const human = await run(["unknown-submit", "hello there", "--verify"]);
    expect(human.stdout.join("\n")).not.toMatch(/^Sent to/m);
    expect(human.stdout.join("\n")).not.toMatch(CLEARED_CLAIM);
    expect(human.stdout.join("\n")).toContain("Submitted to unknown-submit, unconfirmed");
    expect(human.exitCode).toBe(76);
    const json = await run(["unknown-submit", "hello there", "--verify", "--json"]);
    expect(envelopeOf(json.stdout)["effectCheck"]).toMatchObject({ remedy: "submit-unanswered", detail: "fixture: input may have landed" });
    expect(json.exitCode).toBe(76);
  });

  it("keeps the transport outcome for an unguided initial capture failure", async () => {
    const human = await run(["unguided-initial-503", "hello there", "--verify"]);
    expect(human.stdout.join("\n")).toContain("Sent to unguided-initial-503");
    expect(human.exitCode).toBeUndefined();
    expect(submits).toEqual([]);
    const json = await run(["unguided-initial-503", "hello there", "--verify", "--json"]);
    expect(envelopeOf(json.stdout)["ok"]).toBe(true);
    expect(json.exitCode).toBeUndefined();
    expect(submits).toEqual([]);
  });

  it.each([200, 403])("initial guided %s capture with a cleared-looking pane remains unconfirmed", async (status) => {
    const result = await run([`guided-initial-clear-${String(status)}`, "hello there", "--verify", "--json"]);
    expect(submits).toEqual([]);
    expect(occurrences(result.stdout.join("\n"), GUIDED200_WHAT_TO_DO)).toBe(1);
    expect(envelopeOf(result.stdout)).toMatchObject({ ok: false, verified: false, outcome: "capture-refused" });
    expect(result.exitCode).toBe(1);
  });

  it.each([200, 403])("initial guided %s capture stops a fan-out before later guarded Enter", async (status) => {
    const session = `guided-initial-${String(status)}`;
    for (const json of [false, true]) {
      const result = await run(["--to", `${session},cleared-recheck`, "hello there", "--verify", ...(json ? ["--json"] : [])]);
      expect(submits).toEqual([]);
      expect(captures["cleared-recheck"]).toBeUndefined();
      expect(occurrences([...result.stdout, ...result.stderr].join("\n"), GUIDED200_WHAT_TO_DO)).toBe(1);
      if (json) {
        const envelope = envelopeOf(result.stdout);
        expect(envelope["ok"]).toBe(false);
        const rows = envelope["results"] as Record<string, unknown>[];
        expect(rows.find(row => row["sessionName"] === session)).toMatchObject({ ok: false, outcome: "capture-refused" });
        const unexamined = rows.find(row => row["sessionName"] === "cleared-recheck");
        expect(unexamined).toMatchObject({ ok: false, outcome: "capture-unconfirmed" });
        expect(unexamined?.["error"]).toContain("not attempted");
      } else expect(result.stdout.join("\n")).toMatch(/capture refused[\s\S]*not attempted/i);
      expect(result.exitCode).toBe(1);
    }
  });

  it("a guided post-submit recheck stops later fan-out guarded Enter", async () => {
    for (const json of [false, true]) {
      const result = await run(["--to", "guided200-recheck,cleared-recheck", "hello there", "--verify", ...(json ? ["--json"] : [])]);
      expect(submits).toEqual(["guided200-recheck"]);
      expect(captures["cleared-recheck"]).toBeUndefined();
      expect(occurrences([...result.stdout, ...result.stderr].join("\n"), GUIDED200_WHAT_TO_DO)).toBe(1);
      if (json) expect(envelopeOf(result.stdout)["ok"]).toBe(false);
      expect(result.exitCode).toBe(1);
    }
  });

  it("human, refused (403) recheck: unconfirmed, the refusal's what_to_do is shown, no cleared claim, not a success", async () => {
    const { stdout, stderr, exitCode } = await run(["refused-recheck", "hello there", "--verify"]);
    const all = [...stdout, ...stderr].join("\n");
    expect(submits).toEqual(["refused-recheck"]); // the one guarded Enter fired, and only one
    expect(captures["refused-recheck"]).toBe(2); // the detector, then the refused recheck
    expect(all).not.toMatch(CLEARED_CLAIM);
    expect(all).toMatch(/unconfirmed/i);
    expect(occurrences(all, `what to do: ${FIXTURE_WHAT_TO_DO}`)).toBe(1);
    expect(exitCode).toBe(76);
  });

  it("json, refused (403) recheck: the effect is submitted-unconfirmed with the refusal's what_to_do; no delivered claim", async () => {
    const { stdout, exitCode } = await run(["refused-recheck", "hello there", "--verify", "--json"]);
    const envelope = envelopeOf(stdout);
    const effect = envelope["effectCheck"] as Record<string, unknown>;
    expect(effect).toMatchObject({ checked: true, state: "staged", remedy: "submitted-unconfirmed", whatToDo: FIXTURE_WHAT_TO_DO });
    expect(String(effect["detail"])).toMatch(/unauthorized|403/);
    expect(envelope["verified"]).toBe(false);
    expect(envelope["outcome"]).toBe("submit-unconfirmed");
    expect(JSON.stringify(envelope)).not.toContain("submitted-cleared");
    expect(exitCode).toBe(76);
  });

  it("human and json, unreadable (500, no pane) recheck: unconfirmed with the capture's own reason, no what_to_do invented", async () => {
    const human = await run(["unreadable-recheck", "hello there", "--verify"]);
    const all = [...human.stdout, ...human.stderr].join("\n");
    expect(all).not.toMatch(CLEARED_CLAIM);
    expect(all).toMatch(/unconfirmed/i);
    expect(all).toContain("capture failed: pane gone");
    expect(all).not.toContain("what to do:");
    expect(human.exitCode).toBe(76);
    const json = await run(["unreadable-recheck", "hello there", "--verify", "--json"]);
    const effect = envelopeOf(json.stdout)["effectCheck"] as Record<string, unknown>;
    expect(effect).toMatchObject({ remedy: "submitted-unconfirmed", detail: "capture failed: pane gone" });
    expect(effect).not.toHaveProperty("whatToDo");
    expect(json.exitCode).toBe(76);
  });

  it("control: a readable cleared recheck still reports submitted-cleared, in human and JSON, and is not a failure", async () => {
    const human = await run(["cleared-recheck", "hello there", "--verify"]);
    const all = [...human.stdout, ...human.stderr].join("\n");
    expect(all).toContain("the staged text left the prompt");
    expect(all).not.toMatch(/unconfirmed/i);
    expect(human.exitCode).toBeUndefined();
    const json = await run(["cleared-recheck", "hello there", "--verify", "--json"]);
    const envelope = envelopeOf(json.stdout);
    expect((envelope["effectCheck"] as Record<string, unknown>)["remedy"]).toBe("submitted-cleared");
    expect(envelope["outcome"]).toBe("delivered");
    expect(json.exitCode).toBeUndefined();
  });

  it("fan-out, human: the refused recipient is unconfirmed (with what_to_do), never counted delivered; the cleared one is", async () => {
    const { stdout, stderr, exitCode } = await run(["--to", "cleared-recheck,refused-recheck", "hello there", "--verify"]);
    const all = [...stdout, ...stderr].join("\n");
    const refusedLines = stdout.filter((l) => l.startsWith("refused-recheck:"));
    expect(refusedLines).toHaveLength(1);
    expect(refusedLines[0]).toMatch(/unconfirmed/i);
    expect(refusedLines[0]).not.toMatch(/consumed\)|cleared/i);
    expect(all).toContain(`what to do: ${FIXTURE_WHAT_TO_DO}`);
    expect(stdout.find((l) => l.startsWith("cleared-recheck:"))).toMatch(/cleared by one guarded Enter \(consumed\)/);
    expect(all).toContain("1/2 delivered, 1 unconfirmed");
    expect(exitCode).toBe(76);
  });

  it("fan-out, json: the refused recipient's row is not a delivery and says unconfirmed; the aggregate counts only the cleared one", async () => {
    const { stdout, exitCode } = await run(["--to", "cleared-recheck,refused-recheck", "hello there", "--verify", "--json"]);
    const envelope = envelopeOf(stdout);
    const rows = envelope["results"] as Record<string, unknown>[];
    expect(rows.find((r) => r["sessionName"] === "refused-recheck")).toMatchObject({ ok: false, verified: false, outcome: "submit-unconfirmed" });
    expect(rows.find((r) => r["sessionName"] === "cleared-recheck")).toMatchObject({ ok: true });
    expect(envelope["sent"]).toBe(1);
    const checks = envelope["effectChecks"] as { sessionName: string; effect: Record<string, unknown> }[];
    expect(checks.find((c) => c.sessionName === "refused-recheck")?.effect).toMatchObject({ remedy: "submitted-unconfirmed", whatToDo: FIXTURE_WHAT_TO_DO });
    expect(exitCode).toBe(76);
  });
  // ---- workspaces-b36y review (verify-qa2): F1, a guided 200 recheck; F2, no success indicator beside an unconfirmed verdict ----

  it("F1 human, guided 200 recheck with a cleared pane: unconfirmed, its what_to_do once, no cleared claim, exit 76", async () => {
    const { stdout, stderr, exitCode } = await run(["guided200-recheck", "hello there", "--verify"]);
    const all = [...stdout, ...stderr].join("\n");
    expect(submits).toEqual(["guided200-recheck"]);
    expect(all).not.toMatch(CLEARED_CLAIM);
    expect(all).toMatch(/unconfirmed/i);
    expect(occurrences(all, `what to do: ${GUIDED200_WHAT_TO_DO}`)).toBe(1);
    expect(exitCode).toBe(76);
  });

  it("F1 json, guided 200 recheck: ok false, submit-unconfirmed, remedy submitted-unconfirmed with the what_to_do", async () => {
    const { stdout, exitCode } = await run(["guided200-recheck", "hello there", "--verify", "--json"]);
    const envelope = envelopeOf(stdout);
    expect(envelope).toMatchObject({ ok: false, verified: false, outcome: "submit-unconfirmed" });
    expect(envelope["effectCheck"]).toMatchObject({ remedy: "submitted-unconfirmed", whatToDo: GUIDED200_WHAT_TO_DO });
    expect(JSON.stringify(envelope)).not.toContain("submitted-cleared");
    expect(exitCode).toBe(76);
  });

  it("F1 fan-out, human and json: the guided 200 recipient is unconfirmed with its hint, never delivered; the aggregate ok is false", async () => {
    const human = await run(["--to", "cleared-recheck,guided200-recheck", "hello there", "--verify"]);
    const all = [...human.stdout, ...human.stderr].join("\n");
    const line = human.stdout.filter((l) => l.startsWith("guided200-recheck:"));
    expect(line).toHaveLength(1);
    expect(line[0]).toMatch(/unconfirmed/i);
    expect(line[0]).not.toMatch(CLEARED_CLAIM);
    expect(occurrences(all, `what to do: ${GUIDED200_WHAT_TO_DO}`)).toBe(1);
    expect(all).toContain("1/2 delivered, 1 unconfirmed");
    expect(human.exitCode).toBe(76);
    const json = await run(["--to", "cleared-recheck,guided200-recheck", "hello there", "--verify", "--json"]);
    const envelope = envelopeOf(json.stdout);
    expect(envelope["ok"]).toBe(false);
    expect((envelope["results"] as Record<string, unknown>[]).find((r) => r["sessionName"] === "guided200-recheck"))
      .toMatchObject({ ok: false, verified: false, outcome: "submit-unconfirmed" });
    expect(envelope["sent"]).toBe(1);
    expect(json.exitCode).toBe(76);
  });

  // workspaces-fr8q item 3: the unconfirmed line says WHY the recheck proved nothing: a guided refusal is "refused", an
  // unreadable pane is "could not read the pane"; neither wording stands in for the other.
  it("fr8q: the unconfirmed line names a refused recheck as refused and an unreadable one as unreadable", async () => {
    const refused = (await run(["refused-recheck", "hello there", "--verify"])).stdout[0];
    expect(refused).toMatch(/, but the recheck capture was refused \(/);
    expect(refused).not.toContain("could not read the pane");
    const unreadable = (await run(["unreadable-recheck", "hello there", "--verify"])).stdout.find((l) => l.includes('unconfirmed')) ?? "";
    expect(unreadable).toContain(", but the recheck could not read the pane (capture failed: pane gone)");
    expect(unreadable).not.toContain("was refused");
  });

  it("F2 human, refused recheck: one submitted-and-unconfirmed line, then the hint; no bare success line", async () => {
    const { stdout, exitCode } = await run(["refused-recheck", "hello there", "--verify"]);
    expect(stdout.filter((l) => /^Sent to\b/.test(l))).toEqual([]);
    expect(stdout.filter((l) => /\b(delivered|cleared)\b/i.test(l))).toEqual([]);
    expect(stdout[0]).toMatch(/^Submitted to refused-recheck, unconfirmed\b/);
    expect(stdout[1]).toBe(`what to do: ${FIXTURE_WHAT_TO_DO}`);
    expect(exitCode).toBe(76);
  });

  it("F2 json, refused recheck: top-level ok is false, agreeing with exit 76; outcome and remedy still say unconfirmed (do not resend)", async () => {
    const { stdout, exitCode } = await run(["refused-recheck", "hello there", "--verify", "--json"]);
    const envelope = envelopeOf(stdout);
    expect(envelope).toMatchObject({ ok: false, outcome: "submit-unconfirmed" });
    expect(envelope["effectCheck"]).toMatchObject({ remedy: "submitted-unconfirmed" });
    expect(exitCode).toBe(76);
  });

  it("F2 fan-out json: the aggregate ok is false when a target is unconfirmed, and true when every target cleared", async () => {
    const mixed = await run(["--to", "refused-recheck,cleared-recheck", "hello there", "--verify", "--json"]);
    expect(envelopeOf(mixed.stdout)["ok"]).toBe(false);
    expect(mixed.exitCode).toBe(1);
    const clear = await run(["--to", "cleared-recheck", "hello there", "--verify", "--json"]);
    expect(envelopeOf(clear.stdout)["ok"]).toBe(true);
    expect(clear.exitCode).toBeUndefined();
  });

  it("control: a readable cleared single send keeps ok true and its success line", async () => {
    const human = await run(["cleared-recheck", "hello there", "--verify"]);
    expect(human.stdout[0]).toBe("Sent to cleared-recheck");
    const json = await run(["cleared-recheck", "hello there", "--verify", "--json"]);
    expect(envelopeOf(json.stdout)["ok"]).toBe(true);
  });

  // workspaces-b36y review N7 (exec-cos ruling 03:35Z): a staged-not-consumed send is the same class as F2. The recheck read
  // the pane and the text is still there (or the one Enter was refused), so "Sent to" would be a false success claim.
  const STILL_STAGED_HEAD = (seat: string): string => `Typed to ${seat}, still staged (not submitted)`;

  it("S1 human, Enter sent but the text is still at the prompt: one still-staged line, then the remedy; no Sent to, no Verified", async () => {
    const { stdout, stderr, exitCode } = await run(["still-staged-recheck", "hello there", "--verify"]);
    expect(submits).toEqual(["still-staged-recheck"]);
    expect(stdout[0]).toBe(STILL_STAGED_HEAD("still-staged-recheck"));
    expect(stdout[1]).toMatch(/^Remedy: one guarded Enter submitted, but the text is STILL at the prompt/);
    expect(stdout).toHaveLength(2);
    expect([...stdout, ...stderr].filter((l) => /^(Sent to|Verified:)/.test(l))).toEqual([]);
    expect(exitCode).toBe(76);
  });

  it("S2 human, the one guarded Enter refused: one still-staged line, then the remedy; no Sent to, no Verified", async () => {
    const { stdout, stderr, exitCode } = await run(["refused-submit", "hello there", "--verify"]);
    expect(submits).toEqual(["refused-submit"]);
    expect(stdout[0]).toBe(STILL_STAGED_HEAD("refused-submit"));
    expect(stdout[1]).toMatch(/^Remedy: the single guarded Enter \(submit path\) was refused \(fixture: submit refused\)/);
    expect(stdout).toHaveLength(2);
    expect([...stdout, ...stderr].filter((l) => /^(Sent to|Verified:)/.test(l))).toEqual([]);
    expect(exitCode).toBe(76);
  });

  it("S3 json, both staged-not-consumed shapes: ok false with exit 76; outcome and remedy kept", async () => {
    for (const [seat, remedy] of [["still-staged-recheck", "submitted-still-staged"], ["refused-submit", "submit-refused"]] as const) {
      const { stdout, exitCode } = await run([seat, "hello there", "--verify", "--json"]);
      const envelope = envelopeOf(stdout);
      expect(envelope).toMatchObject({ ok: false, verified: false, outcome: "staged-not-consumed" });
      expect(envelope["effectCheck"]).toMatchObject({ state: "staged", remedy });
      expect(exitCode).toBe(76);
    }
  });

  it("5zkyt: an Enter whose answer cannot be read may have been pressed: unconfirmed, exit 76, one Enter", async () => {
    const human = await run(["garbled-submit", "hello there", "--verify"]);
    expect(submits).toEqual(["garbled-submit"]);
    expect(human.stdout[0]).toMatch(/^Submitted to garbled-submit, unconfirmed — .*no answer came back for the Enter/);
    expect([human.exitCode, human.stderr]).toEqual([76, []]);
  });

  it("5zkyt: a refused Enter says the text is at the prompt and not to resend it", async () => {
    const { stdout } = await run(["refused-submit", "hello there", "--verify"]);
    expect(stdout[1]).toContain("Do not resend: the text is already at the prompt.");
  });

  it.each([false, true])("5zkyt fan-out: a staged seat beside one whose pane could not be read exits 1, not 76 (json=%s)", async (json) => {
    const { exitCode } = await run(["--to", "still-staged-recheck,guided-initial-403", "hello there", "--verify", ...(json ? ["--json"] : [])]);
    expect(submits).toEqual(["still-staged-recheck"]);
    expect(exitCode).toBe(1);
  });

  it("5zkyt: an error that is not the transport's is still thrown", async () => {
    const bug = new TypeError("fixture: a defect in the client");
    const client = asDaemonClient({
      post: (path: string, body?: unknown) => (body as Record<string, unknown>)["submitOnly"] === true ? Promise.reject(bug)
        : Promise.resolve({ status: 200, data: path.endsWith("/capture") ? { content: STAGED_PANE } : { ok: true, verified: true, outcome: "delivered" } }),
    });
    const send = sendCommand({ ...deps(), clientFactory: () => client });
    await expect(send.parseAsync(["still-staged-recheck", "hello there", "--verify"], { from: "user" })).rejects.toBe(bug);
  });

  it("5zkyt: --help names every exit code of rig send and says 76 is not to be resent", () => {
    let help = "";
    sendCommand(deps()).configureOutput({ writeOut: (text) => { help += text; } }).outputHelp();
    const codes = help.slice(help.indexOf("Exit codes:"));
    expect([...codes.matchAll(/^ {2}(\d+) {2,}/gm)].map((m) => m[1])).toEqual(["0", "1", "2", "75", "76"]);
    expect(codes.slice(codes.indexOf("  76  "))).toMatch(/--verify[\s\S]*at the target's prompt[\s\S]*Do NOT resend/);
  });

  it("S4 fan-out, per row: a staged-not-consumed row is never sent or delivered; json rows and the aggregate ok are false", async () => {
    const human = await run(["--to", "still-staged-recheck,refused-submit,cleared-recheck", "hello there", "--verify"]);
    for (const seat of ["still-staged-recheck", "refused-submit"]) {
      const rows = human.stdout.filter((l) => l.startsWith(`${seat}:`));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(new RegExp(`^${seat}: staged, not consumed — Remedy: `));
    }
    expect(human.stdout).toContain("cleared-recheck: sent — staged at the prompt, cleared by one guarded Enter (consumed)");
    expect(human.stdout.join("\n")).toContain("1/3 delivered, 2 staged-not-consumed");
    expect(human.exitCode).toBe(76);
    const json = await run(["--to", "still-staged-recheck,refused-submit,cleared-recheck", "hello there", "--verify", "--json"]);
    const envelope = envelopeOf(json.stdout);
    expect(envelope["ok"]).toBe(false);
    for (const seat of ["still-staged-recheck", "refused-submit"]) {
      expect((envelope["results"] as Record<string, unknown>[]).find((r) => r["sessionName"] === seat))
        .toMatchObject({ ok: false, verified: false, outcome: "staged-not-consumed" });
    }
    expect(json.exitCode).toBe(76);
  });
});
