import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("refuses an instance home whose lexical and OS paths differ before writing either", () => {
  const root = mkdtempSync(join(tmpdir(), "i2gl-home-"));
  roots.push(root);
  expect(realpathSync.native(root)).toBe(root);
  const home = join(root, "user-home");
  const lexical = join(root, "links");
  const physical = join(root, "actual");
  mkdirSync(home);
  mkdirSync(lexical);
  mkdirSync(join(physical, "nested"), { recursive: true });
  symlinkSync(join(physical, "nested"), join(lexical, "jump"));
  chmodSync(lexical, 0o775);
  chmodSync(physical, 0o775);
  const spelled = `${lexical}/jump/..`;
  const daemon = resolve("dist/index.js");
  const result = spawnSync(process.execPath, [daemon], {
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_RUNTIME_DIR: root,
      XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".state"),
      OPENRIG_HOME: spelled, OPENRIG_PORT: "0", OPENRIG_TEST_LISTENER: "loopback",
      OPENRIG_NO_PLUGIN_FETCH: "1", OPENRIG_HOST_MEMORY_WATCH_KILL: "0", OPENRIG_NO_KERNEL: "1", OPENRIG_HC_NO_START_CORE: "1", DISABLE_AUTOUPDATER: "1" },
    encoding: "utf8", timeout: 15000, killSignal: "SIGTERM",
  });
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("lexically");
  expect(result.stderr).toContain(lexical);
  expect(result.stderr).toContain(physical);
  expect(readdirSync(lexical)).toEqual(["jump"]);
  expect(readdirSync(physical)).toEqual(["nested"]);
  expect(statSync(lexical).mode & 0o777).toBe(0o775);
  expect(statSync(physical).mode & 0o777).toBe(0o775);
}, 30000);

it("the public CLI refuses an ambiguous home without creating cache, lock, or instance files", () => {
  const root = mkdtempSync(join(tmpdir(), "i2gl-cli-"));
  roots.push(root);
  expect(realpathSync.native(root)).toBe(root);
  const userHome = join(root, "user-home");
  const lexical = join(root, "links");
  const physical = join(root, "actual");
  mkdirSync(userHome);
  mkdirSync(lexical);
  mkdirSync(join(physical, "nested"), { recursive: true });
  symlinkSync(join(physical, "nested"), join(lexical, "jump"));
  chmodSync(lexical, 0o775);
  chmodSync(physical, 0o775);
  const cli = resolve("../cli/dist/bin-wrapper.js");
  const result = spawnSync(process.execPath, [cli, "daemon", "start", "--port", "0", "--no-kernel"], {
    env: { PATH: "/usr/bin:/bin", HOME: userHome, XDG_RUNTIME_DIR: root,
      XDG_CONFIG_HOME: join(userHome, ".config"), XDG_STATE_HOME: join(userHome, ".state"),
      OPENRIG_HOME: `${lexical}/jump/..`, OPENRIG_URL: "http://127.0.0.1:1",
      OPENRIG_NO_PLUGIN_FETCH: "1", OPENRIG_HOST_MEMORY_WATCH_KILL: "0", OPENRIG_NO_KERNEL: "1", OPENRIG_HC_NO_START_CORE: "1", DISABLE_AUTOUPDATER: "1" },
    encoding: "utf8", timeout: 15000, killSignal: "SIGTERM",
  });
  expect(result.status, result.stderr).not.toBe(0);
  expect(readdirSync(lexical)).toEqual(["jump"]);
  expect(readdirSync(physical)).toEqual(["nested"]);
  const output = result.stderr + result.stdout;
  expect(output).toContain("lexically");
  expect(output).toContain(lexical);
  expect(output).toContain(physical);
  expect(statSync(lexical).mode & 0o777).toBe(0o775);
  expect(statSync(physical).mode & 0o777).toBe(0o775);
}, 30000);

it.each(["database", "transcripts"] as const)("refuses an ambiguous %s before initializing a safe home", (kind) => {
  const root = mkdtempSync(join(tmpdir(), "i2gl-other-"));
  roots.push(root);
  expect(realpathSync.native(root)).toBe(root);
  const userHome = join(root, "user-home");
  const openrigHome = join(root, "openrig-home");
  const lexical = join(root, "links");
  const physical = join(root, "actual");
  mkdirSync(userHome);
  mkdirSync(openrigHome);
  mkdirSync(lexical);
  mkdirSync(join(physical, "nested"), { recursive: true });
  symlinkSync(join(physical, "nested"), join(lexical, "jump"));
  const spelling = `${lexical}/jump/..`;
  const result = spawnSync(process.execPath, [resolve("dist/index.js")], {
    env: { PATH: "/usr/bin:/bin", HOME: userHome, XDG_RUNTIME_DIR: root,
      XDG_CONFIG_HOME: join(userHome, ".config"), XDG_STATE_HOME: join(userHome, ".state"),
      OPENRIG_HOME: openrigHome, OPENRIG_PORT: "0", OPENRIG_TEST_LISTENER: "loopback",
      OPENRIG_NO_PLUGIN_FETCH: "1", OPENRIG_HOST_MEMORY_WATCH_KILL: "0", OPENRIG_NO_KERNEL: "1", OPENRIG_HC_NO_START_CORE: "1", DISABLE_AUTOUPDATER: "1",
      ...(kind === "database" ? { OPENRIG_DB: `${spelling}/openrig.sqlite` } : { OPENRIG_TRANSCRIPTS_PATH: spelling }) },
    encoding: "utf8", timeout: 15000, killSignal: "SIGTERM",
  });
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(`Configured ${kind} folder`);
  expect(result.stderr).toContain(lexical);
  expect(result.stderr).toContain(physical);
  expect(readdirSync(openrigHome)).toEqual([]);
  expect(readdirSync(lexical)).toEqual(["jump"]);
  expect(readdirSync(physical)).toEqual(["nested"]);
}, 30000);
