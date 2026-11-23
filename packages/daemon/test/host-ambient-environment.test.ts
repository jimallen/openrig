import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { DEFAULT_PATH_JUDGE_IO } from "../src/domain/codex-mcp-servers.js";
import { defaultInPlaceRestartIo } from "../src/domain/seat-restart-in-place.js";
import { UNAVAILABLE_HOME_RESOLVER } from "../src/domain/codex-thread-id.js";

/**
 * workspaces-pocg.3 step 3, verify-qa's four findings, one class: the domain fell back to the daemon's own environment where it had been handed a HostEnvironment.
 * Each row gives a host whose home and temp directory are NOT the process's (HOME, TMPDIR, TMP, TEMP and CODEX_HOME are set to other places) and asks what the
 * domain answers: the host's, never the environment's.
 */
const ENV_HOME = "/env-only/home";
const ENV_TMP = "/env-only/tmpdir";

let scratch: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "host-ambient-"));
  vi.stubEnv("HOME", ENV_HOME);
  vi.stubEnv("TMPDIR", ENV_TMP);
  vi.stubEnv("TMP", `${ENV_TMP}-tmp`);
  vi.stubEnv("TEMP", `${ENV_TMP}-temp`);
  vi.stubEnv("CODEX_HOME", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  const rm = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const entry = path.join(dir, name);
      if (fs.lstatSync(entry).isDirectory()) rm(entry); else fs.unlinkSync(entry);
    }
    fs.rmdirSync(dir);
  };
  rm(scratch);
});

describe("F1: the MCP path judgement's sandbox-writable roots come from the host's temp directory, not TMPDIR, TMP or TEMP", () => {
  it("the default (no host installed) names the fixed roots only: no root read from the environment", () => {
    const roots = DEFAULT_PATH_JUDGE_IO.tempRoots();
    expect(roots).toEqual(expect.arrayContaining(["/tmp", "/var/folders"]));
    for (const fromEnv of [ENV_TMP, `${ENV_TMP}-tmp`, `${ENV_TMP}-temp`]) expect(roots).not.toContain(fromEnv);
  });
});

describe("F2: the in-place restart's credential-store read finds the shared Codex home under the host's home, not $HOME", () => {
  it("a seat config that is a link to the host's shared config is read; $HOME points elsewhere", () => {
    const hostHome = path.join(scratch, "host-home");
    fs.mkdirSync(path.join(hostHome, ".codex"), { recursive: true });
    const shared = path.join(hostHome, ".codex", "config.toml");
    fs.writeFileSync(shared, 'cli_auth_credentials_store = "keyring"\n', { mode: 0o600 });
    const seatHome = path.join(scratch, "seat-codex");
    fs.mkdirSync(seatHome, { mode: 0o700 });
    fs.symlinkSync(shared, path.join(seatHome, "config.toml"));
    const io = defaultInPlaceRestartIo(fixedHostEnvironment({ homeDir: hostHome, accountHomeDir: hostHome, tempDir: path.join(scratch, "tmp") }), UNAVAILABLE_HOME_RESOLVER);
    expect(io.readCredentialStore(seatHome)).toBe("keyring");
  });
});

describe("F3 and F4: the resolvers take the environment explicitly; the domain never reads the process's", () => {
  const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, "..", "src", "domain", file), "utf8");
  it.each(["agent-starter-resolver.ts", "provider/provider-service-impl.ts"])("%s names no process.env", (file) => {
    expect(read(file)).not.toMatch(/process\.env/);
  });
});
