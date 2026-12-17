import { clockReading } from "./helpers/clock-reading.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
// OPR.0.5.6.2 — inbound images/files: the deferred half of images-both-ways.
// The T1076 seam cleanly IGNORES file-bearing events (ingestDecision rejects
// subtype file_share, then files[]), so a human dropping an image into a mapped
// thread today produces NO row at all. These pins commit the contract: the
// reply row lands carrying our downloaded workspace-local copy by LOCAL path
// (never a Slack URL — ToS: Slack owns nothing), download failure is honest and
// named (never a silent drop of message or file), multiple files stay
// individually attributable, unmapped threads ride slice 10's unrouted-signal
// path with the file included, and loop safety (bot posts, edit subtypes) is
// unchanged. RED at base: the row-landing pins fail at the admission layer.
import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nodeSlackInboundFiles } from "../src/adapters/node-slack-inbound-files.js";
import { InboundRouter, ingestDecision, handleEnvelope, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import { SeenStore, DeadLetterStore } from "../src/domain/gateway/slack/state-store.js";
import { makeThreadRouteResolver } from "../src/domain/gateway/slack/thread-routing.js";
import { makeInboundFilePort } from "../src/domain/gateway/slack/slack-subsystem.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 9, 9, 9]);
const MEDIA_DIR = "/media/slack-inbound";

function memFs() {
  const files: Map<string, string> = new Map();
  return {
    files,
    readFileIfPresent: (p: string) => files.get(p) ?? null,
    readFileSync: (p: string) => { const v = files.get(p); if (v === undefined) throw new Error("ENOENT"); return v; },
    existsSync: (p: string) => files.has(p),
    writeFileSync: (p: string, d: string) => { files.set(p, d); },
    appendFileSync: (p: string, d: string) => { files.set(p, (files.get(p) ?? "") + d); },
    rename: (a: string, b: string) => { files.set(b, files.get(a) ?? ""); files.delete(a); },
    mkdirp: () => { return; },
  };
}
const clock = () => new Date("2026-08-30T01:40:00Z");

/** Stubbed Slack transport: url -> bytes (or an induced failure). */
function stubFetch(routes: Record<string, Uint8Array | { status: number } | { html: true }>) {
  const seenAuth: string[] = [];
  const transport = slackTransportFromFetch((url: string, init?: RequestInit): Promise<Response> => {
    seenAuth.push(((init?.headers as Record<string, string> | undefined)?.["authorization"] ?? ""));
    const hit = routes[url];
    if (hit === undefined) return Promise.resolve(new Response("not found", { status: 404 }));
    if (hit instanceof Uint8Array) return Promise.resolve(new Response(hit.slice().buffer, { status: 200, headers: { "content-type": "application/octet-stream" } }));
    if ("html" in hit) return Promise.resolve(new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }));
    return Promise.resolve(new Response("err", { status: hit.status }));
  });
  return { transport, seenAuth };
}

interface Landed { source: string; destination: string; tags?: string[]; summary: string; body: string }

function harness(opts?: {
  routes?: Record<string, Uint8Array | { status: number } | { html: true }>;
  mapped?: Record<string, string>;
}) {
  const fs = memFs();
  const rows: Landed[] = [];
  const logs: string[] = [];
  const media: Map<string, Uint8Array> = new Map();
  const { transport, seenAuth } = stubFetch(opts?.routes ?? {});
  const filePort = makeInboundFilePort({
    token: "xox" + "b-test-token",
    mediaDir: MEDIA_DIR,
    transport,
    mkdirp: () => { return; },
    writeFile: (p: string, bytes: Uint8Array) => { media.set(p, bytes); },
    log: (m: string) => logs.push(m),
  });
  type ThreadMapArg = Parameters<typeof makeThreadRouteResolver>[0]["map"];
  const threadMap = stubOf<ThreadMapArg>({
    resolveByThread: (threadTs: string) => (opts?.mapped?.[threadTs] ? stubOf<NonNullable<ReturnType<ThreadMapArg["resolveByThread"]>>>({ seat: opts.mapped[threadTs], state: "open" }) : null),
    resolveByConversation: () => null,
  });
  const router = new InboundRouter(stubOf<ConstructorParameters<typeof InboundRouter>[0]>({
    queue: { createQitem: (input) => { rows.push(input); return Promise.resolve(mintQitemId(`qitem-f-${String(rows.length)}`)); } },
    seen: new SeenStore("/s.jsonl", fs, clockReading(clock)),
    deadLetter: new DeadLetterStore<SlackEvent>("/d.jsonl", fs, clockReading(clock)),
    destination: "operator-agent@kernel",
    resolveSender: () => ({ admitted: true, source: "founder@humans" }),
    resolveRoute: makeThreadRouteResolver({
      map: threadMap,
      unroutedDestination: "orch-lead@v-openrig-build",
      log: (m: string) => logs.push(m),
    }),
    files: filePort,
    log: (m: string) => logs.push(m),
  }));
  return { router, rows, media, logs, seenAuth };
}

/** The OUTERMOST real entry: Socket envelope -> fast-ack -> ingestDecision ->
 *  route. Row pins ride THIS path so an admission regression can never hide
 *  behind a direct route() call. */
async function deliver(h: ReturnType<typeof harness>, ev: SlackEvent): Promise<void> {
  await handleEnvelope({ envelope_id: "env-1", type: "events_api", payload: { event: ev } }, () => { return; }, h.router);
}

const F_IMG = { id: "F1", name: "whiteboard sketch.png", mimetype: "image/png", url_private: "https://files.slack.com/files-pri/T1-F1/sketch.png" };
const F_PDF = { id: "F2", name: "notes.pdf", mimetype: "application/pdf", url_private: "https://files.slack.com/files-pri/T1-F2/notes.pdf" };

const fileEvent = (over?: Partial<SlackEvent>): SlackEvent => ({
  type: "message",
  subtype: "file_share",
  user: "U1",
  text: "",
  ts: "500.1",
  channel: "C1",
  thread_ts: "400.0",
  files: [F_IMG],
  ...over,
});

describe("inbound files: admission (the T1076 seam replaced)", () => {
  it("a file_share message with files is ADMITTED (the motivating class)", () => {
    expect(ingestDecision(fileEvent()).ingest).toBe(true);
  });
  it("a file-only message with empty text is admitted (a pure drop has no caption)", () => {
    expect(ingestDecision(fileEvent({ text: "" })).ingest).toBe(true);
  });
  it("loop safety unchanged: a BOT file post is still rejected", () => {
    const d = ingestDecision(fileEvent({ bot_id: "B9" }));
    expect(d.ingest).toBe(false);
    if (!d.ingest) expect(d.reason).toBe("bot_id");
  });
  it("non-file subtypes are still rejected (message_changed)", () => {
    const d = ingestDecision({ type: "message", subtype: "message_changed", user: "U1", text: "edit", ts: "1.1", channel: "C1" });
    expect(d.ingest).toBe(false);
    if (!d.ingest) expect(d.reason).toBe("subtype");
  });
  it("falsy non-string text from unvalidated Socket Mode JSON is cleanly ignored without files and admitted with files (R54 F2)", async () => {
    const h = harness();
    const withWireText = (base: SlackEvent, falsyText: unknown): SlackEvent => {
      const ev: SlackEvent = { ...base };
      const parsed: unknown = JSON.parse(JSON.stringify({ text: falsyText }));
      if (parsed && typeof parsed === "object") Object.assign(ev, parsed);
      return ev;
    };
    for (const falsyText of [0, false, null, ""]) {
      const noFilesEvent = withWireText({ type: "message", user: "U1", ts: "1.1", channel: "C1" }, falsyText);
      const dNoFiles = ingestDecision(noFilesEvent);
      expect(dNoFiles, `ingestDecision(no-files) text=${JSON.stringify(falsyText)}`).toEqual({ ingest: false, reason: "empty-text" });

      let acked = 0;
      const res = await handleEnvelope(
        {
          envelope_id: `env-r54-f2-${String(falsyText)}`,
          type: "events_api",
          payload: { event: noFilesEvent },
        },
        () => { acked += 1; },
        h.router,
      );
      expect(acked).toBe(1);
      expect(res, `handleEnvelope(no-files) text=${JSON.stringify(falsyText)}`).toEqual({ status: "ignored", reason: "empty-text" });

      const withFilesEvent = withWireText(fileEvent(), falsyText);
      const dWithFiles = ingestDecision(withFilesEvent);
      expect(dWithFiles, `ingestDecision(with-files) text=${JSON.stringify(falsyText)}`).toEqual({ ingest: true });
    }
    expect(h.rows).toHaveLength(0);
  });
});

describe("inbound files: the row carries our local copy, never Slack's URL", () => {
  it("preserves distinct attachment bytes for equal timestamps and filenames in different channels", async () => {
    const second = { ...F_IMG, id: "F-SECOND", url_private: "https://files.slack.com/files-pri/T1-F-SECOND/sketch.png" };
    const h = harness({ routes: { [F_IMG.url_private]: PNG_BYTES, [second.url_private]: PDF_BYTES } });
    await deliver(h, fileEvent({ channel: "C1", files: [F_IMG] }));
    await deliver(h, fileEvent({ channel: "C2", files: [second] }));
    expect(h.rows).toHaveLength(2);
    const paths = [...h.media.keys()];
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
    expect(must(h.rows[0]).body).toContain(must(paths[0]));
    expect(must(h.rows[1]).body).toContain(must(paths[1]));
    expect(sha(must(h.media.get(must(paths[0]))))).toBe(sha(PNG_BYTES));
    expect(sha(must(h.media.get(must(paths[1]))))).toBe(sha(PDF_BYTES));
    await deliver(h, fileEvent({ channel: "C1", files: [F_IMG] }));
    expect(h.rows).toHaveLength(2);
    expect(h.media.size).toBe(2);
  });

  it("a3gh I1: nodeSlackInboundFiles persists downloaded inbound attachment bytes to disk", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slack-inbound-i1-"));
    try {
      const mediaDir = path.join(tmp, "nested", "inbound");
      const { transport } = stubFetch({ [F_IMG.url_private]: PNG_BYTES });
      const filePort = makeInboundFilePort({
        token: "xox" + "b-test-token",
        mediaDir,
        transport,
        mkdirp: nodeSlackInboundFiles.mkdirp,
        writeFile: nodeSlackInboundFiles.writeFile,
        log: () => { return; },
      });
      const result = await filePort.transfer([F_IMG], "500.1", "C1");
      expect(result.failed).toEqual([]);
      expect(result.stored).toHaveLength(1);
      const localPath = must(result.stored[0]).localPath;
      expect(fs.existsSync(localPath)).toBe(true);
      expect(new Uint8Array(fs.readFileSync(localPath))).toEqual(PNG_BYTES);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("single image into a MAPPED thread: row lands with a local path whose bytes hash-match the original", async () => {
    const h = harness({
      routes: { [F_IMG.url_private]: PNG_BYTES },
      mapped: { "400.0": "dev50-driver@v-openrig-build" },
    });
    await deliver(h, fileEvent());
    expect(h.rows, "the reply row must land (RED: admission ignores file events today)").toHaveLength(1);
    const body = must(h.rows[0]).body;
    const stored = [...h.media.keys()];
    expect(stored, "exactly one media file stored").toHaveLength(1);
    expect(path.dirname(must(stored[0])), "stored INSIDE the media dir").toBe(path.normalize(MEDIA_DIR));
    expect(body, "the row references the local path").toContain(must(stored[0]));
    expect(sha(must(h.media.get(must(stored[0])))), "bytes hash-match the original").toBe(sha(PNG_BYTES));
    expect(h.seenAuth.some((a) => a === "Bearer xox" + "b-test-token"), "download authenticated with the bot token").toBe(true);
  });

  it("multiple files stay individually attributable; image+text preserves the text", async () => {
    const h = harness({
      routes: { [F_IMG.url_private]: PNG_BYTES, [F_PDF.url_private]: PDF_BYTES },
      mapped: { "400.0": "dev50-driver@v-openrig-build" },
    });
    await deliver(h, fileEvent({ text: "see attached, both of them", files: [F_IMG, F_PDF] }));
    expect(h.rows).toHaveLength(1);
    const body = must(h.rows[0]).body;
    expect(body).toContain("see attached, both of them");
    const stored = [...h.media.keys()];
    expect(stored).toHaveLength(2);
    for (const p of stored) expect(body).toContain(p);
    expect(sha(must(h.media.get(must(stored.find((p) => p.includes("notes"))))))).toBe(sha(PDF_BYTES));
  });

  it("non-image files ride the same mechanics", async () => {
    const h = harness({ routes: { [F_PDF.url_private]: PDF_BYTES }, mapped: { "400.0": "x@y" } });
    await deliver(h, fileEvent({ files: [F_PDF] }));
    expect(h.rows).toHaveLength(1);
    expect([...h.media.keys()]).toHaveLength(1);
  });

  it("ABSENCE: no produced row ever references a Slack URL in any form", async () => {
    const h = harness({
      routes: { [F_IMG.url_private]: PNG_BYTES, [F_PDF.url_private]: PDF_BYTES },
      mapped: { "400.0": "x@y" },
    });
    await deliver(h, fileEvent({ text: "one", files: [F_IMG], ts: "500.1" }));
    await deliver(h, fileEvent({ text: "two", files: [F_IMG, F_PDF], ts: "500.2" }));
    await deliver(h, fileEvent({ text: "three", files: [F_PDF], ts: "500.3" }));
    expect(h.rows.length, "the sweep is only meaningful over landed rows").toBeGreaterThanOrEqual(3);
    for (const row of h.rows) {
      const joined = `${row.summary}\n${row.body}`;
      // presence half: every file-bearing row carries at least one local copy
      expect([...h.media.keys()].some((p) => joined.includes(p)), "each row carries a local media path").toBe(true);
      expect(joined).not.toMatch(/url_private/);
      expect(joined).not.toMatch(/files\.slack\.com|slack\.com\/files|hooks\.slack\.com/);
      expect(joined, "the bot token never reaches a row").not.toContain("xox" + "b-test-token");
    }
  });
});

describe("inbound files: failure honesty (never a silent drop)", () => {
  it("an induced download failure lands the row with the text AND a named per-file failure; the healthy sibling still stores", async () => {
    const h = harness({
      routes: { [F_IMG.url_private]: { status: 403 }, [F_PDF.url_private]: PDF_BYTES },
      mapped: { "400.0": "x@y" },
    });
    await deliver(h, fileEvent({ text: "the message must survive", files: [F_IMG, F_PDF] }));
    expect(h.rows, "the message NEVER vanishes because a transfer failed").toHaveLength(1);
    const body = must(h.rows[0]).body;
    expect(body).toContain("the message must survive");
    expect(body, "the failure is NAMED, per file").toMatch(/file transfer failed/i);
    expect(body).toContain("whiteboard sketch.png");
    expect([...h.media.keys()], "the healthy file still stored (individually attributable)").toHaveLength(1);
    expect(body).toContain(must([...h.media.keys()][0]));
    expect(body).not.toMatch(/url_private|files\.slack\.com/);
  });

  it("sanitizes an untrusted filename before storing it under the media directory", async () => {
    const url = "https://files.slack.com/files-pri/T1-FX/photo.png";
    const { transport } = stubFetch({ [url]: PNG_BYTES });
    const writes: string[] = [];
    const port = makeInboundFilePort({ token: "test-token", mediaDir: MEDIA_DIR, transport, mkdirp: () => { return; }, writeFile: (p) => { writes.push(p); } });
    const result = await port.transfer([{ name: "../../bad name.png", url_private: url }], "../5?0");
    expect(result.failed).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(path.dirname(must(writes[0]))).toBe(MEDIA_DIR);
    expect(path.basename(must(writes[0]))).toMatch(/^\.\.50-.*-bad_name\.png$/);
  });

  it("refuses the write if the resolved media path escapes its directory", async () => {
    const url = "https://files.slack.com/files-pri/T1-FX/photo.png";
    const { transport } = stubFetch({ [url]: PNG_BYTES });
    const writes: string[] = [];
    const port = makeInboundFilePort({ token: "test-token", mediaDir: MEDIA_DIR, transport, mkdirp: () => { return; }, writeFile: (p) => { writes.push(p); } });
    const actualResolve = path.resolve.bind(path);
    const resolve = vi.spyOn(path, "resolve").mockImplementation((...parts) => parts[0] === MEDIA_DIR ? actualResolve(...parts) : "/outside/photo.png");
    try {
      const result = await port.transfer([{ name: "photo.png", url_private: url }], "500.1");
      expect(result.failed).toEqual([{ name: "photo.png", error: "unsafe path refused" }]);
      expect(writes).toEqual([]);
    } finally { resolve.mockRestore(); }
  });

  it("reports the local host-guard refusal before invoking the download", async () => {
    const evil = "https://evilslack.com/files-pri/T1-FX/steal.png";
    const { transport, seenAuth } = stubFetch({ [evil]: PNG_BYTES });
    const port = makeInboundFilePort({ token: "test-token", mediaDir: MEDIA_DIR, transport, mkdirp: () => { return; }, writeFile: () => { return; } });
    const result = await port.transfer([{ name: "steal.png", url_private: evil }], "500.1");
    expect(result.failed).toEqual([{ name: "steal.png", error: "missing or non-Slack url_private" }]);
    expect(seenAuth).toHaveLength(0);
  });

  it("R1 F1: a lookalike domain is REJECTED before any request — the token never travels to evilslack.com", async () => {
    const EVIL = "https://evilslack.com/files-pri/T1-FX/steal.png";
    const h = harness({ routes: { [EVIL]: PNG_BYTES }, mapped: { "400.0": "x@y" } });
    await deliver(h, fileEvent({ files: [{ id: "FX", name: "steal.png", mimetype: "image/png", url_private: EVIL }] }));
    expect(h.rows, "the message still lands").toHaveLength(1);
    expect(must(h.rows[0]).body).toMatch(/file transfer failed/i);
    expect(must(h.rows[0]).body).toContain("non-Slack");
    expect(h.seenAuth, "NO request left the boundary — the Bearer token never traveled").toHaveLength(0);
    expect([...h.media.keys()]).toHaveLength(0);
  });

  it("R1 F2: a THROWING file port never costs the ACKed message — the row lands with every file a named failure", async () => {
    const h = harness({ mapped: { "400.0": "x@y" } });
    const routerDeps = Reflect.get(h.router, "deps") as { files: { transfer: () => Promise<never> } };
    routerDeps.files = {
      transfer: () => Promise.reject(new Error("ENOSPC: no space left on device")),
    };
    await deliver(h, fileEvent({ text: "must survive a crashing port", files: [F_IMG, F_PDF] }));
    expect(h.rows, "the row lands despite the port crash").toHaveLength(1);
    const body = must(h.rows[0]).body;
    expect(body).toContain("must survive a crashing port");
    expect(body).toMatch(/file transfer crashed/i);
    expect(body).toContain("whiteboard sketch.png");
    expect(body).toContain("notes.pdf");
    expect(body).toContain("ENOSPC");
  });

  it("an auth failure disguised as HTML is detected and named, not stored as garbage", async () => {
    const h = harness({ routes: { [F_IMG.url_private]: { html: true } }, mapped: { "400.0": "x@y" } });
    await deliver(h, fileEvent());
    expect(h.rows).toHaveLength(1);
    expect(must(h.rows[0]).body).toMatch(/file transfer failed/i);
    expect([...h.media.keys()], "an HTML login page is never stored as the file").toHaveLength(0);
  });
});

describe("inbound files: unmapped threads reuse the slice-10 unrouted-signal path, file included", () => {
  it("a file event on an UNMAPPED thread routes to the unrouted destination with the unrouted-signal tag and still carries the attachment", async () => {
    const h = harness({ routes: { [F_IMG.url_private]: PNG_BYTES }, mapped: {} });
    await deliver(h, fileEvent({ thread_ts: "999.9" }));
    expect(h.rows).toHaveLength(1);
    const row = must(h.rows[0]);
    expect(row.destination).toBe("orch-lead@v-openrig-build");
    expect(row.tags ?? [], "slice 10's unrouted-signal tag, no file special-case").toContain("unrouted-signal");
    expect([...h.media.keys()]).toHaveLength(1);
    expect(row.body).toContain(must([...h.media.keys()][0]));
  });
});

describe("inbound Slack boundary coercion parity (R49 F1)", () => {
  it("InboundRouter.route preserves String(name ?? id ?? fallback) on non-string file names/ids when file port is absent or crashes", async () => {
    const fsMem = memFs();
    const rows: Landed[] = [];
    const router = new InboundRouter({
      seen: new SeenStore("/seen.json", fsMem, clockReading(() => new Date())),
      deadLetter: new DeadLetterStore("/dl.json", fsMem, clockReading(() => new Date())),
      queue: {
        createQitem: (i) => {
          rows.push({ source: i.source, destination: i.destination, tags: i.tags ?? [], summary: i.summary, body: i.body });
          return Promise.resolve(i.qitemId ?? mintQitemId("qitem-r49-1"));
        },
      },
      destination: "exec-cos@openrig",
      resolveSender: () => ({ admitted: true, source: "human:jim" }),
    });
    const r = await router.route({
      type: "message",
      subtype: "file_share",
      user: "U1",
      channel: "C1",
      ts: "1700.1",
      text: "attached",
      files: [
        { name: 123, id: "F1" },
        { name: null, id: 456 },
        { name: false, id: "F2" },
        { name: "plain.txt", id: "F3" },
      ],
    });
    expect(r.disposition).toBe("accepted");
    expect(rows).toHaveLength(1);
    const body = must(rows[0]).body;
    expect(body).toContain("FILE TRANSFER FAILED: 123 —");
    expect(body).toContain("FILE TRANSFER FAILED: 456 —");
    expect(body).toContain("FILE TRANSFER FAILED: false —");
    expect(body).toContain("FILE TRANSFER FAILED: plain.txt —");
  });

  it("InboundRouter.route preserves String(ev.text ?? '') for non-string inbound text and reply decisions", async () => {
    const fsMem = memFs();
    const rows: Landed[] = [];
    const decisions: string[] = [];
    const router = new InboundRouter({
      seen: new SeenStore("/seen.json", fsMem, clockReading(() => new Date())),
      deadLetter: new DeadLetterStore("/dl.json", fsMem, clockReading(() => new Date())),
      queue: {
        createQitem: (i) => {
          rows.push({ source: i.source, destination: i.destination, tags: i.tags ?? [], summary: i.summary, body: i.body });
          return Promise.resolve(i.qitemId ?? mintQitemId("qitem-r49-1"));
        },
      },
      destination: "exec-cos@openrig",
      resolveSender: () => ({ admitted: true, source: "human:jim" }),
      resolveRoute: () => ({ destination: "exec-cos@openrig", correlationQitemId: mintQitemId("qitem-corr-1") }),
      resolveHumanReply: (input) => {
        decisions.push(input.decision);
        return Promise.resolve("resolved");
      },
    });
    const rawEvent = JSON.parse(JSON.stringify({
      type: "message",
      user: "U1",
      channel: "C1",
      ts: "1700.2",
      text: 123,
    })) as SlackEvent;
    const r = await router.route(rawEvent);
    expect(r.disposition).toBe("accepted");
    expect(rows).toHaveLength(1);
    expect(must(rows[0]).body).toContain("123");
    expect(decisions).toEqual(["123"]);
  });

  it("makeInboundFilePort.transfer preserves String(name ?? id ?? fallback) on non-string file names/ids", async () => {
    const { transport } = stubFetch({});
    const port = makeInboundFilePort({
      token: "xox" + "b-test-token",
      mediaDir: MEDIA_DIR,
      transport,
      mkdirp: () => { return; },
      writeFile: () => { return; },
    });
    const res = await port.transfer(
      [
        { name: 123, id: "F1" },
        { name: null, id: 456 },
        { name: false, id: "F2" },
        { name: undefined, id: undefined },
        { name: "plain.txt", id: "F3" },
      ],
      "1700.3",
      "C1",
    );
    expect(res.failed.map((f) => f.name)).toEqual(["123", "456", "false", "file-4", "plain.txt"]);
  });
});
