import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeHostEnvironment } from "../src/adapters/node-host-environment.js";

/** workspaces-pocg.3: the node implementation of the domain's HostEnvironment answers as node:os does and hands the terminal host's kind through. */
describe("createNodeHostEnvironment", () => {
  // The test answers the account database itself (hc-test-isolation: no test asks the real account): a fixed passwd home that is no real folder.
  const PASSWD_HOME = "/home/passwd-fixture";
  let restoreUserInfo: (() => void) | undefined;
  beforeEach(() => {
    const spy = vi.spyOn(os, "userInfo").mockReturnValue({ homedir: PASSWD_HOME } as os.UserInfo<string>);
    restoreUserInfo = () => { spy.mockRestore(); };
  });
  afterEach(() => { restoreUserInfo?.(); });

  it("answers the home and the temp directory as node:os does, and the account's home as the account database does", () => {
    const host = createNodeHostEnvironment(() => "tmux");
    expect({ home: host.homeDir(), account: host.accountHomeDir(), temp: host.tempDir() })
      .toEqual({ home: os.homedir(), account: PASSWD_HOME, temp: os.tmpdir() });
  });

  it("the account's home is the passwd home, not $HOME: a scratch HOME moves one and not the other", () => {
    const saved = process.env["HOME"];
    process.env["HOME"] = "/scratch/home";
    try {
      const host = createNodeHostEnvironment(() => "tmux");
      expect(host.homeDir()).toBe("/scratch/home");
      expect(host.accountHomeDir()).toBe(PASSWD_HOME);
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
