import { clockReading } from "./helpers/clock-reading.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
// S10 CUTOVER — the slice-11 locked receipts, carried through the relay→subsystem cutover
// (ported from the retired cli/test/slack-orchestration.test.ts; the semantics under test are
// the LOCKED durability contract and must hold unchanged on the successor path), PLUS the
// dual-path ABSENCE receipts: every delivery class is carried by the SUBSYSTEM path (driver →
// in-process wire → chat.postMessage delivery) and by nothing else — the relay modules are
// deleted (compile-time absence) and the fetch capture proves no webhook is ever dialed.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SeenStore, DeadLetterStore, type StateFsOps } from "../src/domain/gateway/slack/state-store.js";
import { InboundRouter, shouldIngest, handleEnvelope, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import { seedBacklogAsHistory, type QueueItem, type OutboundQueuePort } from "../src/domain/gateway/slack/queue-access.js";
import { SlackOutboundDriver, OUTBOUND_OP } from "../src/domain/gateway/slack/outbound-driver.js";
import { subsystemSlackDeliver } from "./helpers/slack-gateway-files.js";
import { buildInProcessWire } from "../src/domain/gateway/gateway-subsystem.js";
import type { SlackTransport } from "../src/domain/gateway/slack/slack-api.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { must } from "./helpers/must.js";

function memFs(): StateFsOps {
  const files: Map<string, string> = new Map();
  return {
    readFileIfPresent: (p: string) => files.get(p) ?? null,
    readFileSync: (p) => {
      if (!files.has(p)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return must(files.get(p));
    },
    appendFileSync: (p, d) => files.set(p, (files.get(p) ?? "") + d),
    writeFileSync: (p, d) => files.set(p, d),
    rename: (from, to) => {
      files.set(to, files.get(from) ?? "");
      files.delete(from);
    },
    mkdirp: () => { return; },
  };
}
const clock = () => new Date("2026-08-26T00:00:00.000Z");
const flush = () => new Promise((r) => setTimeout(r, 5));

const ALERT: QueueItem = {
  qitemId: mintQitemId("qitem-a1"),
  destinationSession: "human-founder@kernel",
  tags: ["founder-alert"],
  state: "pending",
  summary: "Decide X",
  body: "full body here",
};

function fakePort(items: QueueItem[]): OutboundQueuePort & { listCalls: number } {
  const port = {
    listCalls: 0,
    listHumanAlerts() {
      port.listCalls++;
      return Promise.resolve(items);
    },
  };
  return port;
}

/** Capture every outbound HTTP call: url + parsed JSON body. 2xx by default. */
function capturingFetch(status = 200): { transport: SlackTransport; calls: { url: string; body: Record<string, unknown> }[] } {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  return {
    calls,
    transport: slackTransportFromFetch((url: string, init?: RequestInit) => {
      const raw = typeof init?.body === "string" ? init.body : "{}";
      calls.push({ url, body: JSON.parse(raw) as Record<string, unknown> });
      return Promise.resolve(new Response(JSON.stringify({ ok: status === 200, ts: "1724.0001", error: status === 200 ? undefined : "posting_failed" }), {
        status,
        headers: { "content-type": "application/json" },
      }));
    }),
  };
}

/** Compose the REAL subsystem outbound path over a temp home: driver → wire → delivery. */
function composeOutbound(home: string, port: OutboundQueuePort, transport: SlackTransport, fsx = memFs()) {
  const outboundSeen = new SeenStore("/s/outbound-seen.jsonl", fsx, clockReading(clock));
  const delivered = new SeenStore("/s/delivered.jsonl", fsx, clockReading(clock));
  const attempted = new SeenStore("/s/attempted.jsonl", fsx, clockReading(clock));
  let release: (q: string) => void = () => { return; };
  const deliver = subsystemSlackDeliver({
    botToken: "xox" + "b-EXAMPLE-fake",
    channel: "C-TEST",
    sourceLabel: "vm",
    transport,
    delivered,
    attempted,
    outboundSeen,
    release: (q) => { release(q); },
  });
  const wire = buildInProcessWire({ bufferFiles: nodeDispatchBufferFiles, home, ops: [OUTBOUND_OP], deliver });
  const driver = new SlackOutboundDriver({ bufferFiles: nodeDispatchBufferFiles,
    home,
    queue: port,
    seen: outboundSeen,
    filter: { minimumLevel: "NOTICE" },
    dispatch: (op, ref, payload) => wire.dispatcher.dispatch(op, ref, payload),
  });
  release = (q) => { driver.release(q); };
  return { driver, wire, outboundSeen, delivered };
}

describe("S10 cutover — outbound classes ride the SUBSYSTEM path (slice-11 items 1,2,3 preserved)", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "s10-cut-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("outbound TEXT: fresh alert → chat.postMessage (NEVER a webhook); seen marked AFTER the 2xx", async () => {
    const { transport, calls } = capturingFetch(200);
    const { driver, outboundSeen } = composeOutbound(home, fakePort([ALERT]), transport);
    const sweep = await driver.sweepOnce();
    await flush();
    expect(sweep.dispatched).toEqual(["qitem-a1"]);
    expect(outboundSeen.load().has("qitem-a1")).toBe(true); // marked after success
    // Dual-path absence, transport level: the ONLY HTTP call is the Web API post — no webhook.
    expect(calls).toHaveLength(1);
    expect(must(calls[0]).url).toBe("https://slack.com/api/chat.postMessage");
    expect(calls.some((c) => c.url.includes("hooks.slack.com"))).toBe(false);
    expect(must(calls[0]).body["channel"]).toBe("C-TEST");
  });

  it("item 2 idempotent: a second sweep posts nothing", async () => {
    const { transport, calls } = capturingFetch(200);
    const { driver } = composeOutbound(home, fakePort([ALERT]), transport);
    await driver.sweepOnce();
    await flush();
    const s2 = await driver.sweepOnce();
    await flush();
    expect(s2.fresh).toBe(0);
    expect(calls).toHaveLength(1); // one post total
  });

  it("item 3 fail-visible: a failed post is retained (durable buffer), NOT seen; recovery replays exactly it", async () => {
    const bad = capturingFetch(500);
    const { driver, outboundSeen } = composeOutbound(home, fakePort([ALERT]), bad.transport);
    await driver.sweepOnce();
    await flush();
    expect(outboundSeen.load().has("qitem-a1")).toBe(false); // not dropped, not lied about
    expect(bad.calls).toHaveLength(1);
    // A later sweep does NOT double-dispatch (in-flight guard): the durable buffer owns the retry.
    const s2 = await driver.sweepOnce();
    await flush();
    expect(s2.dispatched).toEqual([]);
    expect(bad.calls).toHaveLength(1);
    // Recovery = the next activation replays the retained decision through delivery (no-loss).
    // Replay is a network action, so it rides startServices() — the post-bind half.
    const good = capturingFetch(200);
    const fsx2 = memFs();
    const next = composeOutbound(home, fakePort([]), good.transport, fsx2);
    next.wire.startServices?.();
    await flush();
    expect(good.calls).toHaveLength(1);
    expect(must(good.calls[0]).url).toBe("https://slack.com/api/chat.postMessage");
  });

  it("outbound IMAGE: an https evidenceRef rides as a Block Kit image on the SAME single path (A5b)", async () => {
    const IMG = "https://example.invalid/PROGRAM-BOARD-row.png";
    const { transport, calls } = capturingFetch(200);
    const { driver } = composeOutbound(home, fakePort([{ ...ALERT, qitemId: mintQitemId("qitem-img"), evidenceRef: IMG }]), transport);
    await driver.sweepOnce();
    await flush();
    const blocks = (must(calls[0]).body["blocks"] ?? []) as { type?: string; image_url?: string }[];
    const images = blocks.filter((b) => b.type === "image");
    expect(images).toHaveLength(1);
    expect(must(images[0]).image_url).toBe(IMG);
  });

  it("A5b NEGATIVE CONTROL: a non-https evidenceRef emits NO image block (hygiene rail intact)", async () => {
    const { transport, calls } = capturingFetch(200);
    const { driver } = composeOutbound(home, fakePort([{ ...ALERT, qitemId: mintQitemId("qitem-local"), evidenceRef: "/tmp/local-only.png" }]), transport);
    await driver.sweepOnce();
    await flush();
    const blocks = (must(calls[0]).body["blocks"] ?? []) as { type?: string }[];
    expect(blocks.filter((b) => b.type === "image")).toHaveLength(0);
  });

  it("item 9: enable seeds the backlog as history — the next sweep posts NOTHING (no replay storm)", async () => {
    const fsx = memFs();
    const seen = new SeenStore("/s/outbound-seen.jsonl", fsx, clockReading(clock));
    const seed = await seedBacklogAsHistory({ queue: fakePort([ALERT]), seen, filter: { minimumLevel: "NOTICE" } });
    expect(seed.seeded).toBe(1);
    expect(seed.onlineStatus).toMatch(/ENABLED/);
    const { transport, calls } = capturingFetch(200);
    const { driver } = composeOutbound(home, fakePort([ALERT]), transport, fsx);
    const sweep = await driver.sweepOnce();
    expect(sweep.fresh).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("B5: seeding covers the COMPLETE backlog (150 > the old CLI default 100)", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({
      qitemId: mintQitemId(`q-${String(i)}`), destinationSession: "human-founder@kernel", tags: ["founder-alert"], state: "pending", summary: `s${String(i)}`,
    }));
    const seen = new SeenStore("/s/seen.jsonl", memFs(), clockReading(clock));
    const seed = await seedBacklogAsHistory({ queue: fakePort(many), seen, filter: { minimumLevel: "NOTICE" } });
    expect(seed.seeded).toBe(150);
    expect(seen.load().size).toBe(150);
  });
});

describe("Slice-11 INBOUND shouldIngest — loop-safety + T1076 non-text ignore (unchanged)", () => {
  const base: SlackEvent = { type: "message", user: "U1", text: "hello", ts: "1.1" };
  it("ingests a genuine human message", () => { expect(shouldIngest(base)).toBe(true); });
  it("ingests app_mention", () => { expect(shouldIngest({ ...base, type: "app_mention" })).toBe(true); });
  it("rejects bot posts (loop guard)", () => { expect(shouldIngest({ ...base, bot_id: "B1" })).toBe(false); });
  it("rejects subtypes (edits/joins; file_share is admitted with files since OPR.0.5.6.2)", () => { expect(shouldIngest({ ...base, subtype: "message_changed" })).toBe(false); });
  it("OPR.0.5.6.2 (T1076 replaced): file-bearing messages are ADMITTED — files are work, not noise", () => { expect(shouldIngest({ ...base, files: [{ id: "F1" }] })).toBe(true); });
  it("rejects empty/absent text and userless", () => {
    expect(shouldIngest({ ...base, text: "   " })).toBe(false);
    expect(shouldIngest({ ...base, user: undefined })).toBe(false);
  });
});

describe("Slice-11 INBOUND routing — never-drop, on the in-process queue port (items 4,8)", () => {
  const mk = (createBehavior: () => string | Error) => {
    let n = 0;
    const queue = {
      createQitem: () => {
        n++;
        const r = createBehavior();
        if (r instanceof Error) return Promise.reject(r);
        return Promise.resolve(mintQitemId(r));
      },
    };
    const fs = memFs();
    const seen = new SeenStore("/s/seen.jsonl", fs, clockReading(clock));
    const dead: DeadLetterStore<SlackEvent> = new DeadLetterStore("/s/dead.jsonl", fs, clockReading(clock));
    const router = new InboundRouter({ queue, seen, deadLetter: dead, destination: "operator-agent@kernel", resolveSender: (u) => ({ admitted: true, source: `human-${u}@kernel` }) });
    return { seen, dead, router, createCount: () => n };
  };
  const ev: SlackEvent = { type: "message", user: "U1", text: "hi team", ts: "100.1", channel: "C1" };

  it("item 4: human message → durable qitem, seen after", async () => {
    const h = mk(() => "qitem-in-1");
    const r = await h.router.route(ev);
    expect(r.landed).toBe(true);
    expect(r.qitemId).toBe("qitem-in-1");
    expect(h.seen.load().has("C1:100.1")).toBe(true);
  });

  it("item 8: dedup by ts — same event twice creates ONE qitem", async () => {
    const h = mk(() => "qitem-in-1");
    await h.router.route(ev);
    await h.router.route(ev);
    expect(h.createCount()).toBe(1);
  });

  it("item 8: in-flight guard — concurrent same-ts dispatch creates ONE", async () => {
    const h = mk(() => "qitem-in-1");
    await Promise.all([h.router.route(ev), h.router.route(ev)]);
    expect(h.createCount()).toBe(1);
  });

  it("item 8: create FAILURE → dead-lettered before return, NOT seen, survives, then recovers", async () => {
    let fail = true;
    const h = mk(() => (fail ? new Error("daemon busy") : "qitem-in-9"));
    const r = await h.router.route(ev);
    expect(r.landed).toBe(false);
    expect(h.seen.load().has("C1:100.1")).toBe(false);
    const peek = h.dead.readAll();
    expect(peek).toHaveLength(1);
    expect(must(peek[0]).attempts).toBe(1);
    expect(h.dead.readAll()).toHaveLength(1); // non-destructive read
    fail = false;
    const rr = await h.router.retryDeadLetters();
    expect(rr.landed).toBe(1);
    expect(h.seen.load().has("C1:100.1")).toBe(true);
    expect(h.dead.readAll()).toHaveLength(0);
  });

  it("item 8: zero-drop across MANY failures", async () => {
    const h = mk(() => new Error("still down"));
    await h.router.route(ev);
    for (let round = 0; round < 4; round++) await h.router.retryDeadLetters();
    const remaining = h.dead.readAll();
    expect(remaining).toHaveLength(1);
    expect(must(remaining[0]).attempts).toBeGreaterThanOrEqual(5);
  });
});

describe("Slice-11 INBOUND handleEnvelope — fast-ack (item 8, unchanged)", () => {
  const mkRouter = () => {
    const fs = memFs();
    return new InboundRouter({
      queue: { createQitem: () => Promise.resolve(mintQitemId("qitem-x")) },
      seen: new SeenStore("/s/seen.jsonl", fs, clockReading(clock)),
      deadLetter: new DeadLetterStore<SlackEvent>("/s/dead.jsonl", fs, clockReading(clock)),
      destination: "operator-agent@kernel",
      resolveSender: (u) => ({ admitted: true, source: `human-${u}@kernel` }),
    });
  };

  it("acks EVERY envelope with an id — even a non-ingestible one", async () => {
    let acked = 0;
    await handleEnvelope({ envelope_id: "e1", type: "events_api", payload: { event: { type: "message", bot_id: "B", ts: "1" } } }, () => acked++, mkRouter());
    expect(acked).toBe(1);
  });

  it("acks then routes a human message", async () => {
    let acked = 0;
    await handleEnvelope(
      { envelope_id: "e2", type: "events_api", payload: { event: { type: "message", user: "U1", text: "hi", ts: "2.2", channel: "C1" } } },
      () => acked++,
      mkRouter(),
    );
    expect(acked).toBe(1);
  });

  it("acks a disconnect envelope and does not route", async () => {
    let acked = 0;
    await handleEnvelope({ envelope_id: "e3", type: "disconnect", reason: "refresh" }, () => acked++, mkRouter());
    expect(acked).toBe(1);
  });
});

describe("P28 — ignore-path telemetry discriminates the rejection branch (unchanged)", () => {
  const mkRouterStub = () =>
    new InboundRouter({
      queue: { createQitem: () => Promise.resolve(mintQitemId("qitem-p28")) },
      seen: new SeenStore("/s/p28.jsonl", memFs(), clockReading(clock)),
      deadLetter: new DeadLetterStore("/s/p28d.jsonl", memFs(), clockReading(clock)),
      destination: "operator-agent@kernel",
      resolveSender: () => ({ admitted: true, source: "human-founder@external" }),
    });

  async function logFor(ev: Record<string, unknown>): Promise<string> {
    const lines: string[] = [];
    await handleEnvelope({ envelope_id: "e", type: "events_api", payload: { event: ev } }, () => { return; }, mkRouterStub(), (m) => lines.push(m));
    return lines.join("\n");
  }

  it("logs a valid attachment count without rendering a malformed length", async () => {
    const base = { type: "message", bot_id: "B1", channel: "C1" };
    expect(await logFor({ ...base, files: [{}, {}] }))
      .toBe("ignored non-ingestible event type=message subtype=- files=2 channel=C1 reason=bot_id");
    expect(await logFor(base)).toBe("ignored non-ingestible event type=message subtype=- files=0 channel=C1 reason=bot_id");
    const lines: string[] = [];
    let acked = 0;
    const event: Record<string, unknown> = { ...base, files: { length: "private-content" } };
    const result = await handleEnvelope({ envelope_id: "e", type: "events_api", payload: { event } },
      () => { acked++; }, mkRouterStub(), (m) => lines.push(m));
    expect(acked).toBe(1);
    expect(result).toEqual({ status: "ignored", reason: "bot_id" });
    expect(lines).toEqual(["ignored non-ingestible event type=message subtype=- file count unavailable channel=C1 reason=bot_id"]);
  });

  it("names the CHANNEL and the bot_id branch", async () => {
    const out = await logFor({ type: "message", bot_id: "B1", user: "U1", text: "x", channel: "C090L0VFB0U" });
    expect(out).toContain("channel=C090L0VFB0U");
    expect(out).toContain("reason=bot_id");
  });

  it("names the missing-user branch DISTINCTLY (not conflated with bot_id)", async () => {
    const out = await logFor({ type: "message", text: "x", channel: "D0BLHF6VC86" });
    expect(out).toContain("channel=D0BLHF6VC86");
    expect(out).toContain("reason=no-user");
    expect(out).not.toContain("reason=bot_id");
  });

  it("names the empty-text branch DISTINCTLY", async () => {
    const out = await logFor({ type: "message", user: "U1", text: "   ", channel: "C3" });
    expect(out).toContain("reason=empty-text");
    expect(out).not.toContain("reason=no-user");
  });

  it("PRIVACY RAIL: never leaks the user id or the message text", async () => {
    const out = await logFor({ type: "message", user: "U09DAG5D14M", text: "secret body text", channel: "C4" });
    expect(out).not.toContain("U09DAG5D14M");
    expect(out).not.toContain("secret body text");
  });
});
