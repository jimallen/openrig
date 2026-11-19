// workspaces-tyh: the seat Bash guard refuses every hook-running git subcommand unless the command disables git hooks
// with `-c core.hooksPath=/dev/null`. A global git hook on this host has side effects OUTSIDE the repo: on 2026-11-19 a
// review worktree add without the override ran the global post-checkout hook, which pulled an unrelated repo and
// reinstalled Claude plugins. The rule rides the shared path of rig-body-guard.cjs (the Claude PreToolUse hook and the
// Pi tool_call extension). The protected set and the config/alias rules are the CoS's 2026-11-19 ruling; the DENY rows
// below include each bypass verify-sec found at the first attempt.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, "..", "assets", "plugins", "openrig-core");
const require = createRequire(import.meta.url);
const guard = require(join(pluginRoot, "hooks", "scripts", "rig-body-guard.cjs")) as {
  check: (command: unknown) => { block: boolean; violations: Array<{ kind: string; command: string | null }>; reason: string };
  hookDecision: (raw: string) => { output: { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | null; note: string | null };
};

interface Row { cmd: string; note: string }

/** Every row must be refused with kind "git-hooks". */
const DENY: Row[] = [
  // --- each protected verb, no override (F1) ---
  { note: "the incident shape: worktree add", cmd: "git worktree add ../.rig-worktrees/wt abc123" },
  { note: "clone", cmd: "git clone https://github.com/x/y.git" },
  { note: "checkout", cmd: "git checkout main" },
  { note: "checkout -b", cmd: "git checkout -b feature" },
  { note: "switch", cmd: "git switch main" },
  { note: "pull", cmd: "git pull" },
  { note: "merge", cmd: "git merge feature" },
  { note: "rebase", cmd: "git rebase main" },
  { note: "commit", cmd: "git commit -m 'x'" },
  { note: "am", cmd: "git am patch.mbox" },
  { note: "cherry-pick", cmd: "git cherry-pick abc123" },
  { note: "revert", cmd: "git revert abc123" },
  { note: "push", cmd: "git push origin main" },
  { note: "submodule update", cmd: "git submodule update --init" },
  // --- wrappers / quoting / path / list context (F1, within reason) ---
  { note: "quoted git name", cmd: "'git' worktree add wt" },
  { note: "path-prefixed git", cmd: "/usr/bin/git clone url" },
  { note: "behind env", cmd: "env git switch main" },
  { note: "behind sudo", cmd: "sudo git clone url" },
  { note: "behind nohup", cmd: "nohup git rebase main" },
  { note: "second command of a list", cmd: "cd /repo && git merge feature" },
  // --- final-effective config (F2): a later -c core.hooksPath wins ---
  { note: "a later -c core.hooksPath points elsewhere (last wins)", cmd: "git -c core.hooksPath=/dev/null -c core.hooksPath=/tmp/hooks checkout main" },
  { note: "hooksPath set elsewhere only", cmd: "git -c core.hooksPath=/tmp/hooks worktree add wt" },
  { note: "a -c that is not core.hooksPath", cmd: "git -c user.name=x checkout main" },
  // --- --config-env on a protected command (F2/F3): value from an env var, unverifiable ---
  { note: "--config-env (two-token) on a protected command", cmd: "git --config-env core.hooksPath=HP checkout main" },
  { note: "--config-env= even alongside a /dev/null -c", cmd: "git -c core.hooksPath=/dev/null --config-env=core.hooksPath=HP checkout main" },
  // --- inline alias (F3): -c alias.X redirecting to a hook subcommand ---
  { note: "inline alias to checkout", cmd: "git -c alias.sw=checkout sw next" },
  { note: "inline alias to worktree add", cmd: "git -c 'alias.wta=worktree add' wta wt" },
  { note: "any -c alias.* on a protected command", cmd: "git -c alias.foo=status -c core.hooksPath=/dev/null checkout main" },
  // verify-sec round 2: a `!`shell inline alias invoked as the subcommand
  { note: "a !shell inline alias", cmd: "git -c 'alias.run=!git checkout main' run" },
  // verify-sec round 2: git config injected via the environment (GIT_CONFIG_PARAMETERS / the GIT_CONFIG_COUNT family)
  { note: "GIT_CONFIG_PARAMETERS defines an alias", cmd: "GIT_CONFIG_PARAMETERS=\"'alias.sw'='checkout'\" git sw main" },
  { note: "GIT_CONFIG_COUNT family defines an alias", cmd: "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.sw GIT_CONFIG_VALUE_0=checkout git sw main" },
  { note: "GIT_CONFIG_PARAMETERS behind env", cmd: "env GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/tmp/h'\" git checkout main" },
  // CoS ruling: config injection is refused on ANY git command, protected or not
  { note: "-c alias.* on a non-protected command", cmd: "git -c alias.lg=log lg" },
  { note: "--config-env on a non-protected command", cmd: "git --config-env=core.hooksPath=HP status" },
  { note: "GIT_CONFIG_PARAMETERS on a non-protected command", cmd: "GIT_CONFIG_PARAMETERS=\"'x.y'='z'\" git status" },
  // verify-sec attempt-3 / Jim "refuse computed values": a config injection whose VALUE is computed ($(...), backtick,
  // variable) is expanded by the shell before git, so it is refused too — not dropped as unreadable.
  { note: "computed GIT_CONFIG_PARAMETERS value", cmd: "GIT_CONFIG_PARAMETERS=\"$(printf \"'alias.run'='checkout'\")\" git run main" },
  { note: "computed GIT_CONFIG_COUNT family value", cmd: "GIT_CONFIG_COUNT=\"$(printf 1)\" GIT_CONFIG_KEY_0=\"$(printf alias.run)\" GIT_CONFIG_VALUE_0=\"$(printf checkout)\" git run main" },
  { note: "variable GIT_CONFIG_PARAMETERS value", cmd: "GIT_CONFIG_PARAMETERS=$P git run main" },
  { note: "computed -c value ($())", cmd: "git -c \"alias.run=$(printf checkout)\" run main" },
  { note: "backtick -c value", cmd: "git -c \"alias.x=`printf checkout`\" run main" },
  { note: "variable -c value", cmd: "git -c \"core.hooksPath=$HP\" checkout main" },
  // these uniquely exercise the computed--c branch: a whole-value computed -c on a NON-protected command, which reads
  // as no parseable pair, so ONLY "refuse a computed -c" catches it (not the alias./hooksPath checks).
  { note: "whole-value variable -c on a non-protected command", cmd: "git -c \"$GITCFG\" status" },
  { note: "whole-value computed -c on a non-protected command", cmd: "git -c \"$(cat cfg)\" worktree list" },
  // verify-sec 2026-11-19: bash's append form GIT_CONFIG_*+=... reaches git as the same GIT_CONFIG_* env.
  { note: "bash += GIT_CONFIG_PARAMETERS assignment", cmd: "GIT_CONFIG_PARAMETERS+=\"'alias.run'='checkout'\" git run main" },
];

/** Every row must be allowed. */
const ALLOW: Row[] = [
  // override present (F2): the FINAL core.hooksPath is /dev/null
  { note: "override: worktree add", cmd: "git -c core.hooksPath=/dev/null worktree add ../.rig-worktrees/wt abc123" },
  { note: "override: clone", cmd: "git -c core.hooksPath=/dev/null clone https://github.com/x/y.git" },
  { note: "override: checkout", cmd: "git -c core.hooksPath=/dev/null checkout main" },
  { note: "override: switch", cmd: "git -c core.hooksPath=/dev/null switch main" },
  { note: "override: commit (a CoS merge-commit form)", cmd: "git -c core.hooksPath=/dev/null commit -m 'x'" },
  { note: "override: merge (a CoS merge form)", cmd: "git -c core.hooksPath=/dev/null merge feature" },
  { note: "override: cherry-pick (a CoS merge form)", cmd: "git -c core.hooksPath=/dev/null cherry-pick abc123" },
  { note: "override: submodule update", cmd: "git -c core.hooksPath=/dev/null submodule update --init" },
  { note: "override, double-quoted pair", cmd: 'git -c "core.hooksPath=/dev/null" checkout main' },
  { note: "override, case-insensitive config name", cmd: "git -c CORE.hooksPath=/dev/null clone url" },
  { note: "override wins as the LAST core.hooksPath", cmd: "git -c core.hooksPath=/tmp/h -c core.hooksPath=/dev/null checkout main" },
  { note: "override with another global option", cmd: "git -c core.hooksPath=/dev/null -C /repo worktree add wt" },
  { note: "override behind sudo", cmd: "sudo git -c core.hooksPath=/dev/null clone url" },
  // non-hook subcommands run no hook
  { note: "git status", cmd: "git status" },
  { note: "git worktree list", cmd: "git worktree list" },
  { note: "git worktree remove", cmd: "git worktree remove wt" },
  { note: "git submodule status (not update)", cmd: "git submodule status" },
  { note: "git add", cmd: "git add -A" },
  { note: "git log", cmd: "git log --oneline -5" },
  { note: "git fetch (no checkout)", cmd: "git fetch origin" },
  // only mentioned as text, not run
  { note: "echo mentions the verb", cmd: "echo git worktree add wt" },
  { note: "grep for the verb", cmd: "grep -r 'git clone' ." },
];

/** 12 nested `bash -c` wrappers: deeper than the parser's MAX_DEPTH (8), so check() hits its parse-error fallback. */
function deeplyNested(inner: string): string {
  let s = inner;
  for (let k = 0; k < 12; k++) s = `bash -c ${JSON.stringify(s)}`;
  return s;
}

describe("workspaces-tyh: the guard refuses every hook-running git subcommand without -c core.hooksPath=/dev/null", () => {
  it.each(DENY.map((r) => [r.note, r] as const))("refuses: %s", (_note, row) => {
    const verdict = guard.check(row.cmd);
    expect(verdict.block, row.cmd).toBe(true);
    expect(verdict.violations[0]?.kind, row.cmd).toBe("git-hooks");
  });

  it.each(ALLOW.map((r) => [r.note, r] as const))("allows: %s", (_note, row) => {
    expect(guard.check(row.cmd), row.cmd).toMatchObject({ block: false });
  });

  it("F4 parse-error fallback: a deeply nested wrapper around a protected git verb is refused outright, with NO textual-/dev/null credit (CoS 2026-11-19)", () => {
    for (const inner of [
      "git checkout main",
      "git checkout main # core.hooksPath=/dev/null",                       // a textual /dev/null in a comment is not the effective config
      "git -c core.hooksPath=/dev/null -c core.hooksPath=/tmp/hooks checkout main", // a later -c wins; unparseable so we cannot tell
      "git -c core.hooksPath=/dev/null checkout main",                      // even a genuine override: when unparseable, fail closed
    ]) {
      const v = guard.check(deeplyNested(inner));
      expect(v.block, inner).toBe(true);
      expect(v.violations[0]?.kind, inner).toBe("git-hooks");
    }
  });

  it("the refusal says nothing ran and names the -c core.hooksPath=/dev/null fix", () => {
    const reason = guard.check("git worktree add wt").reason;
    expect(reason).toContain("BLOCKED this command before it ran. Nothing was executed.");
    expect(reason).toMatch(/core\.hooksPath=\/dev\/null/);
    expect(reason).toMatch(/hook/i);
  });

  it("the PreToolUse hook denies a bare protected command and allows the overridden form", () => {
    const deny = guard.hookDecision(JSON.stringify({ tool_name: "Bash", tool_input: { command: "git switch main" } }));
    expect(deny.output?.hookSpecificOutput?.permissionDecision).toBe("deny");
    const allow = guard.hookDecision(JSON.stringify({ tool_name: "Bash", tool_input: { command: "git -c core.hooksPath=/dev/null switch main" } }));
    expect(allow.output).toBeNull();
  });
});
