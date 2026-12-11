import { expect, it } from "vitest";
import { mockTmuxAdapterMembers } from "./helpers/test-app.js";

it("forwards shell commands through the fixture's text and Enter operations", async () => {
  const tmux = mockTmuxAdapterMembers();
  await expect(tmux.sendShellCommand("seat:0.0", "echo ready")).resolves.toEqual({ ok: true });
  expect(tmux.sendText).toHaveBeenCalledWith("seat:0.0", "echo ready");
  expect(tmux.sendKeys).toHaveBeenCalledWith("seat:0.0", ["Enter"]);
  expect(tmux.sendShellCommand).toHaveBeenCalledOnce();
});
