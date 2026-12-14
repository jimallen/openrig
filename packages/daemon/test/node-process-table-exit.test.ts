import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { readProcessTable } from "../src/adapters/node-process-table.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: mocks.spawn,
}));

afterEach(() => vi.resetAllMocks());

it.each([
  { code: 7, signal: null, message: "ps -A exited 7" },
  { code: null, signal: "SIGKILL" as const, message: "ps -A was killed (SIGKILL)" },
  { code: null, signal: null, message: "ps -A ended without a reported exit status or signal" },
  { code: undefined, signal: null, message: "ps -A ended without a reported exit status or signal" },
  { code: { malformed: true }, signal: null, message: "ps -A ended without a reported exit status or signal" },
  { code: null, signal: undefined, message: "ps -A ended without a reported exit status or signal" },
  { code: null, signal: { malformed: true }, message: "ps -A ended without a reported exit status or signal" },
])("reports a failed process-table close honestly: $message", async ({ code, signal, message }) => {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
  });
  mocks.spawn.mockReturnValueOnce(child);
  const result = readProcessTable(["-A"]);
  child.emit("close", code, signal);
  await expect(result).rejects.toThrow(message);
  child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
});
