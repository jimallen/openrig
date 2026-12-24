// workspaces-8d24v: what a look at the live seats costs. On stu, 2026-12-24, the accept-setting watch and the model-error-loop notice were named in blocks of
// the main thread of a second and more. Each asked for every seat ever made, with the size of its conversation, and read neither.
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodeContextUsageSources } from "../src/adapters/node-context-usage-sources.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import { SqliteLaunchedPersona } from "../src/adapters/sqlite-launched-persona.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { logicalId } from "../src/domain/logical-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import { inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { sessionName } from "../src/domain/session-name.js";
import type { AppDeps } from "../src/server.js";
import { createDaemon } from "../src/startup.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { must } from "./helpers/must.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

const ROLLOUT = "a rollout of 29 characters..\n";
let db: Database.Database;
let deps: AppDeps;
let live: RigId;

/** A running Codex seat with a conversation recorded in its own home, as a launch leaves it. */
function codexSeat(owner: RigId, seat: string, session: string): void {
  const node = deps.rigRepo.addNode(owner, logicalId(seat), { runtime: "codex" });
  const row = deps.sessionRegistry.registerSession(node.id, sessionName(session));
  updateResumeToken(deps.sessionRegistry, row.id, "codex_id", `thread-of-${seat}`, "hook");
  forceSessionStatus(deps.sessionRegistry, row.id, "running");
  const home = codexSeatHomePath(must(process.env["OPENRIG_HOME"]), session);
  mkdirSync(home, { recursive: true });
  const rollout = join(home, "rollout.jsonl");
  writeFileSync(rollout, ROLLOUT);
  const state = new Database(join(home, "state_5.sqlite"));
  try {
    state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
    state.prepare("INSERT INTO threads VALUES (?, ?)").run(`thread-of-${seat}`, rollout);
  } finally { state.close(); }
}

beforeAll(async () => {
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  vi.stubEnv("OPENRIG_TRANSPORT_NATIVE_CLAUDE", "true");
  ({ db, deps } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve(""), pluginReleaseClient: null }));
  live = deps.rigRepo.createRig("live-rig").id;
  const old = deps.rigRepo.createRig("old-rig").id;
  codexSeat(live, "dev.one", "dev-one@live-rig");
  codexSeat(old, "dev.old", "dev-old@old-rig");
  deps.rigRepo.archiveRig(old);
}, 60_000);
afterAll(() => { db.close(); vi.unstubAllEnvs(); });
afterEach(() => { vi.restoreAllMocks(); });

/** What the daemon did while `act` ran: the seats it built, the conversations it looked up, the launch records it read. */
async function costOf(act: () => unknown): Promise<{ built: string[]; lookups: number; personas: number }> {
  const seatRows = vi.spyOn(SqliteSeatInventoryFacts.prototype, "seatRows");
  const lookups = vi.spyOn(NodeContextUsageSources.prototype, "readCodexThread");
  const personas = vi.spyOn(SqliteLaunchedPersona.prototype, "launchedPersonaOf");
  await act();
  const built = seatRows.mock.results.flatMap((result) => (result.type === "return" ? result.value.map((row) => String(row.logicalId)) : []));
  return { built, lookups: lookups.mock.calls.length, personas: personas.mock.calls.length };
}

describe("the watchers of live seats", () => {
  it.each([
    ["the accept-setting watch", () => must(deps.acceptSettingWatch).pass()],
    ["the model-error-loop notice", () => must(deps.seatModelErrorLoopNotifier).tick()],
  ])("%s builds no archived seat and looks up no conversation and no persona", async (_name, look) => {
    expect(await costOf(look)).toEqual({ built: ["dev.one"], lookups: 0, personas: 0 });
  });

  it("the inventory of one team still has the size and the persona of each seat (the control of the case above)", async () => {
    let size: unknown;
    const cost = await costOf(() => { size = deps.seatInventory.ofRig(live)[0]?.conversationSize; });
    expect(size).toEqual({ state: "known", bytes: ROLLOUT.length });
    expect(cost.lookups).toBeGreaterThan(0);
    expect(cost.personas).toBeGreaterThan(0);
  });
});

describe("the readers that need a look keep it", () => {
  it("health still tells the size of each live conversation, and the persona of each live seat", () => {
    const projection = must(deps.healthProjection);
    projection.records();
    const reasons = projection.coverage().map((row) => ("reason" in row ? `${row.source}: ${row.reason}` : row.source)).join("\n");
    expect(reasons).toContain(`seat-conversation-size: Conversation size: dev.one@live-rig: ${String(ROLLOUT.length)} bytes`);
    expect(reasons).toContain("seat-persona-release: Persona release is unknown for dev.one@live-rig (");
    expect(reasons).not.toContain("dev.old");
  });

  it("the listing of all teams counts archived ones as before, and looks at no conversation and no persona", async () => {
    let entries: { name: string; nodeCount: number; runningCount: number; isArchived: boolean }[] = [];
    const cost = await costOf(() => { entries = must(deps.psProjectionService).getEntries({ includeArchived: true }); });
    expect(entries.map((e) => [e.name, e.nodeCount, e.runningCount, e.isArchived]).sort()).toEqual([["live-rig", 1, 1, false], ["old-rig", 1, 1, true]]);
    expect(cost).toMatchObject({ lookups: 0, personas: 0 });
  });
});

it("a live-seat entry leaves out what was not looked at, and is otherwise the entry of its seat", () => {
  const entry = must(inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), deps.seatInventory)[0]);
  const whole = must(deps.seatInventory.ofRig(live)[0]);
  expect(Object.keys(whole).filter((key) => !(key in entry))).toEqual(["conversationSize", "personaRelease"]);
  expect(whole).toMatchObject(entry);
});
