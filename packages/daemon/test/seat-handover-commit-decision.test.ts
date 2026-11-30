// workspaces-pocg.9.25a: the handover's commit decisions are the core's (decideHandoverCommit), taken from values with no database.
// The SQLite transition adapter only persists them; these rows drive the decider directly.
import { describe, expect, it } from "vitest";
import { decideHandoverCommit, handoverResultOf } from "../src/domain/seat-handover-persistence.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

const SUCCESSOR = mintSessionName("dev-impl@rig");
const CLAUDE_TOKEN = "0f8fad5b-d9cb-469f-a165-70867728950e";
const facts = (over: Partial<Parameters<typeof decideHandoverCommit>[0]> = {}): Parameters<typeof decideHandoverCommit>[0] => ({
  hostKind: "tmux",
  discovered: { tmuxSession: SUCCESSOR, tmuxWindow: "2", tmuxPane: "%7" },
  sourceMode: "fresh",
  runtime: "claude-code",
  launchToken: null,
  ...over,
});
const decided = (over?: Partial<Parameters<typeof decideHandoverCommit>[0]>) => {
  const result = decideHandoverCommit(facts(over));
  if (!result.ok) throw new Error(`expected a decision, got refusal: ${result.refusal}`);
  return result.decision;
};

describe("decideHandoverCommit (the core's handover decision)", () => {
  it.each([
    ["fresh", "fresh", "launched"],
    ["fork", "forked", "launched"],
    ["rebuild", "rebuilt", "launched"],
    ["discovered", null, "claimed"],
  ] as const)("source %s records continuity %s and origin %s", (sourceMode, continuity, origin) => {
    const decision = decided({ sourceMode });
    expect(decision.continuityOutcome).toBe(continuity);
    expect(decision.origin).toBe(origin);
  });

  it("on tmux the binding follows the discovered session, window and pane", () => {
    expect(decided().binding).toEqual({ attachmentType: "tmux", tmuxSession: SUCCESSOR, tmuxWindow: "2", tmuxPane: "%7" });
  });

  it("on hc the binding names the terminal the record carries, and no pane", () => {
    expect(decided({ hostKind: "hc", discovered: { tmuxSession: SUCCESSOR, tmuxPane: "t7" } }).binding)
      .toEqual({ attachmentType: "hc", tmuxSession: SUCCESSOR, terminalAddress: "t7" });
  });

  it("on hc a record with no terminal is refused with the base text", () => {
    expect(decideHandoverCommit(facts({ hostKind: "hc", discovered: { tmuxSession: SUCCESSOR, tmuxPane: null } }))).toEqual({
      ok: false,
      refusal: `The successor record for "dev-impl@rig" names no terminal, so the seat's binding cannot follow it.`,
    });
  });

  it("control: on tmux a record with no pane is not refused", () => {
    expect(decideHandoverCommit(facts({ discovered: { tmuxSession: SUCCESSOR, tmuxPane: null } })).ok).toBe(true);
  });

  it("a valid launch token is carried with its resume type; a malformed one is dropped; none is none", () => {
    expect(decided({ launchToken: { token: CLAUDE_TOKEN } }).successorToken).toEqual({ resumeType: "claude_id", token: CLAUDE_TOKEN });
    expect(decided({ launchToken: { token: "not a token" } }).successorToken).toBeNull();
    expect(decided().successorToken).toBeNull();
  });

  it("a refused successor token makes the handover partial; none makes it complete", () => {
    expect(handoverResultOf("held by dev-other@rig")).toBe("partial");
    expect(handoverResultOf(null)).toBe("complete");
  });
});
