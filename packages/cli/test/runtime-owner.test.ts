// workspaces-pocg.12: the CLI follows the daemon's runtime vocabulary. The owner (@openrig/daemon/runtime) gains a vendor and a native runtime the CLI never spells ("gemini" / "gemini-cli", standing in
// for a future one) and the CLI's own guards and arrays follow it. Rows pin the behaviours that must stay as they were (the base passes them with the real vocabulary) and the two that now follow the owner.
import { describe, expect, it, vi } from "vitest";
import { parseSetupProviders } from "../src/commands/setup.js";
import { buildWakeCommand } from "../src/ask-wake.js";

vi.mock("@openrig/daemon/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openrig/daemon/runtime")>();
  const future = "gemini";
  return {
    ...actual,
    VENDORS: [...actual.VENDORS, future],
    isVendor: (value: unknown) => actual.isVendor(value) || value === future,
  };
});

describe("the setup --providers parser follows the owner's vendor set (workspaces-pocg.12)", () => {
  it("the real vendors and both still parse as they did", () => {
    expect(parseSetupProviders("claude")).toEqual(["claude"]);
    expect(parseSetupProviders("both")).toEqual(["claude", "codex"]);
    expect(parseSetupProviders(" Codex , claude ")).toEqual(["codex", "claude"]);
  });

  it("a vendor the owner gains is accepted with no CLI change; an unknown one is still an error naming it", () => {
    expect(parseSetupProviders("gemini")).toEqual(["gemini"]);
    const message = (value: string): string => { const parsed = parseSetupProviders(value); return "error" in parsed ? parsed.error : ""; };
    expect(message("nonesuch")).toContain("Unknown provider 'nonesuch'");
    expect(message(",")).toContain("needs claude, codex, or both");
  });
});

describe("the wake command is unchanged for each real vendor", () => {
  it("claude resumes with -p --resume, codex with exec resume", () => {
    expect(buildWakeCommand("claude", "tok", "q?")).toMatchObject({ cmd: "claude", args: ["-p", "--resume", "tok", expect.stringContaining("q?")] });
    expect(buildWakeCommand("codex", "tok", "q?")).toMatchObject({ cmd: "codex", args: ["exec", "resume", "tok", expect.stringContaining("q?")] });
  });
});
