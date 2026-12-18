import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { composeSeatDeliveryGuard } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { startupSubmissionEvidence } from "../src/domain/startup-submission-evidence.js";
import type { StartupInput } from "../src/domain/startup-orchestrator.js";
import { STARTUP_PROOF_INSTRUCTION_LINE } from "../src/domain/startup-proof.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// A mockable wrapper is needed because native ESM namespace exports are immutable.
vi.mock("node:crypto", async (importOriginal) => ({ ...await importOriginal<typeof import("node:crypto")>() }));

// Preserve the diagnostic text for an echo captured before any submission.
function firstSubmitted(submitted: readonly string[]): string {
  const [first] = submitted;
  return first ?? "undefined";
}

it("keeps the empty-submission echo distinct from a submitted prompt", () => {
  expect(firstSubmitted([])).toBe("undefined");
  expect(firstSubmitted(["hello"])).toBe("hello");
});

describe("startup prompt submission", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { vi.restoreAllMocks(); for (const db of dbs.splice(0)) db.close(); });

  function fixture(lostEnters: number | ReadonlySet<number>, runtime = "claude-code", challengeOnly = false, realDelivery = false) {
    const db = createFullTestDb(); dbs.push(db); db.exec(outboxEntriesSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    const registry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db)), rig = repo.createRig("startup-submit");
    const node = repo.addNode(rig.id, mintLogicalId("worker"), { runtime });
    const name = "worker@startup-submit", session = registry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    let composer = "", enters = 0;
    const submitted: string[] = [];
    const guard = composeSeatDeliveryGuard(db, (target) => target === name || target === node.id
      ? { nodeId: node.id, session: name, occupant: null, pane: "%1" } : null);
    const tmux = {
      deliveryGuard: guard,
      probeSession: vi.fn(() => Promise.resolve({ state: "present" as const })),
      listPanes: vi.fn(() => Promise.resolve([])),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn((_name: string, text: string) => { composer += text; return Promise.resolve({ ok: true as const }); }),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn((_name: string, keys: string[]) => {
        expect(keys).toEqual(["Enter"]);
        if (typeof lostEnters === "number" ? ++enters > lostEnters : !lostEnters.has(++enters)) { submitted.push(composer); composer = ""; }
        return Promise.resolve({ ok: true as const }); // successful tmux command can still leave input staged
      }),
      capturePaneContent: vi.fn((_target: string, scrollback: number = 50): Promise<string | null> => {
        const screen = `Previous turn\n────────────────────\n❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n✔ Update installed · Restart to apply\n`;
        // tmux -S includes the selected scrollback plus the visible pane (24 rows here).
        return Promise.resolve(screen.split("\n").slice(-(scrollback + 24)).join("\n"));
      }),
    };
    const role = Array.from({ length: 100 }, (_, i) => `Startup instruction ${String(i)}: read the assigned project source.`).join("\n");
    const readFile = vi.fn<(path: string) => string>(() => role);
    const sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
    const nativeAdapter = new ClaudeCodeAdapter({ tmux: stubOf<TmuxAdapter>(tmux), sleep,
      fsOps: { readFile, writeFile: vi.fn(), exists: () => false, mkdirp: vi.fn(), copyFile: vi.fn(), homedir: "/fixture/home" } });
    const projectSpy = vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [], warnings: [] as string[] }));
    const deliverStartupSpy = vi.fn<RuntimeAdapter["deliverStartup"]>(realDelivery ? nativeAdapter.deliverStartup.bind(nativeAdapter) : () => Promise.resolve({ delivered: 0, failed: [] }));
    const launchHarnessSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const checkReadySpy = vi.fn<RuntimeAdapter["checkReady"]>(() => Promise.resolve({ ready: true }));
    const adapter = stubOf<RuntimeAdapter>({
      runtime, project: projectSpy,
      deliverStartup: deliverStartupSpy,
      launchHarness: launchHarnessSpy, checkReady: checkReadySpy,
    });
    const orch = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: registry.sessionRecords, eventBus,
      tmuxAdapter: stubOf<TmuxAdapter>(tmux), readFile, sleep });
    const start = (overrides: Partial<StartupInput> = {}) => orch.startNode({ rigId: rig.id, nodeId: node.id, sessionId: session.id,
      binding: { id: "binding", nodeId: node.id, tmuxSession: mintSessionName(name), tmuxPane: "%1", tmuxWindow: null,
        updatedAt: timeTextOf(""), cwd: "/fixture" },
      adapter, plan: { runtime: "claude-code", cwd: "/fixture", entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: challengeOnly ? [] : [{ path: "role.md", absolutePath: "/fixture/role.md", ownerRoot: "/fixture", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }],
      startupActions: challengeOnly ? [{ type: "startup_proof", value: "authenticated", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }] : [{ type: "send_text", builtin: "session_identity", value: "OpenRig session identity: worker@startup-submit", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }],
      isRestore: false, ...overrides,
    });
    return { db, session, tmux, adapter, projectSpy, deliverStartupSpy, launchHarnessSpy, checkReadySpy, readFile, sleep, submitted, start, composer: () => composer };
  }

  const file = (name: string, required = true, deliveryHint = "send_text" as "send_text" | "auto" | "guidance_merge"): StartupInput["resolvedStartupFiles"][number] => ({
    path: name, absolutePath: `/fixture/${name}`, ownerRoot: "/fixture", deliveryHint, required, appliesOn: ["fresh_start", "restore"],
  });

  describe("remaining Claude startup files (#729)", () => {
    it.each(["claude-code", "codex", "pi"])("#736 labels an unavailable post-delivery readiness observation independently (%s)", async runtime => {
      const f = fixture(0, runtime);
      f.checkReadySpy.mockResolvedValueOnce({ ready: true }).mockRejectedValueOnce(new Error("fixture observation unavailable"));
      const result = await f.start();
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", warnings: [
        "Post-delivery runtime state is unverified in worker@startup-submit: fixture observation unavailable",
      ] });
      expect(f.checkReadySpy).toHaveBeenCalledTimes(2);
      expect(f.submitted).toHaveLength(1);
    });
    it("reports an unavailable session name when an injected adapter delivers without one", async () => {
      const f = fixture(0);
      f.checkReadySpy.mockResolvedValueOnce({ ready: true }).mockRejectedValueOnce(new Error("fixture observation unavailable"));
      const result = await f.start({
        binding: { id: "binding", nodeId: f.session.nodeId, tmuxSession: null, tmuxPane: null, tmuxWindow: null, updatedAt: timeTextOf(""), cwd: "/fixture" },
        startupActions: [],
      });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", warnings: ["Post-delivery runtime state is unverified; session name unavailable: fixture observation unavailable"] });
    });
    it("checks a lost Enter on each later file, with one paste per body and preserved order", async () => {
      // The actual Claude adapter delivers these files on the parent; a no-op mock would hide the gap.
      const f = fixture(new Set([2, 4]), "claude-code", false, true);
      f.readFile.mockImplementation(p => `Body of ${p}`);
      const result = await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md"), file("third.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.warnings).toBeUndefined();
      expect(f.tmux.sendText).toHaveBeenCalledTimes(3);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(5);
      expect(f.submitted).toEqual(f.tmux.sendText.mock.calls.map(c => c[1]));
      expect(f.submitted[0]).toContain("first.md");
      expect(f.submitted.slice(1)).toEqual(["Body of /fixture/second.md", "Body of /fixture/third.md"]);
    });

    it("reports a later file still staged after its one retry without failing startup", async () => {
      const f = fixture(new Set([2, 3]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p);
      const result = await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
      expect(result.warnings).toEqual([expect.stringContaining("press Enter in that pane")]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
      expect(f.submitted).toHaveLength(1);
      expect(f.composer()).toBe("/fixture/second.md");
    });

    it.each(["send_text", "auto"] as const)("checks a single %s file without an identity action", async hint => {
      const f = fixture(1, "claude-code", false, true);
      expect(await f.start({ startupActions: [], resolvedStartupFiles: [file(hint === "auto" ? "context.txt" : "role.md", true, hint)] })).toMatchObject({ ok: true });
      expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
      expect(f.submitted).toHaveLength(1);
    });

    // OF-160 (z5): both operator-authored interactive bodies — a send_text file and an
    // after_ready identity action — cross sendInteractiveText, which must strip the paste-end
    // marker (both CSI forms) before the bracketed paste, so neither can end the paste early
    // and type its tail as keystrokes.
    it("OF-160: a paste-end marker in a startup file or an identity action never reaches the pane", async () => {
      const f = fixture(0, "claude-code", false, true);
      f.readFile.mockImplementation(() => "Line one\u001b[201~injected\nline two");
      const result = await f.start({
        resolvedStartupFiles: [file("role.md")],
        startupActions: [{ type: "send_text", builtin: "session_identity", value: "identity \u009b201~ tail", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }],
      });
      expect(result).toMatchObject({ ok: true });
      const texts = f.tmux.sendText.mock.calls.map(c => c[1]);
      expect(texts.length).toBeGreaterThan(0);
      const bracketRe = new RegExp(`${String.fromCharCode(0x1b)}\\[201~|${String.fromCharCode(0x9b)}201~`);
      for (const t of texts) expect(t, JSON.stringify(t)).not.toMatch(bracketRe);
      expect(texts.some(t => t.includes("Line one[201~injected\nline two"))).toBe(true);
      expect(texts.some(t => t.includes("identity 201~ tail"))).toBe(true);
    });

    // OF-169: startup text loses every C0/C1 control except TAB/LF/CR (not only the paste-end marker), in a file
    // and in an identity action. The submission evidence compares what reached the pane: with the first Enter lost
    // the text stays staged and the guarded retry must still recognise it as the complete prompt.
    it("OF-169: controls are stripped from startup text and the staged-text check compares the stripped text", async () => {
      const f = fixture(1, "claude-code", false, true);
      f.readFile.mockImplementation(() => "Line\u0003 one\u001b[31m\n\tindented\u007f line\u0085 two");
      const result = await f.start({
        resolvedStartupFiles: [file("role.md")],
        startupActions: [{ type: "send_text", builtin: "session_identity", value: "id\u0007entity\u009b tail", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }],
      });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.warnings).toBeUndefined();
      const texts = f.tmux.sendText.mock.calls.map(c => c[1]);
      const ctrlRe = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`);
      for (const t of texts) expect(t, JSON.stringify(t)).not.toMatch(ctrlRe);
      expect(texts.some(t => t.includes("Line one[31m\n\tindented line two"))).toBe(true);
      expect(texts.some(t => t.includes("identity tail"))).toBe(true);
      expect(f.submitted).toEqual(texts);
    });

    // OF-169: the diagnostic evidence of an unverified submission digests the text that reached the pane, not the
    // text before stripping (the expected digest is of the whitespace-stripped UTF-8 bytes).
    it("OF-169: the unverified-submission evidence digests the stripped text", async () => {
      const f = fixture(0, "claude-code", false, true);
      f.readFile.mockImplementation(() => "Line\u0003 one\u001b[31m\n\tindented\u007f line\u0085 two");
      f.tmux.capturePaneContent.mockImplementation(() => Promise.resolve("no composer is drawn in this capture"));
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("role.md")] });
      expect(result).toMatchObject({ ok: true, submission: { status: "unverified" } });
      const observations = (result as { submission: { diagnostics: { observations: { expected: { bytes: number; sha256: string } }[] }[] } }).submission.diagnostics.flatMap(d => d.observations);
      expect(observations.length).toBeGreaterThan(0);
      const reached = Buffer.from("Lineone[31mindentedlinetwo");
      for (const o of observations) expect(o.expected).toEqual({ bytes: reached.length, sha256: crypto.createHash("sha256").update(reached).digest("hex") });
    });

    // OF-169: after the guarded retry the staged-text check also compares what reached the pane, so a prompt still
    // staged is reported as staged (not as an ambiguous composer) even though its source held controls.
    it("OF-169: a stripped prompt that stays staged after the guarded retry is reported staged", async () => {
      const f = fixture(new Set([1, 2]), "claude-code", false, true);
      f.readFile.mockImplementation(() => "Line\u0003 one\u001b[31m\n\tindented\u007f line\u0085 two");
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("role.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
      expect(result.warnings).toEqual([expect.stringContaining("press Enter in that pane")]);
      expect(f.composer()).toBe("Line one[31m\n\tindented line two");
    });

    // a5 review F5: the orchestrator path itself pins CR (kept) and U+009F (the last C1 control, removed), so neither
    // is pinned only by the function's own rows and the adapters'.
    it("OF-169: through the orchestrator, CR survives and U+009F is removed", async () => {
      const f = fixture(0, "claude-code", false, true);
      f.readFile.mockImplementation(() => "first\rsecond\u009fthird\r\nfourth");
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("role.md")] });
      expect(result).toMatchObject({ ok: true });
      const texts = f.tmux.sendText.mock.calls.map(c => c[1]);
      expect(texts).toEqual(["first\rsecondthird\r\nfourth"]);
    });

    it("keeps prelaunch delivery before harness launch and adds only the bounded check delay", async () => {
      const f = fixture(0, "claude-code", false, true);
      await f.start({ startupActions: [], resolvedStartupFiles: [file("CLAUDE.md", true, "guidance_merge"), file("role.md")] });
      expect(f.deliverStartupSpy).toHaveBeenCalledTimes(2);
      expect(must(f.deliverStartupSpy.mock.calls[0])[0].map(f => f.path)).toEqual(["CLAUDE.md"]);
      expect(f.deliverStartupSpy.mock.invocationCallOrder[0]).toBeLessThan(must(f.launchHarnessSpy.mock.invocationCallOrder[0]));
      expect(f.sleep.mock.calls).toEqual([[200], [200]]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    });

    it("checks remaining restore files after the existing bundled preload", async () => {
      const f = fixture(new Set([2]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p);
      await f.start({ isRestore: true, skipHarnessLaunch: true, resumeToken: "fixture-original", resolvedStartupFiles: [file("first.md"), file("second.md")], startupActions: [
        { type: "send_text", value: "Restore context", phase: "after_ready", appliesOn: ["restore"], idempotent: true },
      ] });
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
      expect(f.submitted[0]).toContain("Restore context");
      expect(f.submitted[1]).toBe("/fixture/second.md");
    });

    it("keeps an earlier staged observation and other warnings after a later file clears", async () => {
      const f = fixture(new Set([1, 2]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p);
      f.projectSpy.mockResolvedValue({ projected: [], skipped: [], failed: [], warnings: ["Existing projection warning"] });
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("first.md"), file("second.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
      expect(result.warnings).toEqual(["Existing projection warning", expect.stringContaining("press Enter in that pane")]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
      expect(f.composer()).toBe("");
    });

    it.each(["null", "throw", "different"])("retains earlier %s uncertainty after a successful file without claiming staging", async mode => {
      const f = fixture(0, "claude-code", false, true);
      if (mode === "throw") f.tmux.capturePaneContent.mockRejectedValueOnce(new Error("capture unavailable"));
      else f.tmux.capturePaneContent.mockResolvedValueOnce(mode === "null" ? null : "❯ a different body\n────────────────────\n? for shortcuts");
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("first.md"), file("second.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
      expect(result.warnings).toEqual([expect.stringContaining("Startup submission unverified")]);
      expect(must(result.warnings).join()).not.toContain("press Enter");
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])("preserves required=%s read failures and still attempts the following file", async required => {
      const f = fixture(0, "claude-code", false, true);
      f.readFile.mockImplementation(p => { if (p.endsWith("missing.md")) throw new Error("missing file"); return p; });
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("missing.md", required), file("last.md")] });
      expect(result.ok).toBe(!required);
      if (!result.ok) expect(result.errors).toEqual(["Post-launch file delivery failed: missing.md: missing file"]);
      expect(f.submitted).toEqual(["/fixture/last.md"]);
    });

    it.each([false, true])("preserves required=%s transport errors and retains an earlier unknown observation", async required => {
      const f = fixture(0, "claude-code", false, true);
      f.tmux.capturePaneContent.mockResolvedValueOnce(null);
      const send = must(f.tmux.sendText.getMockImplementation());
      f.tmux.sendText.mockImplementationOnce(send).mockRejectedValueOnce(new Error("paste unavailable"));
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("first.md"), file("bad.md", required)] });
      expect(result.ok).toBe(!required);
      // An optional file that could not be sent is reported, not dropped; a required one is an error instead.
      expect(result.warnings).toEqual(required ? [expect.stringContaining("unverified")]
        : [expect.stringContaining("unverified"), expect.stringContaining("Optional startup file bad.md was not delivered: paste unavailable")]);
      if (!result.ok) expect(result.errors).toEqual(["Post-launch file delivery failed: bad.md: paste unavailable"]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    });

    it("leaves non-Claude remaining files with their adapter and no observation", async () => {
      const f = fixture(0, "codex", false, true);
      expect(await f.start({ startupActions: [], resolvedStartupFiles: [file("role.md")] })).toMatchObject({ ok: true });
      expect(f.deliverStartupSpy).toHaveBeenCalledTimes(2);
      expect(f.tmux.capturePaneContent).not.toHaveBeenCalled();
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    });
  });

  it("retries only Enter when the initial startup paste is still staged", async () => {
    const f = fixture(1);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toEqual([must(f.tmux.sendText.mock.calls[0])[1]]);
    expect(f.composer()).toBe("");
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready'").get() as { payload: string };
    expect((JSON.parse(event.payload) as { submission?: unknown }).submission).toBeUndefined();
  });

  it.each([false, true])("names a guarded retry failure without inventing a missing reason: %s", async (missingDetail) => {
    const f = fixture(Infinity);
    function intercept(this: SessionTransport, ...args: Parameters<SessionTransport["send"]>): ReturnType<SessionTransport["send"]> {
      const [session, , opts] = args;
      if (opts?.submitOnly) return Promise.resolve({ ok: false, sessionName: session, ...(missingDetail ? {} : { error: "fixture refusal" }) });
      spy.mockRestore();
      const result = this.send(...args);
      spy = vi.spyOn(SessionTransport.prototype, "send").mockImplementation(intercept);
      return result;
    }
    let spy = vi.spyOn(SessionTransport.prototype, "send").mockImplementation(intercept);
    const result = await f.start();
    const suffix = missingDetail ? "; failure details unavailable" : ": fixture refusal";
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
    expect(result.warnings).toContain(`Startup submission unverified in worker@startup-submit: Guarded retry did not submit${suffix}`);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toEqual([]);
  });

  it.each([false, true])("names a failed retry when its staged text is no longer visible: %s", async (missingDetail) => {
    const f = fixture(Infinity);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockResolvedValueOnce("Previous turn\n────────────────────\n❯ \n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n");
    function intercept(this: SessionTransport, ...args: Parameters<SessionTransport["send"]>): ReturnType<SessionTransport["send"]> {
      const [session, , opts] = args;
      if (opts?.submitOnly) return Promise.resolve({ ok: false, sessionName: session, ...(missingDetail ? {} : { error: "fixture refusal" }) });
      spy.mockRestore();
      const result = this.send(...args);
      spy = vi.spyOn(SessionTransport.prototype, "send").mockImplementation(intercept);
      return result;
    }
    let spy = vi.spyOn(SessionTransport.prototype, "send").mockImplementation(intercept);
    const result = await f.start();
    const suffix = missingDetail ? "; failure details unavailable" : ": fixture refusal";
    expect(result).toMatchObject({ ok: true, submission: { status: "unverified", reasons: [
      `Guarded startup retry did not submit${suffix}; matching staged text is no longer visible.`,
    ] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toEqual([]);
  });

  it("does not retry a normal submission", async () => {
    const f = fixture(0);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toHaveLength(1);
  });

  it("keeps startup ready with an actionable staged warning after one retry", async () => {
    const f = fixture(Infinity);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged", warning: expect.stringContaining("press Enter in that pane") as unknown } });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toEqual([]);
    expect(f.db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(f.session.id)).toEqual({ startup_status: "ready" });
  });

  it("uses the guarded recheck when the composer changes before the retry", async () => {
    const f = fixture(Infinity);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture)
      .mockResolvedValueOnce("A different question\n❯ 1. Continue\n  2. Cancel\n");
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "staged" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toEqual([]);
  });

  it("does not retry an old prompt echoed above the current empty composer", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementation(() => Promise.resolve(`❯ ${firstSubmitted(f.submitted)}\nResponse\n❯ \n────────────────────\n`));
    expect(await f.start()).toMatchObject({ ok: true });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it.each([null, "", "   "])("does not claim checked submission from unavailable capture %j", async (pane) => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(pane);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", reasons: [expect.stringContaining("capture is unavailable")] } });
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect((JSON.parse(event.payload) as { submission?: unknown }).submission).toMatchObject({ status: "unverified", reasons: [expect.stringContaining("capture is unavailable") as unknown],
      diagnostics: [{ retry: "not_run", observations: [{ phase: "initial", observed: null, firstDifferenceByte: null }] }] });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("reports an unavailable session name when an injected binding changes during capture", async () => {
    const f = fixture(Infinity);
    let observedBinding: NodeBinding | null = null;
    f.checkReadySpy.mockImplementation(binding => { observedBinding = binding; return Promise.resolve({ ready: true }); });
    f.tmux.capturePaneContent.mockImplementation(() => {
      if (observedBinding) observedBinding.tmuxSession = null;
      return Promise.resolve(null);
    });
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, submission: { status: "unverified" }, warnings: [
      "Startup submission unverified; session name unavailable: Startup submission capture is unavailable after Enter.",
    ] });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toEqual([]);
  });

  it("lets the seat continue with an unverified post-retry capture, without a third Enter", async () => {
    const f = fixture(1);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture).mockResolvedValueOnce(null);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", reasons: [expect.stringContaining("after the guarded retry")] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toHaveLength(1);
  });

  it("reports a thrown capture as unverified and lets the seat continue", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockRejectedValue(new Error("fixture capture unavailable"));
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", reasons: [expect.stringContaining("fixture capture unavailable")] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("does not fail on an unavailable guarded recheck and final capture", async () => {
    const f = fixture(1);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockResolvedValue(null);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it.each(["initial", "guarded recheck"])("does not retry a different body sharing the startup header at %s", async (point) => {
    const f = fixture(Infinity);
    const original = must(f.tmux.capturePaneContent.getMockImplementation());
    const different = "❯ OpenRig session identity: worker@startup-submit\nA different body, left for the operator.\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n";
    f.tmux.capturePaneContent.mockResolvedValue(different);
    if (point === "guarded recheck") f.tmux.capturePaneContent.mockImplementationOnce(original);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
  });

  it("does not retry a stale echo with no current composer", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementation(() => Promise.resolve(`❯ ${firstSubmitted(f.submitted)}\nWorking…\nEsc to interrupt\n`));
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toHaveLength(1);
  });

  it("does not treat a matching echo ending in a rule without composer footer as staged", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementation(() => Promise.resolve(`❯ ${firstSubmitted(f.submitted)}\n────────────────────\nWorking… Esc to interrupt\n`));
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  // The Claude proof line follows only a startup prompt observed as submitted; it is never typed onto
  // pending input (controls from review50-r2's review of #719).
  const proofActions = (identity: boolean): StartupInput["startupActions"] => [
    ...(identity ? [{ type: "send_text" as const, builtin: "session_identity" as const, value: "OpenRig session identity: fixture", phase: "after_ready" as const, appliesOn: ["fresh_start" as const], idempotent: true }] : []),
    { type: "startup_proof", value: "authenticated", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
  ];
  const transientFrames = JSON.parse(readFileSync(new URL("./fixtures/claude-startup-paste-2.1.289.json", import.meta.url), "utf8")) as {
    name: string; pane: string; expected: "clear" | "unverified";
  }[];
  it.each(transientFrames)("gates the proof line on the 2.1.289 $name capture", async frame => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockResolvedValue(frame.pane);
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(frame.expected === "clear" ? 2 : 1);
    expect(f.submitted.includes(STARTUP_PROOF_INSTRUCTION_LINE)).toBe(frame.expected === "clear");
    if (frame.expected === "unverified") expect(result).toMatchObject({ submission: { status: "unverified" } });
  });
  // Claude Code 2.1.289 can take Enter after the first look: in an all-claude native run every seat's first look
  // showed its startup prompt still collapsed ("[Pasted text #1 +95 lines]" on one seat, +M counting the prompt's
  // newlines), and each seat accepted that prompt moments later with no second Enter. Composer crops in 2.1.289's
  // shape, with the live composer's no-break space after the marker.
  const pasteHint = "  paste again to expand                                     ◐ medium · /effort";
  const composerCrop = (body: string) => `❯\u00a0${body}\n${"─".repeat(80)}\n${pasteHint}\n`;
  const newlines = (text: string) => text.split("\n").length - 1;
  const ownPaste = (sent: string) => composerCrop(`[Pasted text #1 +${String(newlines(sent))} lines]`);
  const sentPrompt = (f: ReturnType<typeof fixture>) => must(f.tmux.sendText.mock.calls[0])[1];
  for (const identity of [false, true]) {
    const path = identity ? "identity" : "challenge-only";
    it(`confirms a ${path} prompt that Claude accepts after the first look, then sends the proof line`, async () => {
      const f = fixture(0, "claude-code", !identity);
      f.tmux.capturePaneContent.mockImplementationOnce(() => Promise.resolve().then(() => ownPaste(sentPrompt(f))))
        .mockResolvedValueOnce(composerCrop("Press up to edit queued messages"));
      const result = await f.start({ startupActions: proofActions(identity) });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.ok && result.submission).toBeUndefined();
      expect(f.submitted).toHaveLength(2);
      expect(f.submitted[1]).toBe(STARTUP_PROOF_INSTRUCTION_LINE);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2); // one Enter per submission; the startup prompt's is not repeated
    });
  }
  // The seat's runtime scopes the composer region, so an earlier transcript line carrying another
  // harness's glyph does not read our own collapsed paste as ambiguous (review on #635).
  it("confirms a Claude seat's own paste with an earlier Codex-glyph transcript line", async () => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockImplementationOnce(() => Promise.resolve().then(() => `› an earlier transcript line\n${ownPaste(sentPrompt(f))}`))
      .mockResolvedValueOnce(composerCrop("Press up to edit queued messages"));
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.submitted).toHaveLength(2);
    expect(f.submitted[1]).toBe(STARTUP_PROOF_INSTRUCTION_LINE);
  });
  // Only our own collapsed paste earns another look. Anything else keeps its first-look verdict even if the
  // composer clears a moment later, because a person may have cleared it (review-r2's constructed controls).
  const foreignFirstLooks: [string, (sent: string) => string][] = [
    ["a person's draft", () => composerCrop("a person's draft")],
    ["a collapsed paste of another length", sent => composerCrop(`[Pasted text #1 +${String(newlines(sent) + 1)} lines]`)],
    ["our paste inside a person's draft", sent => composerCrop(`a person's draft [Pasted text #1 +${String(newlines(sent))} lines]`)],
  ];
  it.each(foreignFirstLooks)("keeps %s unverified with no second look, even if the composer then clears", async (_name, firstLook) => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockImplementationOnce(() => Promise.resolve().then(() => firstLook(sentPrompt(f))));
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(f.submitted.includes(STARTUP_PROOF_INSTRUCTION_LINE)).toBe(false);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
  });
  // Our collapsed paste is looked at again, 200 ms apart, at most this many times per send.
  const SETTLE_LOOKS = 25;
  const labelBytes = (sent: string) => ({ bytes: `[Pastedtext#1+${String(newlines(sent))}lines]`.length });
  it("keeps our collapsed paste unverified if it never clears, with both ends of the wait in the diagnostic", async () => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockImplementation(() => Promise.resolve().then(() => ownPaste(sentPrompt(f))));
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified", reasons: [
      "Startup submission is unverified: the current composer does not positively match the complete prompt.",
      "Startup proof instruction was not sent: the startup prompt was not confirmed submitted.",
    ] } });
    expect(f.submitted.includes(STARTUP_PROOF_INSTRUCTION_LINE)).toBe(false);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1 + SETTLE_LOOKS);
    // paste to Enter, Enter to the first look, then the re-looks: about 5 s per send, never unbounded
    expect(f.sleep.mock.calls).toEqual(Array.from({ length: 2 + SETTLE_LOOKS }, () => [200]));
    expect(result.ok && result.submission?.diagnostics).toMatchObject([{ retry: "not_run", observations: [
      { phase: "initial", look: 0, reason: "extracted_text_mismatch", observed: labelBytes(sentPrompt(f)) },
      { phase: "initial", look: SETTLE_LOOKS, reason: "extracted_text_mismatch", observed: labelBytes(sentPrompt(f)) },
    ] }]);
  });
  it("hands our collapsed paste that settles to the staged prompt to the guarded Enter-only retry", async () => {
    const f = fixture(1);
    f.tmux.capturePaneContent.mockImplementationOnce(() => Promise.resolve().then(() => ownPaste(sentPrompt(f))));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toEqual([sentPrompt(f)]);
  });
  it("does not look again after the guarded retry", async () => {
    const f = fixture(1);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture)
      .mockImplementationOnce(() => Promise.resolve().then(() => ownPaste(sentPrompt(f))));
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified after the guarded retry: the current composer is ambiguous."] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(3);
  });
  it("stops looking when our collapsed paste gives way to a screen it cannot read", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockImplementationOnce(() => Promise.resolve().then(() => ownPaste(sentPrompt(f))))
      .mockResolvedValue("A different question\n❯ 1. Continue\n  2. Cancel\n");
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified: the current composer boundary was not recognized."] } });
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(2);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });
  it("keeps the first observation when a re-look fails", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementationOnce(() => Promise.resolve().then(() => ownPaste(sentPrompt(f)))).mockRejectedValueOnce(new Error("capture unavailable"));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified: the current composer does not positively match the complete prompt."] } });
    const observations = result.ok ? result.submission?.diagnostics?.[0]?.observations : undefined;
    expect(observations).toMatchObject([{ phase: "initial", reason: "extracted_text_mismatch", observed: labelBytes(sentPrompt(f)) }]);
    expect(observations?.[0]).not.toHaveProperty("look");
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(2);
  });
  for (const identity of [false, true]) {
    const path = identity ? "identity" : "challenge-only";
    for (const observation of ["unavailable", "mismatch"] as const) {
      it(`leaves an unconfirmed ${path} prompt pending and sends no proof line (${observation} capture)`, async () => {
        const f = fixture(1, "claude-code", !identity);
        f.tmux.capturePaneContent.mockResolvedValue(observation === "unavailable" ? null : "❯ [Pasted text #1]\n────────────────────\n? for shortcuts");
        const result = await f.start({ startupActions: proofActions(identity) });
        expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
        expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
        expect(f.submitted).toHaveLength(0);
        expect(f.composer()).toBe(must(f.tmux.sendText.mock.calls[0])[1]);
        expect(result.ok && result.submission?.reasons).toContain("Startup proof instruction was not sent: the startup prompt was not confirmed submitted.");
      });
    }
    it(`sends the proof line as its own submission after a confirmed ${path} prompt`, async () => {
      const f = fixture(0, "claude-code", !identity);
      expect(await f.start({ startupActions: proofActions(identity) })).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(f.submitted).toHaveLength(2);
      expect(f.submitted[0]).toContain("startup orientation challenge");
      expect(f.submitted[1]).toBe(STARTUP_PROOF_INSTRUCTION_LINE);
    });
    it(`keeps a staged ${path} prompt pending and sends no proof line`, async () => {
      const f = fixture(Infinity, "claude-code", !identity);
      expect(await f.start({ startupActions: proofActions(identity) })).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
      expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
      expect(f.submitted).toHaveLength(0);
    });
  }
  it("a Codex challenge stays one submission with no proof line", async () => {
    const f = fixture(0, "codex", true);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
  });
  it("without a challenge there is one submission and no proof line", async () => {
    const f = fixture(0);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
  });

  it("keeps a staged challenge-only prompt best-effort", async () => {
    const f = fixture(Infinity, "claude-code", true);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
  });

  it("leaves the non-Claude startup path unchanged", async () => {
    const f = fixture(0, "codex");
    f.tmux.capturePaneContent.mockResolvedValue(null);
    expect(await f.start()).toMatchObject({ ok: true });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.capturePaneContent).not.toHaveBeenCalled();
  });

  const screen = (body: string) => `Previous turn\n❯ ${body}\n────────────────────\n? for shortcuts`;
  const digest = (text: string) => ({ bytes: Buffer.byteLength(text), sha256: crypto.createHash("sha256").update(text).digest("hex") });

  it.each(["initial", "after_retry"])("labels an unrecognized composer boundary at %s without changing submission", async (phase) => {
    const f = fixture(phase === "initial" ? 0 : 1);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockResolvedValue("Previous turn\n❯ \n────────────────────\nOther footer\n");
    if (phase === "after_retry") f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture);
    const reason = phase === "initial"
      ? "Startup submission is unverified: the current composer boundary was not recognized."
      : "Startup submission is unverified after the guarded retry: the current composer boundary was not recognized.";
    const result = await f.start();
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready'").get() as { payload: string };
    const submission = (JSON.parse(event.payload) as { submission: Record<string, unknown> }).submission;
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission });
    expect(submission).toMatchObject({ status: "unverified", reasons: [reason], diagnostics: [{
      retry: phase === "initial" ? "not_run" : "ok",
      observations: [{ phase, reason: "unrecognized_composer_boundary", markerLine: 2,
        closingRuleLine: null, observed: null, firstDifferenceByte: null }],
    }] });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(phase === "initial" ? 1 : 2);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(phase === "initial" ? 1 : 3);
    expect(f.submitted).toHaveLength(1);
  });

  it("persists exact synthetic mismatch evidence without another Enter or capture", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(screen("X ä\n b"));
    const result = await f.start();
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready'").get() as { payload: string };
    const submission = (JSON.parse(event.payload) as { submission: { reasons: unknown[]; diagnostics: unknown[] } }).submission;
    expect(result).toMatchObject({ ok: true, submission });
    expect(submission.reasons).toEqual(["Startup submission is unverified: the current composer does not positively match the complete prompt."]);
    expect(submission.diagnostics).toEqual([{
      startupAttemptId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown, sendOrder: 1, source: "initial_identity", retry: "not_run",
      observations: [{ phase: "initial", reason: "extracted_text_mismatch", normalization: "whitespace-stripped-utf8",
        expected: digest(must(f.tmux.sendText.mock.calls[0])[1].replace(/\s+/g, "")), observed: digest("Xäb"),
        firstDifferenceByte: 0, markerLine: 2, closingRuleLine: 4, capturedLines: 5,
        captureScrollbackLines: 200, windowsOmitted: "unclassified-startup-text" }],
    }]);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("retains the guarded recheck mismatch even if the final composer is clear", async () => {
    const f = fixture(Infinity);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture)
      .mockResolvedValueOnce(screen("different text")).mockResolvedValueOnce(screen(""));
    expect(await f.start()).toMatchObject({ ok: true, submission: { diagnostics: [{
      retry: "refused_or_failed", observations: [{ phase: "guarded_retry", reason: "extracted_text_mismatch", observed: digest("differenttext") }],
    }] } });
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(3);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("distinguishes retry transport success from an unavailable final observation", async () => {
    const f = fixture(1);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture).mockResolvedValueOnce(null);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", diagnostics: [{
      retry: "ok", observations: [{ phase: "after_retry", observed: null }],
    }] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
  });

  it("retains a thrown precheck when the delivery guard converts it to a failure", async () => {
    const f = fixture(Infinity);
    const capture = must(f.tmux.capturePaneContent.getMockImplementation());
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockRejectedValueOnce(new Error("unavailable"));
    expect(await f.start()).toMatchObject({ ok: true, submission: { diagnostics: [{
      retry: "refused_or_failed", observations: [{ phase: "guarded_retry", observed: null }],
    }] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("identifies sequential sends and omits credential-capable text from every diagnostic", async () => {
    const f = fixture(Infinity);
    const secret = "synthetic-private-credential-do-not-record";
    f.tmux.capturePaneContent.mockResolvedValue(screen(`other ${secret}`));
    const actions: StartupInput["startupActions"] = [
      { type: "send_text", value: `OpenRig session identity: ${secret}`, builtin: "session_identity", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
      { type: "send_text", value: `after files ${secret}`, phase: "after_files", appliesOn: ["fresh_start"], idempotent: true },
      { type: "send_text", value: `after ready ${secret}`, phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ];
    const result = await f.start({ startupActions: actions });
    if (!result.ok) throw new Error("fixture did not start");
    const diagnostics = must(must(result.submission).diagnostics);
    expect(diagnostics.map(({ sendOrder, source, actionIndex }) => ({ sendOrder, source, actionIndex }))).toEqual([
      { sendOrder: 1, source: "initial_identity", actionIndex: undefined },
      { sendOrder: 2, source: "after_files", actionIndex: 1 },
      { sendOrder: 3, source: "after_ready", actionIndex: 2 },
    ]);
    expect(new Set(diagnostics.map(d => d.startupAttemptId)).size).toBe(1);
    expect(JSON.stringify(diagnostics)).not.toContain(secret);
    for (const d of diagnostics) {
      for (const o of d.observations) expect(o.windowsOmitted).toBe("unclassified-startup-text");
    }
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
  });

  it("retains earlier evidence if a later action fails startup", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(null);
    const send = must(f.tmux.sendText.getMockImplementation());
    f.tmux.sendText.mockImplementationOnce(send).mockRejectedValueOnce(new Error("later action failed"));
    const actions: StartupInput["startupActions"] = [
      { type: "send_text", value: "OpenRig session identity: fixture", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
      { type: "send_text", value: "later", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ];
    expect(await f.start({ startupActions: actions })).toMatchObject({ ok: false, startupStatus: "failed" });
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_failed'").get() as { payload: string };
    expect((JSON.parse(event.payload) as { submissionDiagnostics?: unknown }).submissionDiagnostics).toMatchObject([{ sendOrder: 1, retry: "not_run", observations: [{ observed: null }] }]);
  });

  it("keeps diagnostics bounded for a large synthetic prompt and uses UTF-8 byte offsets", () => {
    const body = "ä" + "x".repeat(200_000);
    const evidence = must(startupSubmissionEvidence(screen(body), "äy" + "x".repeat(200_000), 200));
    expect(evidence.firstDifferenceByte).toBe(2);
    expect(evidence.observed).toEqual(digest(body));
    expect(evidence.expected.bytes).toBe(200_003);
    expect(JSON.stringify(evidence).length).toBeLessThan(700);
    expect(JSON.stringify(evidence)).not.toContain("xxxxx");
    const selector = must(startupSubmissionEvidence("❯ 1. Continue\n────────────────────\n? for shortcuts", "1. Continue", 200));
    expect(selector.observed).toBeNull();
    expect(selector.reason).toBeUndefined();
    expect(startupSubmissionEvidence(null, "expected", 200)?.reason).toBeUndefined();
  });

  it("ignores a failing diagnostic sink without changing the guard verdict", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(screen("different composer"));
    const sink = vi.fn(() => { throw new Error("diagnostic sink unavailable"); });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(f.db), seatInventoryFacts: testSeatInventoryFacts(f.db),  seatWriter: new SqliteSeatWriter(f.db, new SessionRegistry(new SqliteSessionRecords(f.db))), outboxPorts: testOutboxPorts(f.db), host: fixedHostEnvironment(),  rigRepo: new RigRepository(new SqliteRigRepositoryRecords(f.db)),
      sessionRecords: new SqliteSessionRecords(f.db), eventBus: new EventBus(new SqliteRigEventLog(f.db)), tmuxAdapter: stubOf<TmuxAdapter>(f.tmux) });
    expect(await transport.send("worker@startup-submit", "", {
      submitOnly: true, requireFullStagedText: true, expectedStagedText: "original composer", onStartupMismatch: sink,
    })).toMatchObject({ ok: false, reason: "staged_mismatch" });
    expect(sink).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendText).not.toHaveBeenCalled();
    expect(f.tmux.sendKeys).not.toHaveBeenCalled();
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
  });

  it("does not change the delivery verdict when diagnostic hashing fails", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(screen("different composer"));
    vi.spyOn(crypto, "createHash").mockImplementation(() => { throw new Error("diagnostic failure"); });
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
  });

});
