import { execFile } from "node:child_process";
import type { TranscriptMatch, TranscriptSearchPort } from "../domain/history-query.js";

/** Process detail stays at the edge; HistoryQuery sees only answered lines or failure. */
export type SearchExec = (cmd: string, args: string[]) => Promise<{ stdout: string; exitCode: number }>;

export const nodeSearchExec: SearchExec = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
    if (err && typeof (err as NodeJS.ErrnoException).code === "string" && (err as NodeJS.ErrnoException).code === "ENOENT") {
      resolve({ stdout: "", exitCode: 2 });
      return;
    }
    const exitCode = err ? (err as { code?: number }).code ?? 1 : 0;
    resolve({ stdout: stdout ?? "", exitCode: typeof exitCode === "number" ? exitCode : 1 });
  });
});

function answer(result: Awaited<ReturnType<SearchExec>>): TranscriptMatch {
  return result.exitCode === 0 || result.exitCode === 1
    ? { kind: "answered", lines: result.stdout.split("\n") }
    : { kind: "failed" };
}

export function searchPortFromExec(exec: SearchExec): TranscriptSearchPort {
  return {
    primary: async (pattern, path) => answer(await exec("rg", ["-i", "--no-filename", "-e", pattern, path])),
    fallback: async (pattern, files) => answer(await exec("grep", ["-E", "-i", "-h", "-e", pattern, ...files])),
  };
}

export const nodeTranscriptSearch: TranscriptSearchPort = searchPortFromExec(nodeSearchExec);
