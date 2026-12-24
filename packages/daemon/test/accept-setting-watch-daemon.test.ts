// workspaces-9oyay: the accept-setting watch in the real createDaemon composition, with no message waiting. On stu, 2026-12-23, a seat sat unreported for
// three hours because only an attempted message found it. The two process reads are the only fakes; the process adapter has its own cases below.
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import type { AppDeps } from "../src/server.js";
import { SeatClaudeProcesses } from "../src/adapters/seat-claude-processes.js";
import { QueueBlockedSeatTeller } from "../src/domain/seat-messaging/seat-directory.js";
import { ACCEPT_SETTING_ARGV_FRAGMENT } from "../src/domain/claude-native-inbox.js";
import { logicalId } from "../src/domain/logical-id.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import { processStartStampOrNull } from "../src/domain/process-start-stamp.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { objectOf, objectsOf } from "./helpers/json-values.js";
import { must } from "./helpers/must.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { stubOf } from "./helpers/tmux-stub.js";

const SEAT = "dev-impl@watched-rig";
const LINE = `Claude launched without the accept setting, see rig seat queued ${SEAT}`;
const WHOLE = "the Claude process running there was launched without the accept setting, so OpenRig cannot use its socket until OpenRig launches the seat again. "
  + "Until then a short message is pasted, and a long one waits 5 min and goes in parts";
const RELAUNCH = `rig seat launch ${SEAT} --fresh --stop --reason "<why>"`;

const STARTED = must(processStartStampOrNull("Tue Mar  4 09:00:00 2031"));
let db: Database.Database;
let app: Awaited<ReturnType<typeof createDaemon>>["app"];
let deps: AppDeps;
let rigId: RigId;
let launch: string;
/** A new process for every case: the watch rightly remembers whom it told about which process. */
let pid = 4000;

beforeAll(async () => {
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve(""), pluginReleaseClient: null });
  ({ db, deps, app } = daemon);
  const rig = deps.rigRepo.createRig("watched-rig");
  rigId = rig.id;
  const node = deps.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "claude-code" });
  forceSessionStatus(deps.sessionRegistry, deps.sessionRegistry.registerSession(node.id, sessionName(SEAT)).id, "running");
  seedSeatBinding(deps.sessionRegistry, node.id, { tmuxSession: sessionName(SEAT) });
}, 60_000);
afterAll(() => { db.close(); vi.unstubAllEnvs(); });

beforeEach(() => {
  vi.stubEnv("OPENRIG_TRANSPORT_NATIVE_CLAUDE", "true");
  launch = "claude --settings {}";
  pid += 1;
  const now = pid;
  vi.spyOn(SeatClaudeProcesses.prototype, "inPanes").mockImplementation(() => Promise.resolve([{ seat: SEAT, rigId, process: { pid: now, startedAt: STARTED, startIsPsFallback: false } }]));
  vi.spyOn(SeatClaudeProcesses.prototype, "argumentsOf").mockImplementation(() => Promise.resolve(new Map([[now, launch]])));
  db.prepare("DELETE FROM outbox_entries").run();
  db.prepare("DELETE FROM queue_items WHERE body LIKE '%accept setting%'").run();
});
afterEach(async () => {
  // Off for one pass: the watch forgets what it knew, so each case starts clean.
  vi.stubEnv("OPENRIG_TRANSPORT_NATIVE_CLAUDE", "false");
  await deps.acceptSettingWatch?.pass();
  vi.restoreAllMocks();
});

const twoPasses = async () => { await deps.acceptSettingWatch?.pass(); await deps.acceptSettingWatch?.pass(); };
async function rosterRow(): Promise<Record<string, unknown>> {
  const res = await app.request(`/api/rigs/${rigId}/nodes`);
  return must(objectsOf(await res.json(), "nodes").find((n) => n["canonicalSessionName"] === SEAT));
}
const listing = async () => objectOf(await (await app.request(`/api/seat/queued/${encodeURIComponent(SEAT)}`)).json(), "listing");
const notices = () => objectsOf(db.prepare("SELECT destination_session, source_session, body, summary FROM queue_items WHERE source_session = 'daemon@kernel' AND body LIKE '%accept setting%'").all());
const hold = (pause: string, refusal: string | null) => db.prepare("INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, delivery_state, ts_dispatched, message_state, message_pause_reason, message_last_refusal) VALUES ('m1', 'lead@watched-rig', ?, 'x', 'pending', ?, 'accepted', ?, ?)")
  .run(SEAT, new Date(Date.now() - 600_000).toISOString(), pause, refusal);

describe("a running Claude seat without the accept setting, and no message waiting", () => {
  it("is on its rig ps row and in rig seat queued with the relaunch command", async () => {
    await twoPasses();
    const row = await rosterRow();
    expect(row["lacksSetting"]).toEqual({ line: LINE });
    expect(row).not.toHaveProperty("heldMessages");
    expect(await listing()).toMatchObject({ total: 0, blocked: WHOLE, relaunchCommand: RELAUNCH });
  });

  it("is told to the human inbox once, however often the watch looks, is turned off and on, or starts anew after a restart", async () => {
    await twoPasses();
    vi.stubEnv("OPENRIG_TRANSPORT_NATIVE_CLAUDE", "false");
    await deps.acceptSettingWatch?.pass();
    vi.stubEnv("OPENRIG_TRANSPORT_NATIVE_CLAUDE", "true");
    await twoPasses();
    // A daemon that starts again remembers nothing: the item's id is what keeps it one.
    await new QueueBlockedSeatTeller(must(deps.queueRepo)).tellLacksSetting({ seat: SEAT, process: { pid, startedAt: STARTED, startIsPsFallback: false }, destination: "human@kernel", toHuman: true });
    expect(notices()).toEqual([{
      destination_session: "human@kernel", source_session: "daemon@kernel", summary: `${SEAT}: Claude launched without the accept setting`,
      body: `${SEAT} (Claude process ${String(pid)}, started ${STARTED}): ${WHOLE}.\nRelaunch it: ${RELAUNCH}\nThat stops the conversation there and starts a blank one. See what it would do first: add --plan. What waits for it now: rig seat queued ${SEAT}`,
    }]);
  });

  it("a later process without the setting gets a notice of its own", async () => {
    await twoPasses();
    vi.spyOn(SeatClaudeProcesses.prototype, "inPanes").mockImplementation(() => Promise.resolve([{ seat: SEAT, rigId, process: { pid: 5151, startedAt: STARTED, startIsPsFallback: false } }]));
    vi.spyOn(SeatClaudeProcesses.prototype, "argumentsOf").mockImplementation(() => Promise.resolve(new Map([[5151, launch]])));
    await twoPasses();
    expect(notices().map((row) => String(row["body"]).slice(0, 60))).toEqual([expect.stringContaining(`Claude process ${String(pid)},`), expect.stringContaining("Claude process 5151,")]);
  });

  it("says nothing of a seat that carries the setting the daemon launches with", async () => {
    launch = `claude --settings {${ACCEPT_SETTING_ARGV_FRAGMENT}}`;
    await twoPasses();
    expect(await rosterRow()).not.toHaveProperty("lacksSetting");
    expect(await listing()).not.toHaveProperty("blocked");
  });

  it("says nothing while native delivery is off", async () => {
    vi.stubEnv("OPENRIG_TRANSPORT_NATIVE_CLAUDE", "false");
    await twoPasses();
    expect(await rosterRow()).not.toHaveProperty("lacksSetting");
    expect(await listing()).not.toHaveProperty("relaunchCommand");
  });
});

describe("beside messages that wait", () => {
  it("the held line that already names the setting is not said twice, and the head's own text stays in the listing", async () => {
    await twoPasses();
    hold("long_no_socket", "seat_lacks_accept_setting");
    const row = await rosterRow();
    expect(objectOf(row["heldMessages"])["line"]).toBe(`1 held, oldest 10m: ${LINE}`);
    expect(row).not.toHaveProperty("lacksSetting");
    expect((await listing())["blocked"]).toContain("the head is too long to paste");
  });

  it("a held line with another cause, or none, does not hide it", async () => {
    await twoPasses();
    hold("busy", null);
    expect(await rosterRow()).toMatchObject({ heldMessages: { line: "1 held, oldest 10m" }, lacksSetting: { line: LINE } });
    expect(await listing()).toMatchObject({ total: 1, blocked: WHOLE, relaunchCommand: RELAUNCH });
  });
});

describe("the Claude in a seat's own pane", () => {
  const proc = (pid: number, ppid: number, group: number, command: string, executableName: string): NativeProcessRow => ({ pid, ppid, pgid: group, tpgid: 200, command, executableName, startedAt: STARTED });
  const SHELL = proc(100, 1, 100, "-zsh", "zsh");
  const entry = (over: Partial<NodeInventoryEntry> = {}) => stubOf<NodeInventoryEntry>({ canonicalSessionName: sessionName("dev@r"), rigId: mintRigId("r"), runtime: "claude-code", sessionStatus: "running", ...over });
  function processes(rows: NativeProcessRow[], inventory = [entry()]) {
    const listProcesses = vi.fn(() => Promise.resolve(rows));
    const listArguments = () => Promise.resolve([{ pid: 200, ppid: 100, args: "claude --a" }, { pid: 300, ppid: 1, args: "claude --b" }]);
    return { listProcesses, claudes: new SeatClaudeProcesses({ inventory: () => inventory, tmux: { getPanePid: () => Promise.resolve(100) }, listProcesses, listArguments }) };
  }
  beforeEach(() => { vi.restoreAllMocks(); });

  it("is the one in the foreground there; a claude elsewhere on the host or in the background is not", async () => {
    const { claudes } = processes([SHELL, proc(200, 100, 200, "claude --a", "claude"), proc(300, 1, 300, "claude --b", "claude"), proc(400, 100, 400, "claude --c", "claude")]);
    expect(await claudes.inPanes()).toEqual([{ seat: "dev@r", rigId: "r", process: { pid: 200, startedAt: STARTED, startIsPsFallback: false } }]);
  });

  it("says when its start is only the second ps named", async () => {
    const { claudes } = processes([SHELL, { ...proc(200, 100, 200, "claude --a", "claude"), startIsPsFallback: true }]);
    expect((await claudes.inPanes())[0]?.process).toEqual({ pid: 200, startedAt: STARTED, startIsPsFallback: true });
  });

  it("is not told when the pane has none, or two", async () => {
    expect((await processes([SHELL]).claudes.inPanes())[0]?.process).toBeNull();
    expect((await processes([SHELL, proc(200, 100, 200, "claude --a", "claude"), proc(201, 200, 200, "claude --b", "claude")]).claudes.inPanes())[0]?.process).toBeNull();
  });

  it("only running Claude seats are looked at, all with one read of the process table", async () => {
    const other = sessionName("other@r");
    const { claudes, listProcesses } = processes([SHELL, proc(200, 100, 200, "claude --a", "claude")],
      [entry(), entry({ canonicalSessionName: other }), entry({ runtime: "codex" }), entry({ sessionStatus: "exited" }), entry({ canonicalSessionName: null })]);
    expect((await claudes.inPanes()).map((claude) => claude.seat)).toEqual(["dev@r", "other@r"]);
    expect(listProcesses).toHaveBeenCalledTimes(1);
  });

  it("the arguments are those of the processes asked for", async () => {
    expect(await processes([]).claudes.argumentsOf([200, 999])).toEqual(new Map([[200, "claude --a"]]));
  });
});

it("index starts the watch after bind and stops it on shutdown", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  expect(index).toContain("deps.acceptSettingWatch?.start();");
  expect(index).toContain('["accept-setting-watch", () => deps.acceptSettingWatch?.stop()],');
});

// workspaces-bh7w0: the recorder of what blocks the daemon lives on the tick of the monitor, so it is stopped before it.
it("index stops the recorder of blocks on shutdown, before the monitor", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const recorder = index.indexOf('["event-loop-block-recorder", () => deps.eventLoopBlockRecorder?.stop()],');
  expect(recorder).toBeGreaterThan(0);
  expect(index.indexOf('["event-loop-monitor", () => { eventLoopMonitor.stop(); }],')).toBeGreaterThan(recorder);
});
