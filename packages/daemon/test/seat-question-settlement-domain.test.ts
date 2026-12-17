import { describe, expect, it, vi } from "vitest";
import { planQuestionSettlement, questionKeyOf } from "../src/domain/seat-question-policy.js";
import { must } from "./helpers/must.js";

const input = { questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] };
const other = { questions: [{ question: "Other?", options: [{ label: "No" }] }] };
const key = must(questionKeyOf(input));
const row = (id: string, state: "waiting" | "held" | "answered_auto", toolInput: unknown = input) => ({ id, state, toolInput });
const plan = (event: string, subtype: string | null, questionKey: string | null, rows: ReturnType<typeof row>[], asksFromCode = () => false) =>
  planQuestionSettlement({ rawEvent: event, rawSubtype: subtype, questionKey, open: () => rows, asksFromCode });

describe("seat question settlement domain policy", () => {
  it("holds all waiting duplicate matches and does not settle held or auto-answered matches", () => {
    const result = plan("PostToolUse", "AskUserQuestion", key, [row("a", "waiting"), row("b", "waiting"), row("c", "answered_auto"), row("d", "held"), row("other", "waiting", other)]);
    expect(result).toEqual([
      { id: "a", from: "waiting", to: "held", note: "ambiguous: an AskUserQuestion end matched 4 identical open questions; none is answered by it" },
      { id: "b", from: "waiting", to: "held", note: "ambiguous: an AskUserQuestion end matched 4 identical open questions; none is answered by it" },
    ]);
  });
  it("holds a pair of identical open questions", () => {
    expect(plan("PostToolUse", "AskUserQuestion", key, [row("a", "waiting"), row("b", "waiting")])).toEqual([
      { id: "a", from: "waiting", to: "held", note: "ambiguous: an AskUserQuestion end matched 2 identical open questions; none is answered by it" },
      { id: "b", from: "waiting", to: "held", note: "ambiguous: an AskUserQuestion end matched 2 identical open questions; none is answered by it" },
    ]);
  });
  it("settles a unique matching answer, confirms an auto answer, and ignores a nonmatching question", () => {
    expect(plan("PostToolUseFailure", "AskUserQuestion", key, [row("a", "held"), row("b", "waiting", other)])).toEqual([{ id: "a", from: "held", to: "answered_human" }]);
    expect(plan("PostToolUse", "AskUserQuestion", key, [row("a", "answered_auto")])).toEqual([{ id: "a", from: "answered_auto", to: "confirmed_auto" }]);
    expect(plan("PostToolUse", "AskUserQuestion", key, [row("b", "waiting", other)])).toEqual([]);
  });
  it("preserves legacy keyless ends and turn-ending code mode behavior", () => {
    const rows = [row("a", "waiting"), row("b", "answered_auto")];
    expect(plan("PostToolUse", "AskUserQuestion", null, rows)).toEqual([{ id: "a", from: "waiting", to: "answered_human" }, { id: "b", from: "answered_auto", to: "confirmed_auto" }]);
    expect(plan("Stop", null, null, rows, () => true)).toEqual([]);
    expect(plan("SessionEnd", null, null, rows, () => true)).toEqual([{ id: "a", from: "waiting", to: "abandoned" }, { id: "b", from: "answered_auto", to: "confirmed_auto" }]);
    const asksFromCode = vi.fn(() => false);
    expect(plan("Notification", null, null, rows, asksFromCode)).toEqual([]);
    expect(asksFromCode).not.toHaveBeenCalled();
    const open = vi.fn(() => rows);
    expect(planQuestionSettlement({ rawEvent: "Notification", rawSubtype: null, questionKey: null, open, asksFromCode })).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });
});
