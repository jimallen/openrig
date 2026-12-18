// @gate-subprocess-targets: packages/daemon/test/helpers/stub-claude-composer.mjs
// workspaces-6lw1 T3: the Claude last hop on a private hc core, with stub Claude seats (no Claude here; evidence/6lw1 holds the live
// paint). A composer that holds only Claude's faint suggestion takes the paste; the same text shown plain is a person's draft and is held.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { ClaudeSeatHop, hcHopInput, type HopGuard } from "../src/adapters/seat-hops.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { HcClaudeComposerStyle } from "../src/adapters/hc-claude-composer-style.js";
import { HcAttach } from "../src/adapters/hc-attach.js";
import { HcInput } from "../src/adapters/hc-input.js";
import { HcViewer } from "../src/adapters/hc-viewer.js";
import { resolveHcSocket, type HcTerminal } from "../src/adapters/hc-client.js";
import { hcTerminalName, SEAT_LABEL } from "../src/adapters/hc-host.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { HC, PrivateCore, waitUntil } from "./helpers/hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

const STUB = fileURLToPath(new URL("./helpers/stub-claude-composer.mjs", import.meta.url));
const SUGGESTION = 'Try "fix lint errors"';

describe.skipIf(!HC)("Claude's faint suggestion on a real core (workspaces-6lw1)", () => {
  const core = new PrivateCore();
  let home: string;
  let hop: ClaudeSeatHop;
  let store: MessageStore;
  let serial = 0;
  let claudeBin: string;
  const guard: HopGuard = {
    target: (name: string) => ({ nodeId: mintNodeId("n"), session: name, occupant: null, pane: null }),
    operation: (_n, fn) => fn(),
    outsideLifecycle: (_name, fn) => fn(() => true),
  };

  beforeAll(() => {
    core.start();
    home = mkdtempSync(join(tmpdir(), "claude-suggest-"));
    // The hop delivers only to a seat whose foreground is Claude, by its program name: node, under the name `claude`.
    mkdirSync(join(home, "bin"));
    claudeBin = join(home, "bin", "claude");
    symlinkSync(process.execPath, claudeBin);
    const socket = resolveHcSocket(core.env, core.env["HOME"]);
    const db = createDb(); migrate(db, ALL_MIGRATIONS); store = new MessageStore(db);
    hop = new ClaudeSeatHop({
      rows: store, guard, client: core.client, input: hcHopInput(new HcInput(core.client, new HcAttach(socket))),
      clock: systemClock,
      eligibility: () => Promise.resolve({ ok: false as const, reason: "no socket" }),
      writeToSeat: () => Promise.resolve("none" as const),
      composerStyle: new HcClaudeComposerStyle(new HcViewer({ client: core.client, opener: new HcAttach(socket) })),
    });
  });
  afterAll(() => {
    core.stop();
    rmSync(home, { recursive: true, force: true });
  });

  async function seat(mode: "faint" | "plain"): Promise<{ name: string; received: () => string; screen: () => Promise<string> }> {
    serial += 1;
    const name = `claude${String(serial)}@rig`;
    const record = join(home, `received-${String(serial)}`);
    await core.client.call("terminal.run", {
      argv: [claudeBin, STUB, mode, SUGGESTION, record],
      name: hcTerminalName(name), labels: { [SEAT_LABEL]: name }, cwd: home, no_parent: true, no_notify: true, outlive_parent: true,
    });
    const screen = async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: hcTerminalName(name), lines: 200 })).text;
    await waitUntil(() => core.client.call<HcTerminal>("terminal.get", { terminal: hcTerminalName(name) }), (t) => t.status?.state === "idle" && t.foreground !== undefined && t.foreground !== null, "stub at rest, its foreground reported");
    await waitUntil(screen, (s) => s.includes("fix lint errors"), "stub painted");
    return { name, received: () => readFileSync(record, "utf8"), screen };
  }
  function message(name: string, id: string): SeatMessage {
    store.accept({ id: messageId(id), seat: name, sender: "lead@rig", body: "Do the thing", messageClass: "content" }, targetNode.noLocalNode());
    store.claimAttempts([must(store.headOf(name))], 0);
    return { ids: [messageId(id)], seat: name, body: "Do the thing", messageClass: "content", lane: 2 };
  }

  it("the paste goes onto a composer that holds only Claude's faint suggestion", async () => {
    const s = await seat("faint");
    await expect(hop.attempt(message(s.name, "f1"))).resolves.toEqual({ kind: "sent" });
    await waitUntil(() => Promise.resolve(s.received()), (r) => r.includes(`[openrig-msg f1:${String(store.nonceOf(messageId("f1")))}]`), "the message reached the seat");
  }, 40_000 * MAX_LOAD_SCALE);

  it("the same text shown plain is a person's draft: nothing is typed", async () => {
    const s = await seat("plain");
    const before = await s.screen();
    await expect(hop.attempt(message(s.name, "p1"))).resolves.toEqual({ kind: "paused", reason: "draft" });
    await new Promise((r) => setTimeout(r, 300));
    expect(s.received()).toBe("");
    expect(await s.screen()).toBe(before);
  }, 40_000 * MAX_LOAD_SCALE);
});
