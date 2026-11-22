/**
 * Running a shell command line, as the domain needs it: hand over a command string, get its output. The domain declares this; an adapter
 * runs it (the daemon wires the real one at startup). `timeoutMs` bounds a read that must not outlive its caller.
 */
export interface ShellExecOptions { timeoutMs?: number }

export type ShellExec = (cmd: string, options?: ShellExecOptions) => Promise<string>;
