// A ChildProcess stand-in carrying only the members the code under test reads (pid, unref, ...),
// or an EventEmitter with ChildProcess fields laid over it. Both overlap ChildProcess, so no
// double assertion is needed.
import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";

export type ChildProcessStub =
  | Partial<ChildProcess>
  | (EventEmitter & Partial<Omit<ChildProcess, keyof EventEmitter>>);

export function stubChildProcess(stubs: ChildProcessStub): ChildProcess {
  return stubs as ChildProcess;
}
