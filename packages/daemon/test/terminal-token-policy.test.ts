// workspaces-o9o.78: the daemon's terminal-token decision (domain/terminal-token-policy.ts), as index.ts takes it at startup.
// workspaces-lxf5 (option C, 2026-11-28): every daemon holds the terminal token, whatever it binds, because the write gate asks loopback
// writes for it too. The bind is no longer an input; the rows below replace the per-bind rows of workspaces-o9o.78 and workspaces-annq,
// whose tokenless explicit-loopback case is gone.
import { describe, expect, it } from "vitest";
import { decideTerminalToken } from "../src/domain/terminal-token-policy.js";

const TOKEN = "t-" + "0".repeat(8);
const FILE_TOKEN = "f-" + "2".repeat(8);

describe("the terminal token every daemon holds (workspaces-lxf5)", () => {
  it("with no environment token it takes the instance file's, making it when absent (once)", () => {
    let made = 0;
    const counted = () => { made++; return FILE_TOKEN; };
    expect(decideTerminalToken({ readOrCreateFile: counted })).toBe(FILE_TOKEN);
    expect(made).toBe(1);
  });

  it("the environment's token wins over the file, and the file is never made", () => {
    let made = 0;
    const counted = () => { made++; return FILE_TOKEN; };
    expect(decideTerminalToken({ envToken: TOKEN, readOrCreateFile: counted })).toBe(TOKEN);
    expect(made).toBe(0);
  });

  it("an environment token of only whitespace is no token: the file's is taken", () => {
    expect(decideTerminalToken({ envToken: "  ", readOrCreateFile: () => FILE_TOKEN })).toBe(FILE_TOKEN);
    expect(decideTerminalToken({ envToken: null, readOrCreateFile: () => FILE_TOKEN })).toBe(FILE_TOKEN);
  });

  it("the environment token is trimmed", () => {
    expect(decideTerminalToken({ envToken: ` ${TOKEN}\n`, readOrCreateFile: () => FILE_TOKEN })).toBe(TOKEN);
  });
});
