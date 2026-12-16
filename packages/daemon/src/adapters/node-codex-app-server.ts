// workspaces-pocg.3 step 4: the node implementation of the domain's CodexAppServerConversation (domain/provider/codex/codex-app-server-conversation.ts): `codex <args>` in its own process group
// with piped stdin/stdout, JSON lines both ways, bounded in time and output, and its group stopped (stdin EOF, TERM, KILL) before the answer returns.
import { spawn } from "node:child_process";
import type {
  AppServerEnd, AppServerRequest, AppServerResponse, AppServerScript, CodexAppServerConversation,
} from "../domain/provider/codex/codex-app-server-conversation.js";
import { programStartFailureKindOf } from "./node-program-start.js";

const isRecord = (value: unknown): value is CodexMessageRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function converse<T>(request: AppServerRequest, script: AppServerScript<T>): Promise<T> {
  let child: ReturnType<typeof spawn>;
  try {
    // Its own process group, so cleanup reaches the reader's descendants and nothing else.
    child = spawn("codex", [...request.args], { cwd: request.cwd, env: request.inheritEnvironment ? { ...process.env, ...request.env } : request.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  } catch (error) {
    return script.onEnd({ kind: "spawn_failed", cause: programStartFailureKindOf(error), message: firstLine(error) });
  }
  const answer = await listen(child, request, script);
  await stopGroup(child, request.graceMs);
  return answer;
}

function listen<T>(child: ReturnType<typeof spawn>, request: AppServerRequest, script: AppServerScript<T>): Promise<T> {
  return new Promise((resolve) => {
    let buffered = "";
    let received = 0;
    let settled = false;
    const finish = (answer: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(answer);
    };
    // The script hears of the end once: a later event (more output after the bound, an exit after a deadline) is not passed on.
    const end = (reason: AppServerEnd) => { if (!settled) finish(script.onEnd(reason)); };
    const deadline = setTimeout(() => { end({ kind: "deadline" }); }, request.deadlineMs);
    const send = (message: CodexMessageRecord) => {
      if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.on("error", (error: NodeJS.ErrnoException) => { end({ kind: "spawn_failed", cause: programStartFailureKindOf(error), message: firstLine(error) }); });
    child.on("exit", (code, signal) => { end({ kind: "exited", code, signal }); });
    child.stdin?.on("error", () => { end({ kind: "input_closed" }); });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      received += Buffer.byteLength(chunk);
      if (received > request.maxOutputBytes) { end({ kind: "output_too_large" }); return; }
      buffered += chunk;
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        let message: unknown;
        try { message = JSON.parse(line); } catch { continue; }
        // Only responses to our own requests: notifications and server requests carry a method.
        if (!isRecord(message) || typeof message.id !== "number" || "method" in message) continue;
        const answer = script.onResponse(message as AppServerResponse, send);
        if (answer !== undefined) { finish(answer); return; }
      }
    });
    script.start(send);
  });
}

/** stdin EOF first; then TERM, then KILL, to the reader's own process group while any member remains. */
export async function stopGroup(child: ReturnType<typeof spawn>, graceMs: number): Promise<void> {
  child.stdin?.end();
  const pid = child.pid;
  if (pid === undefined) return;
  const reaped: Promise<void> = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => { resolve(); });
  });
  for (const signal of [null, "SIGTERM", "SIGKILL"] as const) {
    if (signal) {
      try { process.kill(-pid, signal); } catch { break; }
    }
    if (await groupGone(pid, graceMs)) break;
  }
  // A dead reader leaves its group before Node reaps it; wait, bounded, for the reap too.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([reaped, new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })]);
  clearTimeout(timer);
}

async function groupGone(pid: number, withinMs: number): Promise<boolean> {
  const until = performance.now() + withinMs;
  for (;;) {
    try { process.kill(-pid, 0); } catch { return true; }
    if (performance.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const firstLine = (error: unknown): string => {
  const message = String(error instanceof Error ? error.message : error);
  const newline = message.indexOf("\n");
  return newline === -1 ? message : message.slice(0, newline);
};

export function createNodeCodexAppServer(): CodexAppServerConversation {
  return { converse };
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type CodexMessageRecord = Record<string, unknown> & Partial<Record<"id", unknown>>;
