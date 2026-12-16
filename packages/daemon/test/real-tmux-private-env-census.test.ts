// workspaces-4bq: every real-tmux test whose server the product TmuxAdapter starts, through `/bin/sh -c <command>` or its
// argv path `execFile(argv[0], argv.slice(1))` (either way its new-session carries no -f, and no census reads the command),
// builds its tmux environment with privateTmuxEnv. That helper checks HOME, XDG_CONFIG_HOME and TMUX_TMPDIR are inside the
// test's own root before returning, so before any tmux starts. A text instrument over each file's text.
//  Population: every tracked test file in the repo's test trees that constructs a real TmuxAdapter (`new TmuxAdapter(`) whose exec is
//  `/bin/sh -c` or the argv path, run with an `env:` (isRealAdapterTest). The list, REAL_ADAPTER_TESTS, is shared with the tmux census
//  and exact: a new file fails both until it is listed and pinned.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isRealAdapterTest, REAL_ADAPTER_TESTS } from "./helpers/private-tmux-env.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Every tracked test file in the repo's test trees that drives a real TmuxAdapter, repo-relative. */
function realAdapterFiles(): string[] {
  const r = spawnSync("git", ["-C", REPO_ROOT, "ls-files", "-z", "--", "packages", "test"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return r.stdout.split("\0").filter((f) => /\.(ts|mjs|js)$/.test(f) && /(^test\/|^packages\/[^/]+\/test\/)/.test(f))
    .filter((f) => isRealAdapterTest(fs.readFileSync(path.join(REPO_ROOT, f), "utf8")));
}

describe("a real-tmux test the product adapter drives keeps HOME, XDG_CONFIG_HOME and TMUX_TMPDIR private (workspaces-4bq)", () => {
  it("the population is exactly the listed files", () => {
    expect(realAdapterFiles().sort()).toEqual(Object.keys(REAL_ADAPTER_TESTS).sort());
  });

  it.each(Object.entries(REAL_ADAPTER_TESTS))("%s builds each tmux env with privateTmuxEnv before any adapter or tmux call", (file, describes) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
    expect(text, "imports the helper").toContain('from "./helpers/private-tmux-env.js"');
    expect(text.match(/privateTmuxEnv\(/g)?.length ?? 0, "one env per describe that starts a server").toBe(describes);
    expect(text, "no env is written by hand: TMUX_TMPDIR is set only by the helper").not.toMatch(/TMUX_TMPDIR\s*:/);
    // Every adapter and every tmux call the file makes comes after an env built by the helper.
    const firstEnv = text.indexOf("privateTmuxEnv(");
    const firstUse = Math.min(...[text.indexOf("new TmuxAdapter("), text.search(/\btmux\("/)].filter((i) => i >= 0));
    expect(firstEnv, "privateTmuxEnv is called").toBeGreaterThanOrEqual(0);
    expect(firstEnv, "before the first adapter or tmux call").toBeLessThan(firstUse);
  });
});
