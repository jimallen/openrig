/**
 * workspaces-q0ygw.1.7.3 (U7c): Declarative schema & loud validator for paired EDG cost-evaluation
 * cases (`kind: "paired"`), sibling to `eval-schema.ts` (door eval cases).
 *
 * Pure domain module — zero filesystem, zero network, zero process I/O.
 */

import path from "node:path";
import type { EvalLedgerRuntime } from "./eval-ledger.js";
import { must } from "./must.js";

export type PairedEvalArmId = "edg_off" | "edg_on";
export type PairedEvalRuntime = EvalLedgerRuntime;

export const SUPPORTED_PAIRED_RUNTIMES: readonly PairedEvalRuntime[] = ["claude-code", "codex", "pi"];
export const DEFAULT_ACCEPTANCE_TIMEOUT_MS = 60_000;
export const MAX_ACCEPTANCE_TIMEOUT_MS = 600_000;

export interface PairedAcceptanceSpec {
  /** Literal argv executed with `shell: false` by the harness after the seat returns idle. */
  readonly argv: readonly string[];
  /** Timeout in ms (positive safe integer <= 600_000; default 60_000). */
  readonly timeoutMs: number;
  /** Expected process exit code (default 0). */
  readonly expectExitCode: number;
  /** Optional relative paths that must exist in the workspace after the run. */
  readonly expectFiles: readonly string[];
}

export interface PairedEvalArmSpec {
  readonly id: PairedEvalArmId;
  /** `false` for `edg_off`, `true` for `edg_on` — the sole loadout difference between arms. */
  readonly includeEdgSkill: boolean;
}

export interface PairedEvalCase {
  readonly kind: "paired";
  readonly id: string;
  readonly name: string;
  /** Natural builder prompt (never names EDG/rig graph; arms differ only by skill loadout). */
  readonly prompt: string;
  /** Safe relative path under the eval fixture-repos root pointing to the starting repo state. */
  readonly fixtureRepo: string;
  /** Non-empty deduplicated list of runtimes in scope (`claude-code`, `codex`, `pi`). */
  readonly runtimes: readonly PairedEvalRuntime[];
  /**
   * Optional Code Mode axis (`[false]` by default when omitted; `[false, true]` runs both standard
   * and Code Mode cells for every `(case, runtime)`).
   */
  readonly codeModes?: readonly boolean[];
  /** Number of paired repetitions per runtime (positive safe integer >= 1). */
  readonly repetitions: number;
  /** Exactly two distinct arms: `edg_off` (includeEdgSkill: false) and `edg_on` (includeEdgSkill: true). */
  readonly arms: readonly [PairedEvalArmSpec, PairedEvalArmSpec];
  /** Deterministic post-run acceptance check executed by the harness (not transcript regex). */
  readonly acceptance: PairedAcceptanceSpec;
  /** Optional reporting tag (e.g. "green_chain", "halt_resume", "single_cmd", "exploratory"). */
  readonly taskKind?: string;
  /**
   * workspaces-q0ygw.1.8: what the case is for in the EDG question. A `target` is a task EDG is meant to help, where uptake
   * is the measure; a `negative_control` is one where it should not be used, so its uptake reads as specificity (0/n is the
   * wanted outcome). Absent: the report states the role as undeclared and draws no reading from it.
   */
  readonly edgRole?: PairedEdgRole;
}

export const PAIRED_EDG_ROLES = ["target", "negative_control"] as const;
export type PairedEdgRole = (typeof PAIRED_EDG_ROLES)[number];

function isPairedEdgRole(v: unknown): v is PairedEdgRole {
  return typeof v === "string" && (PAIRED_EDG_ROLES as readonly string[]).includes(v);
}

export type PairedCaseErrorCode =
  | "PAIRED_NOT_OBJECT"
  | "KIND_NOT_PAIRED"
  | "ID_MISSING"
  | "NAME_MISSING"
  | "PROMPT_MISSING"
  | "FIXTURE_REPO_MISSING"
  | "FIXTURE_REPO_UNSAFE_PATH"
  | "RUNTIMES_INVALID"
  | "RUNTIME_UNSUPPORTED"
  | "RUNTIME_DUPLICATE"
  | "CODE_MODES_INVALID"
  | "CODE_MODE_DUPLICATE"
  | "REPETITIONS_INVALID"
  | "ARMS_INVALID"
  | "ACCEPTANCE_INVALID"
  | "ACCEPTANCE_ARGV_INVALID"
  | "ACCEPTANCE_TIMEOUT_INVALID"
  | "ACCEPTANCE_EXIT_CODE_INVALID"
  | "ACCEPTANCE_FILES_INVALID"
  | "TASK_KIND_INVALID"
  | "EDG_ROLE_INVALID";

export interface PairedCaseError {
  readonly code: PairedCaseErrorCode;
  readonly message: string;
  readonly path: string;
}

export type ValidatePairedCaseResult =
  | { readonly ok: true; readonly case: PairedEvalCase }
  | { readonly ok: false; readonly errors: readonly PairedCaseError[] };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Ensures a declarative relative path cannot escape its root via absolute path, drive, control chars, backslashes, or `..`. */
export function isSafeRelativePath(value: string): boolean {
  if (value.trim().length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (value.includes("\\")) return false;
  if (path.isAbsolute(value) || value.startsWith("/")) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  const normalized = path.posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return false;
  return true;
}

/**
 * Validates a parsed paired eval-case document. Collects ALL errors (loud, complete). Pure — no I/O.
 */
export function validatePairedEvalCase(doc: unknown): ValidatePairedCaseResult {
  if (!isPlainObject(doc)) {
    return {
      ok: false,
      errors: [{ code: "PAIRED_NOT_OBJECT", message: "paired eval case must be a mapping/object", path: "" }],
    };
  }
  const errors: PairedCaseError[] = [];
  const push = (code: PairedCaseErrorCode, message: string, fieldPath: string) =>
    errors.push({ code, message, path: fieldPath });

  if (doc["kind"] !== "paired") {
    push("KIND_NOT_PAIRED", 'kind: must be "paired"', "kind");
  }
  if (typeof doc["id"] !== "string" || doc["id"].trim().length === 0) {
    push("ID_MISSING", "id: a non-empty string is required", "id");
  }
  if (typeof doc["name"] !== "string" || doc["name"].trim().length === 0) {
    push("NAME_MISSING", "name: a non-empty string is required", "name");
  }
  if (typeof doc["prompt"] !== "string" || doc["prompt"].trim().length === 0) {
    push("PROMPT_MISSING", "prompt: a non-empty natural prompt is required", "prompt");
  }

  const fixtureRepo = doc["fixtureRepo"];
  if (typeof fixtureRepo !== "string" || fixtureRepo.trim().length === 0) {
    push("FIXTURE_REPO_MISSING", "fixtureRepo: a non-empty relative path is required", "fixtureRepo");
  } else if (!isSafeRelativePath(fixtureRepo)) {
    push("FIXTURE_REPO_UNSAFE_PATH", `fixtureRepo: "${fixtureRepo}" must be a safe relative path without ".." or leading "/"`, "fixtureRepo");
  }

  const parsedRuntimes: PairedEvalRuntime[] = [];
  if (!Array.isArray(doc["runtimes"]) || doc["runtimes"].length === 0) {
    push("RUNTIMES_INVALID", `runtimes: a non-empty array of (${SUPPORTED_PAIRED_RUNTIMES.join(", ")}) is required`, "runtimes");
  } else {
    const seen: Set<string> = new Set();
    doc["runtimes"].forEach((rt, idx) => {
      if (typeof rt !== "string" || !(SUPPORTED_PAIRED_RUNTIMES as readonly string[]).includes(rt)) {
        push(
          "RUNTIME_UNSUPPORTED",
          `runtimes[${String(idx)}]: unsupported runtime ${JSON.stringify(rt)} (supported: ${SUPPORTED_PAIRED_RUNTIMES.join(", ")})`,
          `runtimes[${String(idx)}]`,
        );
        return;
      }
      if (seen.has(rt)) {
        push("RUNTIME_DUPLICATE", `runtimes[${String(idx)}]: duplicate runtime "${rt}"`, `runtimes[${String(idx)}]`);
        return;
      }
      seen.add(rt);
      parsedRuntimes.push(rt as PairedEvalRuntime);
    });
  }

  const parsedCodeModes: boolean[] = [];
  if (doc["codeModes"] === undefined) {
    parsedCodeModes.push(false);
  } else if (!Array.isArray(doc["codeModes"]) || doc["codeModes"].length === 0) {
    push("CODE_MODES_INVALID", "codeModes: must be a non-empty array of booleans ([false], [true], or [false, true])", "codeModes");
  } else {
    const seenModes: Set<boolean> = new Set();
    doc["codeModes"].forEach((cm, idx) => {
      if (typeof cm !== "boolean") {
        push(
          "CODE_MODES_INVALID",
          `codeModes[${String(idx)}]: must be a boolean (true or false), got ${JSON.stringify(cm)}`,
          `codeModes[${String(idx)}]`,
        );
        return;
      }
      if (seenModes.has(cm)) {
        push("CODE_MODE_DUPLICATE", `codeModes[${String(idx)}]: duplicate codeMode ${String(cm)}`, `codeModes[${String(idx)}]`);
        return;
      }
      seenModes.add(cm);
      parsedCodeModes.push(cm);
    });
  }

  const repetitions = doc["repetitions"];
  if (typeof repetitions !== "number" || !Number.isSafeInteger(repetitions) || repetitions < 1) {
    push("REPETITIONS_INVALID", "repetitions: must be a positive safe integer (>= 1)", "repetitions");
  }

  let offArm: PairedEvalArmSpec | null = null;
  let onArm: PairedEvalArmSpec | null = null;
  if (!Array.isArray(doc["arms"]) || doc["arms"].length !== 2) {
    push("ARMS_INVALID", 'arms: must be a 2-element array containing "edg_off" (includeEdgSkill: false) and "edg_on" (includeEdgSkill: true)', "arms");
  } else {
    for (let i = 0; i < doc["arms"].length; i++) {
      const rawArm: unknown = doc["arms"][i];
      if (!isPlainObject(rawArm)) {
        push("ARMS_INVALID", `arms[${String(i)}]: must be an object { id, includeEdgSkill }`, `arms[${String(i)}]`);
        continue;
      }
      const armId = rawArm["id"];
      const includeEdgSkill = rawArm["includeEdgSkill"];
      if (armId === "edg_off" && includeEdgSkill === false && offArm === null) {
        offArm = { id: "edg_off", includeEdgSkill: false };
      } else if (armId === "edg_on" && includeEdgSkill === true && onArm === null) {
        onArm = { id: "edg_on", includeEdgSkill: true };
      } else {
        push(
          "ARMS_INVALID",
          `arms[${String(i)}]: invalid arm (expected unique edg_off with includeEdgSkill:false and edg_on with includeEdgSkill:true)`,
          `arms[${String(i)}]`,
        );
      }
    }
    if (offArm === null || onArm === null) {
      if (!errors.some((e) => e.code === "ARMS_INVALID")) {
        push("ARMS_INVALID", "arms: must contain both edg_off and edg_on", "arms");
      }
    }
  }

  const rawAcceptance = doc["acceptance"];
  let argv: string[] = [];
  let timeoutMs = DEFAULT_ACCEPTANCE_TIMEOUT_MS;
  let expectExitCode = 0;
  const expectFiles: string[] = [];

  if (!isPlainObject(rawAcceptance)) {
    push("ACCEPTANCE_INVALID", "acceptance: a mapping { argv, timeoutMs?, expectExitCode?, expectFiles? } is required", "acceptance");
  } else {
    if (
      !Array.isArray(rawAcceptance["argv"])
      || rawAcceptance["argv"].length === 0
      || !rawAcceptance["argv"].every((a) => typeof a === "string" && a.length > 0)
    ) {
      push("ACCEPTANCE_ARGV_INVALID", "acceptance.argv: a non-empty array of non-empty strings is required", "acceptance.argv");
    } else {
      argv = (rawAcceptance["argv"] as string[]).slice();
    }

    if (rawAcceptance["timeoutMs"] !== undefined) {
      const t = rawAcceptance["timeoutMs"];
      if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 1 || t > MAX_ACCEPTANCE_TIMEOUT_MS) {
        push(
          "ACCEPTANCE_TIMEOUT_INVALID",
          `acceptance.timeoutMs: must be an integer between 1 and ${String(MAX_ACCEPTANCE_TIMEOUT_MS)}`,
          "acceptance.timeoutMs",
        );
      } else {
        timeoutMs = t;
      }
    }

    if (rawAcceptance["expectExitCode"] !== undefined) {
      const code = rawAcceptance["expectExitCode"];
      if (typeof code !== "number" || !Number.isSafeInteger(code) || code < 0 || code > 255) {
        push("ACCEPTANCE_EXIT_CODE_INVALID", "acceptance.expectExitCode: must be an integer in 0..255", "acceptance.expectExitCode");
      } else {
        expectExitCode = code;
      }
    }

    if (rawAcceptance["expectFiles"] !== undefined) {
      if (!Array.isArray(rawAcceptance["expectFiles"])) {
        push("ACCEPTANCE_FILES_INVALID", "acceptance.expectFiles: must be an array of safe relative paths", "acceptance.expectFiles");
      } else {
        rawAcceptance["expectFiles"].forEach((fp, idx) => {
          if (typeof fp !== "string" || !isSafeRelativePath(fp)) {
            push(
              "ACCEPTANCE_FILES_INVALID",
              `acceptance.expectFiles[${String(idx)}]: must be a safe relative path`,
              `acceptance.expectFiles[${String(idx)}]`,
            );
          } else {
            expectFiles.push(fp);
          }
        });
      }
    }
  }

  if (doc["taskKind"] !== undefined && (typeof doc["taskKind"] !== "string" || doc["taskKind"].trim().length === 0)) {
    push("TASK_KIND_INVALID", "taskKind: must be a non-empty string when present", "taskKind");
  }

  const edgRole = doc["edgRole"];
  if (edgRole !== undefined && !isPairedEdgRole(edgRole)) {
    push("EDG_ROLE_INVALID", `edgRole: must be one of ${PAIRED_EDG_ROLES.join(", ")} when present`, "edgRole");
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    case: {
      kind: "paired",
      id: (doc["id"] as string).trim(),
      name: (doc["name"] as string).trim(),
      prompt: doc["prompt"] as string,
      fixtureRepo: fixtureRepo as string,
      runtimes: parsedRuntimes,
      codeModes: parsedCodeModes,
      repetitions: repetitions as number,
      arms: [must(offArm), must(onArm)],
      acceptance: { argv, timeoutMs, expectExitCode, expectFiles },
      ...(typeof doc["taskKind"] === "string" ? { taskKind: doc["taskKind"].trim() } : {}),
      ...(isPairedEdgRole(edgRole) ? { edgRole } : {}),
    },
  };
}
