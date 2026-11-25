// workspaces-egy6.12: the OF-162 "resume id is proven" transition, decided in the session lifecycle's domain
// (domain/resume-proof.ts), driven here through in-memory fakes of its two ports. The hook route only passes the recorded event.
import { describe, expect, it } from "vitest";
import { confirmResumeProvenByPrompt, isResumeProof, type PromptEvidence, type ResumeProofPorts } from "../src/domain/resume-proof.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";

const SEAT = mintNodeId("node-seat-1");
const CURRENT = "11111111-1111-4111-8111-111111111111";
const PRIOR = "00000000-0000-4000-8000-000000000000";

/** One seat with one session whose resume status starts `unproven`; confirmResumeProven lifts only that mark. */
function world(opts: { tenure?: string | null; session?: string | null; status?: string; ledgerThrows?: boolean } = {}) {
  const state = { status: opts.status ?? "unproven", tenureReads: 0, confirmed: [] as string[] };
  const ports: ResumeProofPorts = {
    seatLookup: {
      latestSessionOfSeat: (node) => {
        if (node !== SEAT || opts.session === null) return undefined;
        return { id: opts.session ?? "session-1" } as ReturnType<ResumeProofPorts["seatLookup"]["latestSessionOfSeat"]>;
      },
    },
    sessionRecords: {
      currentTenureOf: (node) => {
        state.tenureReads += 1;
        if (opts.ledgerThrows) throw new Error("ledger unreadable");
        const generation = opts.tenure === undefined ? CURRENT : opts.tenure;
        return node === SEAT && generation !== null
          ? ({ generationUuid: generation } as ReturnType<ResumeProofPorts["sessionRecords"]["currentTenureOf"]>)
          : null;
      },
      confirmResumeProven: (session) => {
        state.confirmed.push(session);
        if (state.status !== "unproven") return false;
        state.status = "resumable";
        return true;
      },
    },
  };
  return { ports, state };
}

const prompt = (over: Partial<PromptEvidence> = {}): PromptEvidence => ({
  nodeId: SEAT, runtime: "claude-code", rawEvent: "UserPromptSubmit", generation: CURRENT, ...over,
});

describe("confirmResumeProvenByPrompt: the OF-162 proof transition", () => {
  it("a UserPromptSubmit from the current occupant generation lifts the mark on the seat's latest session", () => {
    const { ports, state } = world();
    expect(confirmResumeProvenByPrompt(ports, prompt())).toBe(true);
    expect(state).toMatchObject({ status: "resumable", confirmed: ["session-1"] });
  });

  it("a stale-generation UserPromptSubmit leaves the id unproven and writes nothing", () => {
    const { ports, state } = world();
    expect(confirmResumeProvenByPrompt(ports, prompt({ generation: PRIOR }))).toBe(false);
    expect(state).toMatchObject({ status: "unproven", confirmed: [] });
  });

  it("a seat with no current tenure proves nothing", () => {
    const { ports, state } = world({ tenure: null });
    expect(confirmResumeProvenByPrompt(ports, prompt())).toBe(false);
    expect(state).toMatchObject({ status: "unproven", confirmed: [] });
  });

  it.each([
    ["a Stop", { rawEvent: "Stop" }],
    ["no recorded event name", { rawEvent: null }],
    ["a prompt with no generation", { generation: null }],
    ["a prompt with an undefined generation", { generation: undefined }],
    ["another runtime's prompt", { runtime: "codex" }],
    ["no runtime", { runtime: null }],
    ["an event recorded against no seat", { nodeId: null }],
  ] as const)("%s proves nothing and never reads the ledger", (_name, over) => {
    const { ports, state } = world();
    expect(confirmResumeProvenByPrompt(ports, prompt(over as Partial<PromptEvidence>))).toBe(false);
    expect(state).toMatchObject({ status: "unproven", confirmed: [], tenureReads: 0 });
  });

  it("a handover that lands between the two reads lifts nothing: the old occupant's prompt never proves the new session", () => {
    // Whichever read comes first sees the old occupant (session-1, CURRENT); the read after it sees the new one (session-2, NEXT).
    const NEXT = "22222222-2222-4222-8222-222222222222";
    let reads = 0;
    const confirmed: string[] = [];
    const ports: ResumeProofPorts = {
      seatLookup: {
        latestSessionOfSeat: () => ({ id: reads++ === 0 ? "session-1" : "session-2" }) as ReturnType<ResumeProofPorts["seatLookup"]["latestSessionOfSeat"]>,
      },
      sessionRecords: {
        currentTenureOf: () => ({ generationUuid: reads++ === 0 ? CURRENT : NEXT }) as ReturnType<ResumeProofPorts["sessionRecords"]["currentTenureOf"]>,
        confirmResumeProven: (session) => { confirmed.push(session); return true; },
      },
    };
    expect(confirmResumeProvenByPrompt(ports, prompt())).toBe(false);
    expect(confirmed).toEqual([]);
  });

  it("an unreadable ledger proves nothing and writes nothing", () => {
    const { ports, state } = world({ ledgerThrows: true });
    expect(confirmResumeProvenByPrompt(ports, prompt())).toBe(false);
    expect(state).toMatchObject({ status: "unproven", confirmed: [], tenureReads: 1 });
  });

  it("a seat with no session writes nothing; a status other than unproven is left as it was", () => {
    const none = world({ session: null });
    expect(confirmResumeProvenByPrompt(none.ports, prompt())).toBe(false);
    expect(none.state.confirmed).toEqual([]);
    const stale = world({ status: "not_resumable" });
    expect(confirmResumeProvenByPrompt(stale.ports, prompt())).toBe(false);
    expect(stale.state.status).toBe("not_resumable");
  });
});

describe("isResumeProof", () => {
  it("is the current-generation Claude prompt and nothing else", () => {
    expect(isResumeProof(prompt(), CURRENT)).toBe(true);
    expect(isResumeProof(prompt(), PRIOR)).toBe(false);
    expect(isResumeProof(prompt(), null)).toBe(false);
    expect(isResumeProof(prompt({ generation: null }), null)).toBe(false);
    expect(isResumeProof(prompt({ rawEvent: "Stop" }), CURRENT)).toBe(false);
  });
});
