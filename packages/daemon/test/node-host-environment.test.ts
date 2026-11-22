import os from "node:os";
import { describe, expect, it } from "vitest";
import { createNodeHostEnvironment } from "../src/adapters/node-host-environment.js";

/** workspaces-pocg.3: the node implementation of the domain's HostEnvironment answers as node:os does and hands the terminal host's kind through. */
describe("createNodeHostEnvironment", () => {
  it("answers the home, the account's home and the temp directory as node:os does", () => {
    const host = createNodeHostEnvironment(() => "tmux");
    expect({ home: host.homeDir(), account: host.accountHomeDir(), temp: host.tempDir() })
      .toEqual({ home: os.homedir(), account: os.userInfo().homedir, temp: os.tmpdir() });
  });

  it("the account's home is the passwd home, not $HOME: a scratch HOME moves one and not the other", () => {
    const saved = process.env["HOME"];
    process.env["HOME"] = "/scratch/home";
    try {
      const host = createNodeHostEnvironment(() => "tmux");
      expect(host.homeDir()).toBe("/scratch/home");
      expect(host.accountHomeDir()).toBe(os.userInfo().homedir);
    } finally {
      if (saved === undefined) delete process.env["HOME"]; else process.env["HOME"] = saved;
    }
  });

  it("reads the terminal host's kind at each call, not once", () => {
    let kind: "tmux" | "hc" = "tmux";
    const host = createNodeHostEnvironment(() => kind);
    expect(host.hostKind()).toBe("tmux");
    kind = "hc";
    expect(host.hostKind()).toBe("hc");
  });
});
