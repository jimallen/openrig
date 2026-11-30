import { execFile } from "node:child_process";
import path from "node:path";
import type { WorktreeProcess } from "../domain/worktree-sweep.js";

/** Details are read without signalling a process. The cwd reader independently limits records to this uid. */
export async function processDetails(): Promise<Map<number, Omit<WorktreeProcess, "cwd">>> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,lstart=,comm="], {
      encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
    }, (err, output) => err ? reject(new Error(err.message, { cause: err })) : resolve(output));
  });
  const result = new Map<number, Omit<WorktreeProcess, "cwd">>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/.exec(line);
    if (m) result.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), startedAt: m[3]!, command: path.basename(m[4]!) });
  }
  return result;
}
