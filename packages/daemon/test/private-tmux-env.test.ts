// workspaces-4bq: privateTmuxEnv builds the environment of a real-tmux test the product adapter drives, and
// assertPrivateTmuxEnv refuses one whose HOME, XDG_CONFIG_HOME or TMUX_TMPDIR could reach outside the test's root.
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertPrivateTmuxEnv, privateTmuxEnv, TMUX_PRIVATE_VARS } from "./helpers/private-tmux-env.js";
import { must } from "./helpers/must.js";

describe("the private tmux environment of a real-adapter test (workspaces-4bq)", () => {
  let root: string;
  let outside: string;
  const made: string[] = [];
  beforeEach(() => {
    root = realpathSync(mkdtempSync("/tmp/ptmx-"));
    outside = realpathSync(mkdtempSync("/tmp/ptmx-out-"));
  });
  afterEach(() => {
    for (const link of made.splice(0)) unlinkSync(link);
    rmdirSync(root);
    rmdirSync(outside);
  });

  it("privateTmuxEnv puts HOME and TMUX_TMPDIR at the root and XDG_CONFIG_HOME under it, keeps PATH, and sets no TMUX", () => {
    const env = privateTmuxEnv(root, { shell: "/bin/zsh" });
    expect(env).toEqual({
      PATH: process.env["PATH"], HOME: root, XDG_CONFIG_HOME: join(root, ".config"), TMUX_TMPDIR: root,
      TERM: "xterm-256color", SHELL: "/bin/zsh",
    });
    expect(TMUX_PRIVATE_VARS).toEqual(["HOME", "XDG_CONFIG_HOME", "TMUX_TMPDIR"]);
  });

  const ok = (): NodeJS.ProcessEnv => ({ HOME: root, XDG_CONFIG_HOME: join(root, ".config"), TMUX_TMPDIR: root });
  it("control: the private env passes", () => {
    expect(() => { assertPrivateTmuxEnv(ok(), root); }).not.toThrow();
  });

  it.each<[string, (env: NodeJS.ProcessEnv, root: string, outside: string) => void, RegExp]>([
    ["HOME outside the root", (e, _r, o) => { e["HOME"] = o; }, /HOME=.* outside/],
    ["XDG_CONFIG_HOME unset (tmux would fall back to an unchecked default)", (e) => { delete e["XDG_CONFIG_HOME"]; }, /XDG_CONFIG_HOME must be an absolute path/],
    ["XDG_CONFIG_HOME outside the root", (e, _r, o) => { e["XDG_CONFIG_HOME"] = join(o, ".config"); }, /XDG_CONFIG_HOME=.* outside/],
    ["TMUX_TMPDIR relative", (e) => { e["TMUX_TMPDIR"] = "x"; }, /TMUX_TMPDIR must be an absolute path/],
    ["TMUX_TMPDIR a sibling that only shares the root's prefix", (e, r) => { e["TMUX_TMPDIR"] = `${r}x`; }, /TMUX_TMPDIR=.* outside/],
    ["TMUX_TMPDIR climbing out with ..", (e, r, o) => { e["TMUX_TMPDIR"] = join(r, "..", must(o.split("/").pop())); }, /TMUX_TMPDIR=.* outside/],
    ["TMUX set (a client tied to an inherited server)", (e) => { e["TMUX"] = "/tmp/tmux-1000/default,1,0"; }, /TMUX is set/],
    ["TMUX_PANE set", (e) => { e["TMUX_PANE"] = "%1"; }, /TMUX_PANE is set/],
  ])("refuses %s", (_name, mutate, message) => {
    const env = ok();
    mutate(env, root, outside);
    expect(() => { assertPrivateTmuxEnv(env, root); }).toThrow(message);
  });

  it("refuses a variable inside the root by name that a symlink takes outside", () => {
    const link = join(root, "sock");
    symlinkSync(outside, link);
    made.push(link);
    expect(() => { assertPrivateTmuxEnv({ ...ok(), TMUX_TMPDIR: link }, root); }).toThrow(/TMUX_TMPDIR=.* resolves to .* outside/);
    expect(() => { assertPrivateTmuxEnv({ ...ok(), XDG_CONFIG_HOME: join(link, "not-yet") }, root); }, "through a missing child too")
      .toThrow(/XDG_CONFIG_HOME=.* outside/);
  });

  it("refuses a root that is not its own real path", () => {
    const link = join(outside, "root-link");
    symlinkSync(root, link);
    made.push(link);
    expect(() => { assertPrivateTmuxEnv({ HOME: link, XDG_CONFIG_HOME: join(link, ".config"), TMUX_TMPDIR: link }, link); }).toThrow(/absolute real path/);
  });

  it("privateTmuxEnv checks what it builds: a root reached through a symlink is refused, not returned", () => {
    const link = join(outside, "root-link");
    symlinkSync(root, link);
    made.push(link);
    expect(() => privateTmuxEnv(link)).toThrow(/absolute real path/);
  });

  it("a variable at an existing directory under the root passes", () => {
    const sub = join(root, "h");
    mkdirSync(sub);
    try {
      expect(() => { assertPrivateTmuxEnv({ ...ok(), HOME: sub }, root); }).not.toThrow();
    } finally { rmdirSync(sub); }
  });
});
