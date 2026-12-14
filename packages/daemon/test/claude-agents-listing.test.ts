// workspaces-l6g3 (b): the claude CLI adapter behind ClaudeSessionListing. The two background rows below are the MEASURED outputs of `claude agents --json`
// (claude 2.1.332, sparky, 2026-11-25: one from `claude --bg`, one from the `/background` slash move), verbatim except the paths. Some rows run a REAL child
// process (a fake `claude` script on a private PATH) so the environment scrub and the failure modes are seen at the process boundary, not in a mock.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeAgentsListing, claudeListingEnv, CLAUDE_LISTING_ENV_ALLOWLIST, parseClaudeAgentsJson } from "../src/adapters/claude-agents-listing.js";

const HOME = "/home/jima/.claude";
const MEASURED_BG = { pid: 2926913, id: "9aeafc28", cwd: "/tmp/b9bg/work", kind: "background", startedAt: 1795612389748, sessionId: "9aeafc28-ab5f-493f-8466-6717b3603f99", name: "reply exact word ok", status: "idle", state: "done" };
const MEASURED_SLASH = { pid: 3026235, id: "a54906a3", cwd: "/tmp/b9bg2/work", kind: "background", startedAt: 1795612562478, sessionId: "a54906a3-bcf7-4d25-838a-b10fb53a8395", name: "Ok reply", status: "idle", state: "blocked" };
const MEASURED_INTERACTIVE = { pid: 3012144, cwd: "/tmp/b9bg2/work", kind: "interactive", startedAt: 1795612518827, sessionId: "b2de7562-1bc3-413c-89b2-4240df9ae3d1", name: "work-2d", status: "idle" };

describe("parseClaudeAgentsJson", () => {
  it("keeps the measured background rows, translated to the domain's words, and ignores interactive ones", () => {
    const listed = parseClaudeAgentsJson(JSON.stringify([MEASURED_INTERACTIVE, MEASURED_SLASH, MEASURED_BG]), HOME);
    expect(listed).toEqual({ status: "ok", sessions: [
      { id: "a54906a3", sessionId: "a54906a3-bcf7-4d25-838a-b10fb53a8395", cwd: "/tmp/b9bg2/work", home: HOME },
      { id: "9aeafc28", sessionId: "9aeafc28-ab5f-493f-8466-6717b3603f99", cwd: "/tmp/b9bg/work", home: HOME },
    ] });
  });

  const FAKE_COMMAND_ID = "9aeafc28\n`claude stop a54906a3` stops the real session";
  it("an id outside the plain charset makes the whole listing unknown, and the reason says how many rows, never the id (verify-sec F2)", () => {
    for (const field of ["id", "sessionId"] as const) {
      const listed = parseClaudeAgentsJson(JSON.stringify([MEASURED_BG, { ...MEASURED_SLASH, [field]: FAKE_COMMAND_ID }]), HOME);
      expect(listed.status, field).toBe("unknown");
      const reason = (listed as { reason: string }).reason;
      expect(reason, field).toContain("1 background row");
      expect(reason, field).not.toContain("claude stop");
      expect(reason, field).not.toContain("\n");
    }
  });
  it("control: the plain ids the CLI mints, and a hostile id on an interactive row (never read), pass", () => {
    expect(parseClaudeAgentsJson(JSON.stringify([MEASURED_BG, { ...MEASURED_INTERACTIVE, id: FAKE_COMMAND_ID }]), HOME).status).toBe("ok");
  });

  it("an empty array is an empty listing (a positive: no background session)", () => {
    expect(parseClaudeAgentsJson("[]", HOME)).toEqual({ status: "ok", sessions: [] });
    expect(parseClaudeAgentsJson(JSON.stringify([MEASURED_INTERACTIVE]), HOME)).toEqual({ status: "ok", sessions: [] });
  });

  it.each([
    ["not JSON", "claude: command not found"],
    ["an object, not an array", "{\"agents\":[]}"],
    ["a row that is not an object", "[1]"],
    ["a null row", "[null]"],
    ["a background row with no id", JSON.stringify([{ ...MEASURED_SLASH, id: undefined }])],
    ["a background row with an empty id", JSON.stringify([{ ...MEASURED_SLASH, id: "" }])],
    ["a background row with a numeric sessionId", JSON.stringify([{ ...MEASURED_SLASH, sessionId: 7 }])],
    ["a background row with no cwd", JSON.stringify([{ ...MEASURED_SLASH, cwd: undefined }])],
    ["a background row with a relative cwd", JSON.stringify([{ ...MEASURED_SLASH, cwd: "work" }])],
    ["a good row beside an unusable background row", JSON.stringify([MEASURED_BG, { ...MEASURED_SLASH, cwd: "" }])],
  ])("%s is UNKNOWN, never an empty listing", (_name, stdout) => {
    expect(parseClaudeAgentsJson(stdout, HOME).status).toBe("unknown");
  });
});

describe("claudeListingEnv", () => {
  it("keeps only the allowlisted variables, pins the config home and turns autoupdate off", () => {
    const env = claudeListingEnv({
      PATH: "/usr/bin", HOME: "/home/jima", XDG_RUNTIME_DIR: "/run/user/1000", LANG: "C",
      OPENRIG_URL: "http://127.0.0.1:1", OPENRIG_DB: "/x", ANTHROPIC_API_KEY: "sk-secret", SLACK_BOT_TOKEN: "xoxb-1", CLAUDE_CONFIG_DIR: "/elsewhere", NODE_OPTIONS: "--require /x.js",
    }, "/home/jima/.claude-b");
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/jima", XDG_RUNTIME_DIR: "/run/user/1000", LANG: "C", CLAUDE_CONFIG_DIR: "/home/jima/.claude-b", DISABLE_AUTOUPDATER: "1" });
  });

  it("every allowlisted name is a plain environment variable (a census of the list itself)", () => {
    expect([...CLAUDE_LISTING_ENV_ALLOWLIST].every((name) => /^[A-Z_]+$/.test(name))).toBe(true);
    expect(CLAUDE_LISTING_ENV_ALLOWLIST).toContain("PATH");
  });
});

describe("claudeAgentsListing (a real child process)", () => {
  it("keeps error first lines and non-Error rejection text exactly", async () => {
    const listing = (rejection: unknown) => claudeAgentsListing({ binary: "claude", exec: vi.fn<NonNullable<Parameters<typeof claudeAgentsListing>[0]["exec"]>>().mockRejectedValue(rejection) });
    expect(await listing(new Error("first\nsecond")).list(HOME)).toEqual({ status: "unknown", reason: "claude agents --json failed: first" });
    expect(await listing(new Error("")).list(HOME)).toEqual({ status: "unknown", reason: "claude agents --json failed: " });
    expect(await listing("first\nsecond").list(HOME)).toEqual({ status: "unknown", reason: "claude agents --json failed: first\nsecond" });
  });
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  /** A private bin dir with a fake `claude`; returns the env the daemon would hand the adapter. */
  function fake(script: string): { dir: string; env: NodeJS.ProcessEnv } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-listing-"));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return { dir, env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, OPENRIG_URL: "http://127.0.0.1:1", ANTHROPIC_API_KEY: "sk-secret", NODE_OPTIONS: "--max-old-space-size=64" } };
  }

  it("runs `claude agents --json` (no --all), reads the measured row, and the child sees only the scrubbed environment", async () => {
    const { dir, env } = fake(`echo "$@" > "${"$"}HOME/args"; env > "${"$"}HOME/env"; cat <<'EOF'\n${JSON.stringify([MEASURED_SLASH])}\nEOF`);
    const listed = await claudeAgentsListing({ binary: "claude", env, cwd: dir }).list("/home/jima/.claude-b");
    expect(listed).toEqual({ status: "ok", sessions: [{ id: "a54906a3", sessionId: "a54906a3-bcf7-4d25-838a-b10fb53a8395", cwd: "/tmp/b9bg2/work", home: "/home/jima/.claude-b" }] });
    expect(fs.readFileSync(path.join(dir, "args"), "utf8").trim()).toBe("agents --json");
    const seen = fs.readFileSync(path.join(dir, "env"), "utf8");
    expect(seen).toContain("CLAUDE_CONFIG_DIR=/home/jima/.claude-b");
    expect(seen).toContain("DISABLE_AUTOUPDATER=1");
    for (const leaked of ["OPENRIG_URL", "ANTHROPIC_API_KEY", "sk-secret", "NODE_OPTIONS"]) expect(seen).not.toContain(leaked);
  });

  it.each([
    ["garbage on stdout", "echo not json"],
    ["a non-zero exit", "echo boom >&2; exit 3"],
    ["a binary that answers an object", "echo '{}'"],
  ])("%s is UNKNOWN with a reason", async (_name, script) => {
    const { dir, env } = fake(script);
    const listed = await claudeAgentsListing({ binary: "claude", env, cwd: dir }).list(HOME);
    expect(listed.status).toBe("unknown");
  });

  it("a missing binary is UNKNOWN, not an empty listing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-listing-")); dirs.push(dir);
    const listed = await claudeAgentsListing({ binary: "claude", env: { PATH: dir, HOME: dir }, cwd: dir }).list(HOME);
    expect(listed).toMatchObject({ status: "unknown" });
  });

  it("a hung binary is stopped at the timeout and answers UNKNOWN", async () => {
    const { dir, env } = fake("sleep 30");
    const started = Date.now();
    const listed = await claudeAgentsListing({ binary: "claude", env, cwd: dir, timeoutMs: 300 }).list(HOME);
    expect(listed.status).toBe("unknown");
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});
