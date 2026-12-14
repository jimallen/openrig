import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { boundedProbeExec } from "../src/adapters/bounded-probe-exec.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: mocks.spawn,
}));

afterEach(() => vi.resetAllMocks());

it.each([
  { code: 9, signal: null, message: "Command failed: fake-probe (exit 9)" },
  { code: null, signal: "SIGTERM" as const, message: "Command failed: fake-probe (signal SIGTERM)" },
  { code: null, signal: null, message: "Command failed: fake-probe (exit status unavailable)" },
  { code: undefined, signal: null, message: "Command failed: fake-probe (exit status unavailable)" },
  { code: { malformed: true }, signal: null, message: "Command failed: fake-probe (exit status unavailable)" },
  { code: null, signal: undefined, message: "Command failed: fake-probe (exit status unavailable)" },
  { code: null, signal: { malformed: true }, message: "Command failed: fake-probe (exit status unavailable)" },
])("reports a failed probe exit honestly: $message", async ({ code, signal, message }) => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
  });
  mocks.spawn.mockReturnValueOnce(child);
  const result = boundedProbeExec(10_000, 10, { stopGroup: () => Promise.resolve() })("fake-probe");
  child.stdout.end(); child.stderr.end();
  child.emit("exit", code, signal);
  await expect(result).rejects.toThrow(message);
  child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
});
