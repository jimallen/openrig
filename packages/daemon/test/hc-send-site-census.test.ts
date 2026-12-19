// Seat Messaging S1: every place the daemon sends text to a seat, how its row commits before the write (invariant 1) and what id each
// attempt carries (invariant 2). An unconfirmed send on an hc seat settles its row `indeterminate`, which the sweep settles and `rig
// health` lists. A site not in these tables fails the test until it is classified: a new sender must say how it meets the rules.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = new URL("../src/", import.meta.url).pathname;

/** A call into the transport's `send` or `broadcast`: `sessionTransport.send(`, `transport.send(`, `this.sessionTransport.send(`, ... */
const SEND_CALL = /\b(?:session)?[tT]ransport!?\.(?:send|broadcast)\(|this\.deps\.send\(session\.name|this\.send\(session\.sessionName/g;

type Class =
  | "transport-commits-row"   // SessionTransport.send commits the row before the attempt and settles it after
  | "row-exists-first"        // a row exists before the send (queue wake, the native fallback's failed-over rows)
  | "typed-nothing"           // no text is typed (an Enter-only retry), so there is no message
  | "pump-owns-row";          // S4: on a gated seat the consumer commits the row and the pump carries it; the call counted here is the ungated path, until S5

const SITES: { file: string; calls: number; class: Class; id: string; note: string }[] = [
  { file: "routes/transport.ts", calls: 2, class: "transport-commits-row", id: "caller's (`rig send --id`), else minted once per request; a fan-out's is `<id>:<seat>`, the seat put into the marker alphabet (`markableIdPart`)", note: "/send and /broadcast" },
  { file: "startup.ts", calls: 6, class: "transport-commits-row", id: "sendVerify probe, native notice: minted, one attempt. post-restart: post-restart-<seq>-<node>. watchdog: guard-watchdog-<occurrence>, handed to the pump on a gated seat, which is `ok` at commit. model monitor: guard-model-<occurrence>-<target>, the target put into the marker alphabet (`markableIdPart`). native fallback: row-exists-first, its rows' ids", note: "sendVerify probe, post-restart wiring, native fallback (ownsOutboxRow), native notice, watchdog, model monitor" },
  { file: "domain/startup-orchestrator.ts", calls: 1, class: "typed-nothing", id: "none: submit-only, the text's row is the carried one", note: "submit-only Enter, empty text" },
  { file: "domain/claude-compaction-enforcer.ts", calls: 5, class: "transport-commits-row", id: "seat-msg-compaction-<attempt>-<prep|compact|turn_boundary|restore_prompt|compliance_prompt>", note: "the three post-compact stages and prep (on a gated seat, handed to the pump, and the next stage follows the gate record: S4e), /compact (a Command: no message state, the enforcer keeps it)" },
  { file: "domain/session-transport.ts", calls: 1, class: "transport-commits-row", id: "<id>:<seat>, or minted per recipient", note: "broadcast's per-recipient send" },
  { file: "domain/post-restart-notifier.ts", calls: 1, class: "pump-owns-row", id: "post-restart-<seq>-<node>; gated: accepted at the restore. ungated: the row stays open between its own retries", note: "the wiring in startup.ts" },
  { file: "routes/messages.ts", calls: 1, class: "transport-commits-row", id: "seat-msg-xh-<hash of origin host and sender's id>; only for a seat the pump takes, so it hands off and writes nothing", note: "the far daemon's cross-host accept" },
  { file: "domain/queue-repository.ts", calls: 1, class: "row-exists-first", id: "wake-intent-*, or guard-nudge-<qitem>-<hash>, the qitem id put into the marker alphabet (`markableIdPart`)", note: "wake intents: committed ids; a plain nudge goes through the transport's row under its fixed id. On a seat the pump serves both go to the pump, which owns their retries; the ladder reads the row and sends nothing (S4d)" },
  { file: "adapters/sqlite-edg-continuation-composition.ts", calls: 1, class: "transport-commits-row", id: "edg-cont-<markableIdPart(graphId)>-<markableIdPart(stepId)>", note: "workspaces-q0ygw.3.3 (EDG P3d): continuation rig_action seat.send, deterministic id per graph step" },
];

/** Text written past SessionTransport. Not S1's (Jim, via the lead, 2026-11-01): these 3 paths are what S4 leaves (workspaces-nh8w removed the 4th, resume-probe), and keep their own loops until
 *  then, with no row and no stable id. Census counts `.sendText(` in the file. */
const DIRECT_TEXT: { file: string; kinds: string[]; sendText: number; stage: "S4" }[] = [
  // S4f: one shared paste, so one call. A seat the pump serves takes its packet through the pump; this is the ungated seat's path until S5.
  { file: "domain/seat-handover-service.ts", kinds: ["handover-rebuild", "handover-restore"], sendText: 1, stage: "S4" },
  // S4g: the four adapters' direct legs are gone, so this is the one startup paste, and it is the ungated seat's path until S5.
  { file: "domain/startup-orchestrator.ts", kinds: ["startup"], sendText: 1, stage: "S4" },
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** Security F5: a writer that calls `submitText` or the core's `terminal.send` directly has no `.sendText(` for the tables above to count. Each is an
 *  implementation or the pump's input port; a new one fails here until it says how it meets the rules. */
const DIRECT_WRITE = /\.submitText\(|"terminal\.send"/g;
const DIRECT_WRITERS: { file: string; calls: number; note: string }[] = [
  { file: "adapters/hc-input.ts", calls: 2, note: "the implementation: terminal.send itself" },
  { file: "adapters/hc-adapter.ts", calls: 1, note: "delegates to hc-input" },
  { file: "adapters/hc-delivery.ts", calls: 1, note: "the transport's hc send, under its committed row" },
  { file: "adapters/seat-hops.ts", calls: 3, note: "the pump's Claude and Pi hops, under the delivery guard; and hcHopInput, the pump's input port the hops type through, which startup.ts wires (workspaces-mn5k moved it here from startup.ts)" },
  { file: "adapters/codex-paste-hop.ts", calls: 1, note: "the pump's Codex hop, under the delivery guard" },
];

describe("every direct writer to a terminal is classified", () => {
  it("the census finds exactly these, file by file, and the population is not empty", () => {
    const found: Map<string, number> = new Map();
    for (const file of sourceFiles(SRC)) {
      const n = (readFileSync(file, "utf8").match(DIRECT_WRITE) ?? []).length;
      if (n > 0) found.set(relative(SRC, file), n);
    }
    expect([...found.entries()].sort()).toEqual(DIRECT_WRITERS.map((w) => [w.file, w.calls] as [string, number]).sort());
    expect([...found.values()].reduce((a, b) => a + b, 0)).toBe(8);
  });
});

describe("every daemon send into SessionTransport is classified", () => {
  const found: Map<string, number> = new Map();
  for (const file of sourceFiles(SRC)) {
    const n = (readFileSync(file, "utf8").match(SEND_CALL) ?? []).length;
    if (n > 0) found.set(relative(SRC, file), n);
  }
  const known = new Map(SITES.map((s) => [s.file, s.calls]));

  it("the census finds exactly the classified sites, file by file (a new or removed call fails here)", () => {
    expect([...found.entries()].sort()).toEqual([...known.entries()].sort());
  });

  it("has a positive control: the population is not empty and sums to the classified total (19)", () => {
    expect([...found.values()].reduce((a, b) => a + b, 0)).toBe(19);
    expect(SITES.reduce((a, s) => a + s.calls, 0)).toBe(19);
  });

  it("every class is one the rule names", () => {
    const classes = new Set(SITES.map((s) => s.class));
    expect([...classes].sort()).toEqual(["pump-owns-row", "row-exists-first", "transport-commits-row", "typed-nothing"]);
  });

  it("only the native fallback says ownsOutboxRow: its rows exist, and the sweeper settles them", () => {
    const owns: Map<string, number> = new Map();
    for (const file of sourceFiles(SRC)) {
      const n = (readFileSync(file, "utf8").match(/ownsOutboxRow: true/g) ?? []).length;
      if (n > 0) owns.set(relative(SRC, file), n);
    }
    expect([...owns.entries()].sort()).toEqual([["startup.ts", 1]]);
    const startup = readFileSync(join(SRC, "startup.ts"), "utf8");
    expect(startup).toMatch(/send: \(f\) => sessionTransport\.send\(f\.sessionName, f\.body, \{ forceTmux: true, ownsOutboxRow: true/);
  });

  it("the 3 remaining direct text paths are the classified ones, each stays S4's, and none has taken a row yet", () => {
    expect(DIRECT_TEXT.reduce((a, d) => a + d.kinds.length, 0)).toBe(3); // handover 2, orchestrator 1 (workspaces-nh8w removed resume-probe)
    for (const site of DIRECT_TEXT) {
      const source = readFileSync(join(SRC, site.file), "utf8");
      expect((source.match(/\.(?:sendText|sendMessage)\(/g) ?? []).length, site.file).toBe(site.sendText); // sendMessage: SeatDelivery's domain verb for the same send
      expect(site.stage).toBe("S4");
      expect(source, site.file).not.toContain("seat-messaging/message-ledger");
    }
  });

  it("S4f: a gated seat's handover packet is the pump's: the paste is reached only when the pump does not take the seat", () => {
    const source = readFileSync(join(SRC, "domain/seat-handover-service.ts"), "utf8");
    expect(source).toMatch(/messageHandOff\?\.takes\(seat\) && occupants\.successor !== null\s*\? this\.deliverThroughPump\(/);
    expect(source.match(/this\.pasteAndSubmit\(/g)).toHaveLength(1);
  });

  it("S4g: a gated seat's startup text is the pump's, bound to its occupant, and no adapter types it", () => {
    const source = readFileSync(join(SRC, "domain/startup-orchestrator.ts"), "utf8");
    expect(source).toMatch(/if \(input\.occupantGeneration && this\.tmuxAdapter\.messageHandOff\?\.takes\(tmuxSession\)\) return this\.sendThroughPump\(/);
    for (const file of ["claude-code-adapter", "codex-runtime-adapter", "pi-runtime-adapter", "stub-runtime-adapter"]) {
      const adapter = readFileSync(join(SRC, `adapters/${file}.ts`), "utf8");
      expect(adapter, file).toContain("await sendInteractiveText(content, file);");
      expect(adapter, file).not.toContain("inertStartupText");
    }
  });

  it("no other daemon file writes text to a seat past the transport (positive control: the population is the S4 sites plus the implementations)", () => {
    const implementations = new Set(["adapters/tmux.ts", "adapters/hc-adapter.ts", "adapters/hc-input.ts", "domain/session-transport.ts", "routes/terminal-ws.ts", "terminal/TerminalSessionBroker.ts"]);
    const writers = sourceFiles(SRC).map((f) => relative(SRC, f)).filter((f) => /\.(?:sendText|sendMessage)\(/.test(readFileSync(join(SRC, f), "utf8")));
    expect(writers.filter((f) => !implementations.has(f)).sort()).toEqual(DIRECT_TEXT.map((d) => d.file).sort());
  });

  it("startup persists the enforcer's stages and binds a watchdog fire to its occupant", () => {
    const startup = readFileSync(join(SRC, "startup.ts"), "utf8");
    const watchdog = readFileSync(join(SRC, "domain/watchdog-policy-engine.ts"), "utf8");
    expect(startup).toContain("stageStore: new SqliteCompactionStageStore(db)");
    // A watchdog fire is bound to its occupant before sending, so the generation gate can hold at attempt time (design-delivery-s4 N5).
    const engine = startup.indexOf("const watchdogPolicyEngine = new WatchdogPolicyEngine({");
    const nextPort = startup.indexOf("resolveTargetGeneration:", engine);
    expect(engine).toBeGreaterThanOrEqual(0);
    expect(nextPort).toBeGreaterThan(engine);
    const delivery = startup.slice(engine, nextPort);
    expect(delivery).toMatch(/deliver: \(request, source\) => deliverWatchdogWake\(request, source, \{[\s\S]*?generationOf: \(target\) => sessionRecords\.currentGenerationOfSessionName\(target\),\s*send: \(target, payload, options\) => sessionTransport\.send\(target, payload, options\)/);
    expect(watchdog).toMatch(/const occupantGeneration = ports\.generationOf\(request\.targetSession\);\s*stage = "in-send";\s*const result = await ports\.send\(request\.targetSession, payload,\s*\{ deliveryId, daemonIdAuthority: daemonOutboxIdAuthority\(deliveryId\), actorSession: "watchdog@system", auditPointer: source\.jobId, freezeBody: true, occupantGeneration \}\);/);
  });

  it("post-restart commits to the pump itself on a gated seat, and the two consumers' checks are registered before the pump starts (S4b, S4c)", () => {
    expect((readFileSync(join(SRC, "domain/post-restart-notifier.ts"), "utf8").match(/handOff\.accept\(/g) ?? []).length).toBe(1);
    const startup = readFileSync(join(SRC, "startup.ts"), "utf8");
    const started = startup.indexOf("messagePump.start();");
    for (const prefix of ["post-restart-", "guard-watchdog-"]) {
      const at = startup.indexOf(`messageObligations.register("${prefix}"`);
      expect(at, prefix).toBeGreaterThan(0);
      expect(at, prefix).toBeLessThan(started);
    }
    // Re-derived after the hand-off exists: before it, a gated seat's prompt would take the ungated loop.
    expect(startup.indexOf("postRestart.rederiveFromLog()")).toBeGreaterThan(started);
    // Dropped, a threshold fire is recorded ahead of the commit again, and a crash between them loses it with no test to say so.
    expect(startup).toContain("pumpCarries: (session) => tmuxAdapter.messageHandOff?.takes(session) === true,");
  });

  it("every retrying caller freezes its body, so a rebuilt stamp is not an identity conflict", () => {
    // The watchdog domain file states freezeBody in both its send-port type and its call.
    const files: [string, number][] = [["startup.ts", 1], ["domain/watchdog-policy-engine.ts", 2], ["domain/queue-repository.ts", 1], ["domain/post-restart-notifier.ts", 2], ["domain/claude-compaction-enforcer.ts", 3]];
    for (const [file, n] of files) expect((readFileSync(join(SRC, file), "utf8").match(/freezeBody: true/g) ?? []).length, file).toBe(n);
  });

  it("the daemon's sweep timer gives the sweep its cursor, so rows that never settle cannot starve newer ones (QA N5)", () => {
    const startup = readFileSync(join(SRC, "startup.ts"), "utf8");
    expect(startup).toContain("const hcSweepCursor = { offset: 0 };");
    expect(startup).toMatch(/sweepHcUnsettled\(\{[\s\S]{0,400}\}, 200, hcSweepCursor\)/);
  });
});
