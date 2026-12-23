// workspaces-wdrmu: a seat's held messages say why they wait where an operator looks. On stu, 2026-12-23, `rig ps` showed only "21 held, oldest Xm" for
// 160 min while the seat's Claude had not been launched by OpenRig. Both surfaces are read here from the real createDaemon composition, over HTTP.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import type { AppDeps } from "../src/server.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import type { SeatMessagingPorts } from "../src/domain/seat-messaging/pump-ports.js";
import { instantOf } from "../src/domain/time-values.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import type { RigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { objectOf, objectsOf } from "./helpers/json-values.js";
import { must } from "./helpers/must.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { stubOf } from "./helpers/tmux-stub.js";

const SEAT = "exec-cos@held-rig";
const NOT_OURS = "the seat has no working socket (socket: seat_lacks_accept_setting); its endpoint is live, but the Claude process running there was launched without "
  + "the accept setting, so the socket refuses it until OpenRig launches the seat again";
const LONG_ENDS = "It goes by socket if one comes back, else in parts pasted whole after 5 min; its lane waits behind it";

let db: Database.Database;
let app: Awaited<ReturnType<typeof createDaemon>>["app"];
let deps: AppDeps;
let rigId: RigId;

beforeAll(async () => {
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve(""), pluginReleaseClient: null });
  ({ db, deps, app } = daemon);
  const rig = deps.rigRepo.createRig("held-rig");
  rigId = rig.id;
  const node = deps.rigRepo.addNode(rig.id, logicalId("exec.cos"), { runtime: "claude-code" });
  const session = deps.sessionRegistry.registerSession(node.id, sessionName(SEAT));
  forceSessionStatus(deps.sessionRegistry, session.id, "running");
  seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: sessionName(SEAT) });
}, 60_000);

afterAll(() => {
  db.close();
  vi.unstubAllEnvs();
});

beforeEach(() => { db.prepare("DELETE FROM outbox_entries").run(); });

/** Three open messages, the first accepted 187 min ago; the head is paused as given. */
function hold(pause: string | null, refusal: string | null): void {
  const put = db.prepare("INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, delivery_state, ts_dispatched, message_state, message_pause_reason, message_last_refusal) VALUES (?, 'dev@held-rig', ?, 'x', 'pending', ?, 'accepted', ?, ?)");
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000 - 5_000).toISOString();
  put.run("m1", SEAT, at(187), pause, refusal);
  put.run("m2", SEAT, at(90), null, null);
  put.run("m3", SEAT, at(10), null, null);
}

async function heldLine(): Promise<unknown> {
  const res = await app.request(`/api/rigs/${rigId}/nodes`);
  expect(res.status).toBe(200);
  const row = must(objectsOf(await res.json(), "nodes").find((n) => n["canonicalSessionName"] === SEAT));
  return objectOf(row["heldMessages"], "heldMessages")["line"];
}

async function queued(): Promise<Record<string, unknown>> {
  const res = await app.request(`/api/seat/queued/${encodeURIComponent(SEAT)}`);
  expect(res.status).toBe(200);
  return objectOf(await res.json(), "listing");
}

describe("rig ps: the held line says in a few words why the head waits, when only someone acting ends it", () => {
  it.each([
    ["long_no_socket", "seat_lacks_accept_setting", "Claude launched without the accept setting"],
    ["long_no_socket", "claude_pid_dead", "Claude endpoint lost"],
    ["long_no_socket", "no_endpoint", "long message, no working socket"],
    ["long_no_socket", null, "long message, no working socket"],
    ["agent_absent", null, "agent not running"],
    ["seat_stopped", null, "terminal not running"],
    ["screen_unreadable", null, "no input line on screen"],
    ["far_not_gated", null, "no gate on its host"],
  ])("%s (socket: %s): %s, and where to read the rest", async (pause, refusal, short) => {
    hold(pause, refusal);
    expect(await heldLine()).toBe(`3 held, oldest 3h07m: ${short}, see rig seat queued ${SEAT}`);
  });

  it.each([["busy"], ["draft"], ["blocked"], ["runner_held"], [null]])("a head paused as %s adds nothing: it ends by itself or is already said elsewhere", async (pause) => {
    hold(pause, "seat_lacks_accept_setting");
    expect(await heldLine()).toBe("3 held, oldest 3h07m");
  });
});

describe("rig seat queued: the full sentence once, and the command when only a relaunch helps", () => {
  it("gives the cause and what ends it whole", async () => {
    hold("long_no_socket", "seat_lacks_accept_setting");
    expect((await queued())["blocked"]).toBe(`the head is too long to paste and ${NOT_OURS}. ${LONG_ENDS}`);
  });

  it.each(["seat_lacks_accept_setting", "socket_missing", "claude_pid_dead", "claude_not_in_seat_pane"])("a socket refused as %s comes with the relaunch command", async (refusal) => {
    hold("long_no_socket", refusal);
    const listing = await queued();
    expect(listing["blocked"]).toContain("(socket: " + refusal + ")");
    expect(listing["blocked"]).toContain("OpenRig launches the seat again");
    expect(listing["relaunchCommand"]).toBe(`rig seat launch ${SEAT} --fresh --stop --reason "<why>"`);
  });

  it.each([["long_no_socket", "no_endpoint"], ["screen_unreadable", "seat_lacks_accept_setting"]])("%s with %s is explained without a relaunch command", async (pause, refusal) => {
    hold(pause, refusal);
    const listing = await queued();
    expect(listing["blocked"]).toEqual(expect.any(String));
    expect(listing).not.toHaveProperty("relaunchCommand");
  });

  it("a head that is only busy adds neither", async () => {
    hold("busy", "seat_lacks_accept_setting");
    const listing = await queued();
    expect(listing["total"]).toBe(3); // control: the rows are there
    expect(listing).not.toHaveProperty("blocked");
    expect(listing).not.toHaveProperty("relaunchCommand");
  });
});

// Written against the texts before they moved to the shared rule: green at the base too.
describe("rig health keeps its words, the head's id included", () => {
  it.each([
    ["long_no_socket", `the head (m1) is too long to paste and ${NOT_OURS}. ${LONG_ENDS}.`],
    ["agent_absent", "its agent is not running in its terminal (head m1). Nothing is typed there; they go when the agent is back, or return to their senders if the seat is archived."],
    ["seat_stopped", "its terminal is not running (head m1). They go when the seat is back, or return to their senders if it is archived."],
    ["screen_unreadable", "its screen shows no composer, such as a picker (head m1). Nothing is typed there; they go when it is closed."],
    ["far_not_gated", "that seat has no gate on its host now (head m1). They are tried again every so often, and can be cancelled by id."],
  ])("%s", (pause, text) => {
    hold(pause, "seat_lacks_accept_setting");
    const source = new SeatMessagingHealthSource(new MessageStore(db), stubOf<SeatMessagingPorts>({}), { now: () => instantOf(new Date()) });
    expect(source.coverage().map((row) => ("reason" in row ? row.reason : ""))).toEqual([`3 message(s) to ${SEAT} wait: ${text}`]);
  });
});
