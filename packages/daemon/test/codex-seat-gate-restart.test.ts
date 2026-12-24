import { timeTextOf } from "../src/domain/time-values.js";
// S2: every Codex resume settles the seat's seen store first. A seat restarted without it keeps a record of a prompt the conversation
// lost (s0 M5), and that message is refused for good. A resume typed before it would let the new process's hooks race the clear.
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";

const THREAD = "019d45bc-117d-78a3-a4ad-6fb186e5a86d";
const fsOps = stubOf<ConstructorParameters<typeof CodexRuntimeAdapter>[0]["fsOps"]>({ readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, listFiles: () => [] });
const binding: NodeBinding = { id: "b1", nodeId: mintNodeId("n1"), tmuxSession: mintSessionName("seat-1"), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "/project" };

function world(reconcileThrows = false) {
  const order: string[] = [];
  // It takes time, as a wait for a state file that another process holds does (workspaces-8d24v): what is typed must wait for it.
  const reconcileSeatGate = async (seat: string, thread: string | null) => {
    await new Promise((resolve) => { setImmediate(resolve); });
    order.push(`reconcile:${seat}:${thread ?? "null"}`);
    if (reconcileThrows) throw new Error("store unreadable");
  };
  const tmux = stubOf<TmuxAdapter>({
    sendShellCommand: () => { order.push("typed"); return Promise.resolve({ ok: true as const }); },
    sendText: () => { order.push("typed"); return Promise.resolve({ ok: true as const }); },
    sendKeys: () => Promise.resolve({ ok: true as const }),
    getPaneCommand: () => Promise.resolve("codex"),
    capturePaneContent: () => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
    capturePaneScreen: () => Promise.resolve("› Ask Codex to do anything"),
    getPanePid: () => Promise.resolve(null),
    hasSession: () => Promise.resolve(true),
  });
  return { order, reconcileSeatGate, tmux };
}

describe("every resume settles the seen store before it types", () => {
  it("launchHarness with a resume token", async () => {
    const w = world();
    const adapter = new CodexRuntimeAdapter({ tmux: w.tmux, fsOps, sleep: async () => { await Promise.resolve(); }, reconcileSeatGate: w.reconcileSeatGate });
    await adapter.launchHarness(binding, { name: mintSessionName("dev@rig"), resumeToken: THREAD });
    expect(w.order.slice(0, 2)).toEqual([`reconcile:seat-1:${THREAD}`, "typed"]);
  });

  it("a fresh launch settles too: the process before it may have died holding a recorded prompt, and a record names its own rollout", async () => {
    const w = world();
    const adapter = new CodexRuntimeAdapter({ tmux: w.tmux, fsOps, sleep: async () => { await Promise.resolve(); }, listProcesses: () => [], reconcileSeatGate: w.reconcileSeatGate });
    await adapter.launchHarness(binding, { name: mintSessionName("dev@rig") });
    expect(w.order.slice(0, 2)).toEqual(["reconcile:seat-1:null", "typed"]);
  });

  it("sendResumeCommand, the restart in place", async () => {
    const w = world();
    const adapter = new CodexRuntimeAdapter({ tmux: w.tmux, fsOps, sleep: async () => { await Promise.resolve(); }, reconcileSeatGate: w.reconcileSeatGate });
    await adapter.sendResumeCommand(mintSessionName("seat-1"), "codex resume x", THREAD);
    expect(w.order.slice(0, 2)).toEqual([`reconcile:seat-1:${THREAD}`, "typed"]);
  });

  it("CodexResumeAdapter.resume, the restore path", async () => {
    const w = world();
    const adapter = new CodexResumeAdapter(w.tmux, { settleMs: 0, sleep: async () => { await Promise.resolve(); }, reconcileSeatGate: w.reconcileSeatGate });
    await adapter.resume(mintSessionName("seat-1"), "codex_id", THREAD, "/project");
    expect(w.order.slice(0, 2)).toEqual([`reconcile:seat-1:${THREAD}`, "typed"]);
  });

  it("a store that cannot be settled does not stop the resume, on any path", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => { return; });
    const a = world(true);
    await new CodexRuntimeAdapter({ tmux: a.tmux, fsOps, sleep: async () => { await Promise.resolve(); }, reconcileSeatGate: a.reconcileSeatGate }).sendResumeCommand(mintSessionName("seat-1"), "codex resume x", THREAD);
    expect(a.order).toContain("typed");
    const b = world(true);
    await new CodexResumeAdapter(b.tmux, { settleMs: 0, sleep: async () => { await Promise.resolve(); }, reconcileSeatGate: b.reconcileSeatGate }).resume(mintSessionName("seat-1"), "codex_id", THREAD, "/project");
    expect(b.order).toContain("typed");
    quiet.mockRestore();
  });

  it("the daemon hands the reconcile to both adapters", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup.match(/new Codex(Resume|Runtime)Adapter\([^\n]*reconcileSeatGate: reconcileCodexSeat/g)).toHaveLength(2);
    // And its gate looks for a thread a restart left a record unsettled in, by the look the restart itself makes.
    expect(startup.match(/lookForSeatCodexRollout\(threadId, sessionName\)|rolloutOfThread: \(seat, threadId\) => contextUsageStore\.lookForSeatCodexRollout\(threadId, sessionName\(seat\)\),/g)).toHaveLength(2);
  });
});
