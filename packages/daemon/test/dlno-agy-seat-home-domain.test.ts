// workspaces-dlno.4: pure domain unit tests for agy per-seat HOME isolation (1A BASH_ENV + 2A lazy per-cid copy-in).
// Threat line: Disabling the oc6z/dlno.1 global-hooks refusal without active symlink-free per-seat HOME isolation —
// or leaking an unguarded BASH_ENV into child test runners — lets operator hooks/permissions execute inside seats
// or corrupts child-process HOME.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGY_AUTH_SEED_REL_PATHS,
  AGY_FORBIDDEN_SHARED_CONVERSATION_FILES,
  AGY_PER_SEAT_HOME_ONBOARDING_JSON,
  AGY_PER_SEAT_HOME_ONBOARDING_REL,
  agyConversationMigrationEntries,
  agyPerSeatHomePaths,
  buildAgyPerSeatHomeEnv,
  isAgyConversationId,
  isAgyPerSeatHomeActive,
  isAgyPerSeatHomeSupported,
  matchesAgyConversationEntry,
  renderChildHomeRestoreScript,
} from "../src/domain/provider/agy/agy-seat-home.js";
import { mkTemp } from "./helpers/temp-roots.js";

describe("workspaces-dlno.4 domain/provider/agy/agy-seat-home (pure domain)", () => {
  it("gates per-seat HOME to linux only (dlno.3: macOS stu unverified, darwin retains dlno.1 fence)", () => {
    expect(isAgyPerSeatHomeSupported("linux")).toBe(true);
    expect(isAgyPerSeatHomeSupported("darwin")).toBe(false);
    expect(isAgyPerSeatHomeSupported("win32")).toBe(false);

    // Default-on on linux since dlno.5 (explicit false opts out; darwin retains dlno.1 fence).
    expect(isAgyPerSeatHomeActive({ platform: "linux", daemonHome: "/home/op" })).toBe(true);
    expect(isAgyPerSeatHomeActive({ perSeatHome: false, platform: "linux", daemonHome: "/home/op" })).toBe(false);
    expect(isAgyPerSeatHomeActive({ perSeatHome: true, platform: "darwin", daemonHome: "/Users/op" })).toBe(false);
    expect(isAgyPerSeatHomeActive({ perSeatHome: true, platform: "linux", daemonHome: "" })).toBe(false);
    expect(isAgyPerSeatHomeActive({ perSeatHome: true, platform: "linux", daemonHome: "relative/home" })).toBe(false);
    expect(isAgyPerSeatHomeActive({ perSeatHome: true, platform: "linux", daemonHome: "/home/op" })).toBe(true);
  });

  it("uses dlno.3-proven cache/onboarding.json (NOT config/config.json) and the 4 auth seed paths (dlno.7: the signed-in marker)", () => {
    expect(AGY_PER_SEAT_HOME_ONBOARDING_REL).toBe(path.join(".gemini", "antigravity-cli", "cache", "onboarding.json"));
    const parsed: unknown = JSON.parse(AGY_PER_SEAT_HOME_ONBOARDING_JSON);
    expect(parsed).toEqual({
      consumerOnboardingComplete: true,
      enterpriseOnboardingComplete: true,
      onboardingComplete: true,
    });
    expect(AGY_AUTH_SEED_REL_PATHS).toEqual([
      path.join(".gemini", "antigravity-cli", "jetski_state.pbtxt"),
      path.join(".gemini", "antigravity-cli", "installation_id"),
      path.join(".config", "antigravity", "credential-user-scope"),
      path.join(".gemini", "antigravity-unified-session"),
    ]);

    const paths = agyPerSeatHomePaths("/openrig/state/agy/impl@rig", "/openrig/state/agy/impl@rig/daemon", "/home/op");
    expect(paths.homeDir).toBe("/openrig/state/agy/impl@rig/home");
    expect(paths.xdgConfigHome).toBe("/openrig/state/agy/impl@rig/home/.config");
    expect(paths.onboardingPath).toBe("/openrig/state/agy/impl@rig/home/.gemini/antigravity-cli/cache/onboarding.json");
    expect(paths.childHomeRestoreScriptPath).toBe("/openrig/state/agy/impl@rig/daemon/restore-child-home.sh");
    expect(paths.authSeeds).toEqual([
      {
        relativePath: path.join(".gemini", "antigravity-cli", "jetski_state.pbtxt"),
        sourcePath: "/home/op/.gemini/antigravity-cli/jetski_state.pbtxt",
        targetPath: "/openrig/state/agy/impl@rig/home/.gemini/antigravity-cli/jetski_state.pbtxt",
      },
      {
        relativePath: path.join(".gemini", "antigravity-cli", "installation_id"),
        sourcePath: "/home/op/.gemini/antigravity-cli/installation_id",
        targetPath: "/openrig/state/agy/impl@rig/home/.gemini/antigravity-cli/installation_id",
      },
      {
        relativePath: path.join(".config", "antigravity", "credential-user-scope"),
        sourcePath: "/home/op/.config/antigravity/credential-user-scope",
        targetPath: "/openrig/state/agy/impl@rig/home/.config/antigravity/credential-user-scope",
      },
      {
        relativePath: path.join(".gemini", "antigravity-unified-session"),
        sourcePath: "/home/op/.gemini/antigravity-unified-session",
        targetPath: "/openrig/state/agy/impl@rig/home/.gemini/antigravity-unified-session",
      },
    ]);
  });

  it("renders restore-child-home.sh with shellQuote literals, unconditional unset BASH_ENV, and guarded HOME/XDG_CONFIG_HOME restore verified in real bash -c", () => {
    const dir = mkTemp(path.join(os.tmpdir(), "dlno-bash-env-"));
    const seatHome = path.join(dir, "seat's $HOME $(echo pwned)");
    const seatXdg = path.join(seatHome, ".config");
    const daemonHome = path.join(dir, "daemon home");
    const daemonXdg = path.join(dir, "daemon xdg");

    // 1. With daemonXdgConfigHome set: restores both HOME and XDG_CONFIG_HOME and unsets BASH_ENV.
    const scriptWithXdg = renderChildHomeRestoreScript({
      seatHome,
      seatXdgConfigHome: seatXdg,
      daemonHome,
      daemonXdgConfigHome: daemonXdg,
    });
    const scriptWithXdgPath = path.join(dir, "restore-with-xdg.sh");
    fs.writeFileSync(scriptWithXdgPath, scriptWithXdg, { mode: 0o600 });

    const outRestored = execFileSync(
      "bash",
      ["-c", 'printf "%s\\n%s\\n%s\\n" "$HOME" "${XDG_CONFIG_HOME-<unset>}" "${BASH_ENV-<unset>}"'],
      {
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          HOME: seatHome,
          XDG_CONFIG_HOME: seatXdg,
          BASH_ENV: scriptWithXdgPath,
        },
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(outRestored).toBe(`${daemonHome}\n${daemonXdg}\n<unset>\n`);

    // 2. Hermetic test runner invoking bash -c with a custom HOME=/tmp/other:
    // MUST preserve custom HOME and custom XDG_CONFIG_HOME while STILL unsetting BASH_ENV.
    const outCustom = execFileSync(
      "bash",
      ["-c", 'printf "%s\\n%s\\n%s\\n" "$HOME" "${XDG_CONFIG_HOME-<unset>}" "${BASH_ENV-<unset>}"'],
      {
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          HOME: "/tmp/other",
          XDG_CONFIG_HOME: "/tmp/other-xdg",
          BASH_ENV: scriptWithXdgPath,
        },
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(outCustom).toBe("/tmp/other\n/tmp/other-xdg\n<unset>\n");

    // 3. When daemon had no XDG_CONFIG_HOME set: unsets XDG_CONFIG_HOME when matching seatXdg.
    const scriptUnsetXdg = renderChildHomeRestoreScript({
      seatHome,
      seatXdgConfigHome: seatXdg,
      daemonHome,
    });
    const scriptUnsetXdgPath = path.join(dir, "restore-unset-xdg.sh");
    fs.writeFileSync(scriptUnsetXdgPath, scriptUnsetXdg, { mode: 0o600 });

    const outUnsetXdg = execFileSync(
      "bash",
      ["-c", 'printf "%s\\n%s\\n%s\\n" "$HOME" "${XDG_CONFIG_HOME-<unset>}" "${BASH_ENV-<unset>}"'],
      {
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          HOME: seatHome,
          XDG_CONFIG_HOME: seatXdg,
          BASH_ENV: scriptUnsetXdgPath,
        },
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(outUnsetXdg).toBe(`${daemonHome}\n<unset>\n<unset>\n`);
  });

  it("builds the exact 1A per-seat HOME env block with optional GIT_CONFIG_GLOBAL", () => {
    const base = buildAgyPerSeatHomeEnv({
      seatHome: "/openrig/state/agy/impl@rig/home",
      seatXdgConfigHome: "/openrig/state/agy/impl@rig/home/.config",
      childHomeRestoreScriptPath: "/openrig/state/agy/impl@rig/daemon/restore-child-home.sh",
      daemonHome: "/home/op",
    });
    expect(base).toEqual({
      HOME: "/openrig/state/agy/impl@rig/home",
      XDG_CONFIG_HOME: "/openrig/state/agy/impl@rig/home/.config",
      XDG_CACHE_HOME: "/home/op/.cache",
      XDG_STATE_HOME: "/home/op/.local/state",
      XDG_DATA_HOME: "/home/op/.local/share",
      HEAVY_RUN_DIR: "/home/op/.local/state/heavy-run",
      BASH_ENV: "/openrig/state/agy/impl@rig/daemon/restore-child-home.sh",
    });

    const withGit = buildAgyPerSeatHomeEnv({
      seatHome: "/openrig/state/agy/impl@rig/home",
      seatXdgConfigHome: "/openrig/state/agy/impl@rig/home/.config",
      childHomeRestoreScriptPath: "/openrig/state/agy/impl@rig/daemon/restore-child-home.sh",
      daemonHome: "/home/op",
      gitConfigGlobal: "/home/op/.gitconfig",
    });
    expect(withGit["GIT_CONFIG_GLOBAL"]).toBe("/home/op/.gitconfig");
  });

  it("validates resumeToken before constructing 2A conversation migration paths and excludes shared DB singletons", () => {
    const cid = "705349ac-40ac-46d1-a221-9edf4ef707b4";
    const ok = agyConversationMigrationEntries({
      resumeToken: cid,
      daemonHome: "/home/op",
      seatHome: "/openrig/state/agy/impl@rig/home",
    });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.plan.cid).toBe(cid);
    expect(ok.plan.sourceCliDir).toBe("/home/op/.gemini/antigravity-cli");
    expect(ok.plan.targetCliDir).toBe("/openrig/state/agy/impl@rig/home/.gemini/antigravity-cli");
    expect(ok.plan.sentinelTargetPaths).toEqual([
      `/openrig/state/agy/impl@rig/home/.gemini/antigravity-cli/conversations/${cid}.db`,
      `/openrig/state/agy/impl@rig/home/.gemini/antigravity-cli/conversations/${cid}.pb`,
    ]);
    expect(ok.plan.exactFileRelPaths).toEqual([
      `conversations/${cid}.db`,
      `conversations/${cid}.db-wal`,
      `conversations/${cid}.db-shm`,
      `conversations/${cid}.pb`,
    ]);
    expect(ok.plan.directoryRelPaths).toEqual([`brain/${cid}`]);
    expect(ok.plan.exactOrExtDirRelPaths).toEqual(["annotations", "implicit"]);
    expect(AGY_FORBIDDEN_SHARED_CONVERSATION_FILES.has("conversation_summaries.db")).toBe(true);
    expect(AGY_FORBIDDEN_SHARED_CONVERSATION_FILES.has("history.jsonl")).toBe(true);

    expect(isAgyConversationId(cid)).toBe(true);
    expect(matchesAgyConversationEntry(cid, cid)).toBe(true);
    expect(matchesAgyConversationEntry(`${cid}.pbtxt`, cid)).toBe(true);
    expect(matchesAgyConversationEntry(`${cid}.pb`, cid)).toBe(true);
    expect(matchesAgyConversationEntry(`${cid}.db-wal`, cid)).toBe(true);
    expect(matchesAgyConversationEntry(`${cid}-sibling.pbtxt`, cid)).toBe(false);
    expect(matchesAgyConversationEntry(`${cid}2.pb`, cid)).toBe(false);
    expect(matchesAgyConversationEntry(`${cid}.`, cid)).toBe(false);
    expect(matchesAgyConversationEntry(`${cid}..pb`, cid)).toBe(false);
    expect(matchesAgyConversationEntry(`${cid}.pbtxt`, "705349ac")).toBe(false);
    expect(matchesAgyConversationEntry(`${cid}.pbtxt`, ".")).toBe(false);

    for (const bad of [
      ".",
      "..",
      "a",
      "705349ac",
      "conv-123",
      `${cid}-extra`,
      "../escape",
      "cid/sub",
      "cid;rm -rf /",
      "",
      "   ",
      "bad..id",
    ]) {
      expect(isAgyConversationId(bad), bad).toBe(false);
      const rejected = agyConversationMigrationEntries({
        resumeToken: bad,
        daemonHome: "/home/op",
        seatHome: "/openrig/state/agy/impl@rig/home",
      });
      expect(rejected.ok, `expected rejection for ${JSON.stringify(bad)}`).toBe(false);
      if (!rejected.ok && bad.trim().length > 2) {
        expect(rejected.error, `error must not echo raw token ${JSON.stringify(bad)}`).not.toContain(bad);
      }
    }
  });
});
