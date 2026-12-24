// workspaces-8d24v (review-373 F1): what the seat gate says of a prompt whose conversation a restart could not find, because another process held the
// state file that names its rollout. Not seen and not lost, until the rollout is known.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexSeatGate, reconcileCodexSeatGate } from "../src/adapters/codex-seat-gate.js";
import { HookSeenStore, seatGateFolder, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import { seatMarkerKey, type SeatMarker } from "../src/adapters/seat-gate-marker.js";
import type { CodexThreadLook } from "../src/domain/context-usage-sources.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { lookUntilAnswered } from "../src/domain/seat-messaging/restart-settlement.js";
import { instantOf } from "../src/domain/time-values.js";
import { resumedThread } from "./helpers/resumed-thread.js";

const SEAT = "dev.a@rig", THREAD = "thread-1";
const RECORDED = "2031-06-01T00:00:00.000Z";
const LOST = { id: "lost", nonce: "a".repeat(32) }, LANDED = { id: "landed", nonce: "b".repeat(32) }, OTHER = { id: "other", nonce: "c".repeat(32) };
const held: CodexThreadLook = { kind: "held" };
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const line = (role: string, text: string) => JSON.stringify({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } }) + "\n";
const prompt = (marker: SeatMarker) => line("user", ["hello", "", "[openrig-msg " + seatMarkerKey(marker) + "]"].join("\n"));

describe("a Codex seat whose rollout could not be learned at its restart", () => {
  let home: string, rollout: string, elsewhere: string;
  let look: CodexThreadLook;
  let nowMs = 0;
  const clock = { now: () => instantOf(new Date(nowMs)) };
  const store = () => new HookSeenStore(seatGateRoot(home), clock);
  const seen = () => join(seatGateRoot(home), seatGateFolder(SEAT), "seen");
  const put = (marker: SeatMarker, more: Record<string, unknown> = {}) => {
    writeFileSync(join(seen(), sha(seatMarkerKey(marker))), JSON.stringify({ ...marker, recordedAt: RECORDED, via: "hook", agentPid: null, transcriptPath: null, durable: false, ...more }));
  };
  const rolloutOfThread = vi.fn<(seat: string, thread: string) => CodexThreadLook>(() => look);
  const ask = async (marker: SeatMarker) => {
    const said = await codexSeatGate({ store: store(), nonceOf: () => marker.nonce, rolloutPathOf: () => null, rolloutOfThread, clock }).lookup(SEAT, messageId(marker.id));
    return said.kind === "unavailable" ? said.cause : said.kind;
  };
  const restart = (thread: { id: string; look: CodexThreadLook } | null = { id: THREAD, look: held }) => reconcileCodexSeatGate(store(), SEAT, thread, { isMessageOpen: () => false });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "left-unsettled-"));
    rollout = join(home, "rollout.jsonl");
    elsewhere = join(home, "elsewhere.jsonl");
    mkdirSync(seen(), { recursive: true });
    writeFileSync(join(seen(), "..", "gate.json"), JSON.stringify({ version: 3 }));
    writeFileSync(rollout, prompt(LANDED));
    writeFileSync(elsewhere, prompt(OTHER));
    look = held;
    nowMs = Date.parse(RECORDED) + 1_000;
    rolloutOfThread.mockClear();
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("neither is seen while the state file is held; then the lost one is not seen, and the landed one is, for good", async () => {
    put(LOST); put(LANDED);
    expect(restart()).toMatchObject({ received: [], cleared: [], unsettled: expect.arrayContaining([LOST, LANDED]) as unknown });
    expect([await ask(LOST), await ask(LANDED)]).toEqual(["conversation_file_unknown", "conversation_file_unknown"]);
    look = { kind: "found", rolloutPath: rollout };
    expect([await ask(LOST), await ask(LANDED)]).toEqual(["not_seen", "seen"]);
    expect(store().list(SEAT)).toMatchObject([{ ...LANDED, durable: true }]);
    expect(rolloutOfThread).toHaveBeenLastCalledWith(SEAT, THREAD);
    look = held;
    expect(await ask(LANDED)).toBe("seen");
  });
  it("another conversation that another record names tells nothing of it, and that record settles by its own file", async () => {
    put(LOST); put(OTHER, { transcriptPath: elsewhere });
    expect(restart()).toMatchObject({ cleared: [], unsettled: [LOST] });
    expect([await ask(LOST), await ask(OTHER)]).toEqual(["conversation_file_unknown", "seen"]);
  });
  it("a record whose own file holds no such prompt is cleared, held or not", () => {
    put(LOST, { transcriptPath: elsewhere });
    expect(restart()).toMatchObject({ cleared: [LOST], unsettled: [] });
  });
  it("nothing is pruned while the file of the conversation is unknown", () => {
    put(OTHER, { durable: true, recordedAt: "1999-01-01T00:00:00.000Z" });
    expect(restart().pruned).toEqual([]);
    expect(restart(resumedThread(rollout, THREAD)).pruned).toEqual([OTHER]);
  });
  it("a later restart settles it by the same conversation, and by no other", async () => {
    put(LANDED);
    restart();
    writeFileSync(elsewhere, "");
    for (const other of [resumedThread(elsewhere, "thread-2"), { id: "thread-2", look: held }, null]) expect(restart(other).cleared).toEqual([]);
    expect(store().list(SEAT)).toMatchObject([{ ...LANDED, durable: false, unsettledIn: THREAD }]);
    expect(await ask(LANDED)).toBe("conversation_file_unknown");
    restart(resumedThread(rollout, THREAD));
    expect(store().list(SEAT)).toMatchObject([{ ...LANDED, durable: true }]);
    put(LOST);
    restart();
    expect(restart(resumedThread(rollout, THREAD)).cleared).toEqual([LOST]);
  });
  it("a thread that no state file names leaves the record as it was: seen", async () => {
    put(LOST);
    restart();
    look = { kind: "absent" };
    expect(await ask(LOST)).toBe("seen");
  });
  it("a rollout that cannot be read settles nothing", async () => {
    put(LOST);
    restart();
    look = { kind: "found", rolloutPath: home };
    expect(await ask(LOST)).toBe("transcript_unreadable");
    expect(store().list(SEAT)).toHaveLength(1);
  });
  it("a record or a message that changed while the rollout was read is not judged by what was read", async () => {
    put(LOST);
    restart();
    look = { kind: "found", rolloutPath: rollout };
    const replaced = ask(LOST);
    put(LOST, { recordedAt: "2031-06-01T00:00:09.000Z", unsettledIn: THREAD });
    expect(await replaced).toBe("transcript_changed");
    let nonce = LOST.nonce;
    const renamed = codexSeatGate({ store: store(), nonceOf: () => nonce, rolloutPathOf: () => null, rolloutOfThread, clock }).lookup(SEAT, messageId(LOST.id));
    nonce = OTHER.nonce;
    expect(await renamed).toEqual({ kind: "unavailable", cause: "transcript_changed" });
    expect(store().list(SEAT)).toHaveLength(1);
  });
  it("a long message is seen once the rollout holds its text, and sent again once it had time to", async () => {
    const body = "the text";
    put(LANDED, { bodySha256: sha(body) }); put(LOST, { bodySha256: sha("lost text") });
    restart();
    expect(await ask(LANDED)).toBe("conversation_file_unknown");
    writeFileSync(rollout, prompt(LANDED) + line("developer", body));
    look = { kind: "found", rolloutPath: rollout };
    expect(await ask(LANDED)).toBe("seen");
    expect(await ask(LOST)).toBe("body_unconfirmed");
    nowMs += 3_600_000;
    expect(await ask(LOST)).toBe("not_seen");
    expect(existsSync(join(seen(), sha(seatMarkerKey(LOST))))).toBe(false);
  });
  it("control: a record that no restart left unsettled is seen, and no thread is looked for", async () => {
    put(LOST);
    restart(null);
    expect(await ask(LOST)).toBe("seen");
    expect(rolloutOfThread).not.toHaveBeenCalled();
  });
});

describe("the wait of a restart for a state file that is held", () => {
  const waitFor = async (answers: (look: number, ms: number) => CodexThreadLook) => {
    let ms = 0, looks = 0;
    const told = await lookUntilAnswered(() => answers(++looks, ms), { clock: { nowMs: () => ms }, sleep: (by) => { ms += by; return Promise.resolve(); } });
    return { told, looks, ms };
  };
  const found: CodexThreadLook = { kind: "found", rolloutPath: "/rollout.jsonl" };
  it("ends with the first answer, which may be that the thread is not there", async () => {
    expect(await waitFor(() => found)).toEqual({ told: found, looks: 1, ms: 0 });
    expect(await waitFor((_look, ms) => (ms < 4_900 ? held : found))).toMatchObject({ told: found, ms: 4_900 });
    expect(await waitFor((look) => (look < 3 ? held : { kind: "absent" }))).toMatchObject({ told: { kind: "absent" }, looks: 3 });
  });
  it("ends after five seconds, still not knowing", async () => {
    expect(await waitFor(() => held)).toMatchObject({ told: held, ms: 5_000 });
  });
});
