// workspaces-g46dl: on stu, ps sat in macOS uninterruptible sleep (U state), where SIGKILL is deferred, so readProcessTable's kill never produced a
// close event and the read never settled. Two such reads held both ProcessTableScanGate slots and every later process-table read waited forever.
// A fake ps child stands in for the wedged one: its kill() is accepted and nothing else happens, exactly what a U-state ps does.
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNodeProcessTable, readProcessTable } from "../src/adapters/node-process-table.js";
import { PROCESS_TABLE_TIMEOUT_MS } from "../src/domain/process-table.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: mocks.spawn,
}));

interface FakePs { readonly child: ChildProcess & { stdout: PassThrough; stderr: PassThrough }; readonly kills: string[] }
const made: FakePs[] = [];
/** A ps child. wedged: kill() changes nothing (U state). Otherwise kill() closes it with the signal, as a killable ps does. */
function fakePs(wedged: boolean): FakePs {
  const kills: string[] = [];
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: (signal?: NodeJS.Signals | number) => {
      kills.push(String(signal));
      if (!wedged) setImmediate(() => child.emit("close", null, signal));
      return true;
    },
  });
  const fake = { child, kills };
  made.push(fake);
  return fake;
}
/** Settles of a promise, read without awaiting it. */
function track(p: Promise<string>): { state: () => "pending" | "resolved" | Error } {
  let state: "pending" | "resolved" | Error = "pending";
  p.then(() => { state = "resolved"; }, (err: unknown) => { state = err instanceof Error ? err : new Error(String(err)); });
  return { state: () => state };
}
/** The most a wedged read may take past its quiet bound before it gives up (the bead: "the bound plus a short grace"). */
const GRACE_CEILING_MS = 5_000;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  // Reap every child the test made, so no state outlives the test.
  for (const { child } of made.splice(0)) { child.emit("close", null, "SIGKILL"); child.stdout.destroy(); child.stderr.destroy(); }
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("rejects a read whose ps never exits after SIGKILL, within the bound plus a short grace", async () => {
  const wedged = fakePs(true);
  mocks.spawn.mockReturnValueOnce(wedged.child);
  const read = track(readProcessTable(["-A"], { timeoutMs: 1_000 }));
  await vi.advanceTimersByTimeAsync(1_000 + GRACE_CEILING_MS);
  expect(wedged.kills).toEqual(["SIGKILL"]);
  const outcome = read.state();
  expect(outcome).toBeInstanceOf(Error);
  expect(String(outcome)).toMatch(/SIGKILL/);
});

it("fails fast, starting no new ps, while an earlier timed-out ps is still unreaped; reads start again once it is reaped", async () => {
  const wedged = fakePs(true);
  mocks.spawn.mockReturnValueOnce(wedged.child);
  const first = track(readProcessTable(["-A"], { timeoutMs: 1_000 }));
  await vi.advanceTimersByTimeAsync(1_000 + GRACE_CEILING_MS);
  expect(first.state()).toBeInstanceOf(Error);
  const second = track(readProcessTable(["-A"], { timeoutMs: 1_000 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(String(second.state())).toMatch(/unreaped|wedged/);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  wedged.child.emit("close", null, "SIGKILL");
  const good = fakePs(false);
  mocks.spawn.mockReturnValueOnce(good.child);
  const third = readProcessTable(["-A"], { timeoutMs: 1_000 });
  good.child.stdout.write("PID\n1\n");
  await vi.advanceTimersByTimeAsync(0);
  good.child.emit("close", 0, null);
  await expect(third).resolves.toBe("PID\n1\n");
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
});

it("frees both scan-gate slots: after two wedged scans, a later read of a third kind settles instead of waiting forever", async () => {
  const a = fakePs(true);
  const b = fakePs(true);
  mocks.spawn.mockReturnValueOnce(a.child).mockReturnValueOnce(b.child);
  const table = createNodeProcessTable();
  const lineage = track(table.listLineage().then(() => ""));
  const starts = track(table.listStartTimes().then(() => ""));
  await vi.advanceTimersByTimeAsync(PROCESS_TABLE_TIMEOUT_MS + GRACE_CEILING_MS);
  expect(lineage.state()).toBeInstanceOf(Error);
  expect(starts.state()).toBeInstanceOf(Error);
  const later = track(table.listMemoryWatch().then(() => ""));
  await vi.advanceTimersByTimeAsync(PROCESS_TABLE_TIMEOUT_MS + GRACE_CEILING_MS);
  expect(later.state()).toBeInstanceOf(Error);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
});

it("a killable ps still reports its signal, and leaves nothing unreaped behind it", async () => {
  const killable = fakePs(false);
  mocks.spawn.mockReturnValueOnce(killable.child);
  const read = track(readProcessTable(["-A"], { timeoutMs: 1_000 }));
  await vi.advanceTimersByTimeAsync(1_000 + GRACE_CEILING_MS);
  expect(String(read.state())).toMatch(/ps -A was killed \(SIGKILL\)/);
  const good = fakePs(false);
  mocks.spawn.mockReturnValueOnce(good.child);
  const next = readProcessTable(["-A"], { timeoutMs: 1_000 });
  await vi.advanceTimersByTimeAsync(0);
  good.child.emit("close", 0, null);
  await expect(next).resolves.toBe("");
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
});

it("a read stopped for printing too much, whose ps then never exits, is held as unreaped too: the next read fails fast", async () => {
  const wedged = fakePs(true);
  mocks.spawn.mockReturnValueOnce(wedged.child);
  const big = track(readProcessTable(["-A"], { timeoutMs: 60_000, maxBytes: 4 }));
  wedged.child.stdout.write("12345");
  await vi.advanceTimersByTimeAsync(0);
  expect(String(big.state())).toMatch(/4/);
  expect(wedged.kills).toEqual(["SIGKILL"]);
  await vi.advanceTimersByTimeAsync(GRACE_CEILING_MS);
  const next = track(readProcessTable(["-A"], { timeoutMs: 1_000 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(String(next.state())).toMatch(/unreaped|wedged/);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
});
