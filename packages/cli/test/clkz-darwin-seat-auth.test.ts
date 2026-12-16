import { afterEach, expect, it, vi } from "vitest";
import { must } from "./helpers/must.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawnSync: spawn,
}));

const tuple = { local: { address: "127.0.0.1", port: 40000 }, peer: { address: "127.0.0.1", port: 7433 } };
// Real macOS `/usr/sbin/lsof -nP -iTCP@127.0.0.1:7433 -sTCP:ESTABLISHED -Fpun` shape:
// lsof always emits `f<fd>` file-descriptor headers before every `n` socket line.
const output = "p10\nu1000\nf20\nn127.0.0.1:7433->127.0.0.1:40000\np11\nu1000\nf3\nn127.0.0.1:40000->127.0.0.1:7433\n";
const realPlatform = must(Object.getOwnPropertyDescriptor(process, "platform"), "process.platform descriptor");
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  vi.unstubAllEnvs();
  vi.resetModules();
  spawn.mockReset();
});

it("characterizes that lsof warnings refuse ownership even with matching fields", async () => {
  const { checkedLsofOutput, connectionOwnership } = await import("../src/adapters/connection-ownership.js");
  const inspection = { platform: "darwin", uid: () => 1000, readTable: () => "", inspectDarwin: () => checkedLsofOutput({ status: 0, stdout: output, stderr: "lsof: WARNING: cannot stat a non-target filesystem\n" }) };
  expect(connectionOwnership({ ...inspection, inspectDarwin: () => output }).ownedByCurrentUser(tuple)).toBe(true);
  expect(connectionOwnership(inspection).ownedByCurrentUser(tuple)).toBe(false);
});

it("does not claim ownership from an incomplete or timed-out inspection", async () => {
  const { checkedLsofOutput, connectionOwnership } = await import("../src/adapters/connection-ownership.js");
  const fixture = { platform: "darwin", uid: () => 1000, readTable: () => "" };
  const noRow = connectionOwnership({ ...fixture, inspectDarwin: () => "" });
  const timedOut = connectionOwnership({ ...fixture, inspectDarwin: () => checkedLsofOutput({ status: null, stdout: output, stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }) });
  expect(noRow.ownedByCurrentUser(tuple)).toBe(false);
  expect(timedOut.ownedByCurrentUser(tuple)).toBe(false);
});

it("can prove an owned peer when a seat PATH cannot resolve lsof but the macOS system binary can", async () => {
  Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
  vi.stubEnv("PATH", "/seat-without-lsof");
  spawn.mockImplementation((command: string) => command === "/usr/sbin/lsof"
    ? { status: 0, stdout: output.replaceAll("u1000", `u${String(must(process.getuid, "process.getuid")())}`), stderr: "" }
    : { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) });
  const { localConnectionOwnership } = await import("../src/adapters/connection-ownership.js");
  expect(localConnectionOwnership.ownedByCurrentUser(tuple)).toBe(true);
  expect(spawn.mock.calls.some(([command]) => command === "/usr/sbin/lsof")).toBe(true);
});

it("never falls back to a PATH executable when the macOS system lsof is missing", async () => {
  Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" });
  spawn.mockImplementation((command: string) => command === "/usr/sbin/lsof"
    ? { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) }
    : { status: 0, stdout: output.replaceAll("u1000", `u${String(must(process.getuid, "process.getuid")())}`), stderr: "" });
  const { localConnectionOwnership } = await import("../src/adapters/connection-ownership.js");
  expect(localConnectionOwnership.ownedByCurrentUser(tuple)).toBe(false);
  expect(spawn.mock.calls.map((call: unknown[]) => call[0])).toEqual(["/usr/sbin/lsof"]);
});
