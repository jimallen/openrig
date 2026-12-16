// 39r49 L394: the help of `rig seat unrepresented` is what an operator reads before trusting its exit code. It must say an UNKNOWN seat
// (a tracker that could not answer) is never counted as unrepresented, because exit 1 means a seat has no task and exit 2 means "could not tell".
import { describe, expect, it } from "vitest";
import { seatCommand } from "../src/commands/seat.js";

function unrepresentedHelp(): string {
  const unrepresented = seatCommand().commands.find((c) => c.name() === "unrepresented");
  if (unrepresented === undefined) throw new Error("rig seat unrepresented is not registered");
  const out: string[] = [];
  unrepresented.configureOutput({ writeOut: (text) => out.push(text), writeErr: (text) => out.push(text) });
  unrepresented.outputHelp();
  return out.join("");
}

describe("rig seat unrepresented --help (39r49 L394)", () => {
  it("states that an UNKNOWN seat is never counted as unrepresented, and does not say it is", () => {
    const help = unrepresentedHelp().replace(/\s+/g, " ");
    expect(help).toContain("it is never counted as unrepresented");
    expect(help).not.toContain("it is counted as unrepresented");
  });

  it("keeps the exit-code contract: 1 for an unrepresented seat, 2 when a source could not answer", () => {
    const help = unrepresentedHelp();
    expect(help).toContain("Exit: 0 every seat represented; 1 at least one unrepresented; 2 none unrepresented but at least one unknown.");
  });
});
