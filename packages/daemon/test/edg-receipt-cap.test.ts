// workspaces-q0ygw.1.2 (EDG U2): the receipt packet never exceeds max_output_bytes, keeps its priorities, and always shows every argv.
import { describe, expect, it } from "vitest";
import { EdgRunner, type RunnerResult } from "../src/domain/edg/ports.js";
import { firstBytes } from "../src/domain/edg/edg-receipt-cap.js";
import { FakeExecutor, FakeSeatGuard, FakeWorkingDirectory, MemoryStore, SequenceIds, SteppingClock, type Scripted } from "./helpers/edg-fakes.js";

async function packetOf(graph: Record<string, unknown>, script: Record<string, Scripted>): Promise<string> {
  const clock = new SteppingClock();
  const result: RunnerResult = await new EdgRunner({ executor: new FakeExecutor(script, clock), store: new MemoryStore(), workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(),
    clock, ids: new SequenceIds() }).run(graph);
  if (result.kind !== "finished") throw new Error("refused");
  return result.packet;
}
const bytes = (text: string): number => new TextEncoder().encode(text).length;

describe("EDG receipt packet", () => {
  it("never exceeds the budget, even with a huge failing output, and keeps status, resume, table and argv ahead of tails", async () => {
    const huge = "x".repeat(200_000) + "\nLAST LINE OF STDERR";
    const graph = { version: 1, limits: { max_output_bytes: 1_024 }, nodes: [
      { id: "a", kind: "exec", argv: ["make", "all"] },
      { id: "b", kind: "exec", depends_on: ["a"], argv: ["rig", "queue", "handoff", "q1"] },
    ] };
    const packet = await packetOf(graph, { "make all": { outcome: { kind: "exited", code: 2 }, stderr: huge } });
    expect(bytes(packet)).toBeLessThanOrEqual(1_024);
    expect(packet).toContain("halted: guard miss at b");
    expect(packet).toContain("resume: rig graph resume g1 --from a");
    expect(packet).toContain("a: exit 2");
    expect(packet).toContain('argv b: ["rig","queue","handoff","q1"]');
    expect(packet).toContain("LAST LINE OF STDERR");  // the tail is the END of the output
  });

  it("a 32-step graph at the minimum budget is cut hard at the budget, never over", async () => {
    const nodes = Array.from({ length: 32 }, (_, i) => ({ id: `s${String(i)}`, kind: "exec", argv: ["echo", "x".repeat(200)], ...(i > 0 ? { depends_on: [`s${String(i - 1)}`] } : {}) }));
    const packet = await packetOf({ version: 1, limits: { max_nodes: 32, max_output_bytes: 1_024 }, nodes }, {});
    expect(bytes(packet)).toBeLessThanOrEqual(1_024);
    expect(packet.startsWith("graph g1 attempt 1: complete")).toBe(true);
  });

  it("a status line longer than the budget is cut, not dropped (an ambiguity over 32 long ids)", async () => {
    const nodes = Array.from({ length: 32 }, (_, i) => ({ id: `${"x".repeat(60)}${String(i).padStart(2, "0")}`, kind: "exec", argv: ["true"] }));
    const packet = await packetOf({ version: 1, limits: { max_nodes: 32, max_output_bytes: 1_024 }, nodes }, {});
    expect(bytes(packet)).toBeLessThanOrEqual(1_024);
    expect(packet.startsWith("graph g1 attempt 1: halted: ambiguous: ")).toBe(true);
  });

  it("firstBytes ends on a character boundary and never exceeds the bound", () => {
    expect(firstBytes("abc", 10)).toBe("abc");
    expect(firstBytes("aéb", 2)).toBe("a");
    for (let n = 0; n <= 9; n++) expect(bytes(firstBytes("a€😀é", n)), String(n)).toBeLessThanOrEqual(n);
  });
});
