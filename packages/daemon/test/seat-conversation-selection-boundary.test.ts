import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("uses seat-owned conversation selection at startup", () => {
  const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
  const port = readFileSync(new URL("../src/domain/seat/ports.ts", import.meta.url), "utf8");
  for (const name of ["selectCodexConversation", "selectClaudeConversation", "selectPiConversation", "selectAgyConversation"]) {
    expect(port).toContain(name);
    expect(startup).toContain(`${name}(`);
  }
  expect(startup).not.toContain('currentProvenance ?? ""');
});
