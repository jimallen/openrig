// workspaces-q0ygw.3.3 (EDG P3d): shared bounded EDG spec input helpers (1 MiB cap) used by both
// `rig graph` and `rig queue handoff --on-receipt`. Enforces INV-CLI-STDIN-NO-CLASH and local
// `validateContinuationGraph` (INV-CONT-RIG-ACTION-ONLY) before any daemon HTTP call.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { validateContinuationGraph, type EdgRefusal } from "@openrig/daemon/edg";

/** Maximum bytes accepted for an EDG graph or continuation spec via file or stdin (1 MiB; CoS Q2 ruling). */
export const GRAPH_INPUT_MAX_BYTES: number = 1024 * 1024;

export function readBoundedFile(filePath: string, maxBytes: number): string {
  const fd = openSync(filePath, constants.O_RDONLY);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`graph input "${filePath}" is not a regular file`);
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`graph input exceeds ${String(maxBytes)} byte limit`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function readBoundedStdin(maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        process.stdin.destroy();
        reject(new Error(`graph input exceeds ${String(maxBytes)} byte limit`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    };
    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
  });
}

export type OnReceiptLoadResult =
  | { readonly ok: true; readonly wire: unknown }
  | {
      readonly ok: false;
      readonly code: "stdin_clash" | "invalid_input" | "parse_error" | "invalid_continuation";
      readonly message: string;
      readonly refusals?: readonly EdgRefusal[];
    };

/**
 * Load and locally validate a `--on-receipt <path | ->` continuation EDG before contacting the daemon.
 * Refuses stdin clash with `--body -` or `--body-file -`, enforces the 1 MiB byte cap, parses YAML/JSON,
 * and validates strictly via `validateContinuationGraph` (`rig_action`-only; refuses `kind: "exec"`).
 */
export async function loadOnReceiptContinuationWire(opts: {
  readonly onReceipt: string;
  readonly body?: string | undefined;
  readonly bodyFile?: string | undefined;
  readonly readStdin?: (() => Promise<string>) | undefined;
  readonly readFile?: ((filePath: string) => string) | undefined;
}): Promise<OnReceiptLoadResult> {
  const fromStdin = opts.onReceipt === "-";
  if (fromStdin && (opts.body === "-" || opts.bodyFile === "-")) {
    return {
      ok: false,
      code: "stdin_clash",
      message: "cannot combine --on-receipt - with --body - or --body-file - (both read stdin); pass one of them via a file path",
    };
  }
  let text: string;
  try {
    text = fromStdin
      ? await (opts.readStdin ? opts.readStdin() : readBoundedStdin(GRAPH_INPUT_MAX_BYTES))
      : (opts.readFile ? opts.readFile(opts.onReceipt) : readBoundedFile(opts.onReceipt, GRAPH_INPUT_MAX_BYTES));
  } catch (err) {
    return { ok: false, code: "invalid_input", message: err instanceof Error ? err.message : String(err) };
  }
  if (Buffer.byteLength(text, "utf8") > GRAPH_INPUT_MAX_BYTES) {
    return {
      ok: false,
      code: "invalid_input",
      message: `continuation spec exceeds ${String(GRAPH_INPUT_MAX_BYTES)} byte limit`,
    };
  }
  let wire: unknown;
  try {
    wire = parseYaml(text, { schema: "core" });
  } catch (err) {
    return {
      ok: false,
      code: "parse_error",
      message: `continuation YAML/JSON parse error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const checked = validateContinuationGraph(wire);
  if (!checked.ok) {
    const summary = checked.refusals.map((r) => `${r.at}: ${r.message} [${r.code}]`).join("; ");
    return {
      ok: false,
      code: "invalid_continuation",
      message: `invalid --on-receipt continuation graph: ${summary}`,
      refusals: checked.refusals,
    };
  }
  return { ok: true, wire };
}
