import { validateSafePath } from "./path-safety.js";
import type { StartupBlock, StartupFile, StartupAction } from "./startup-block.js";

// -- Constants --

const VALID_DELIVERY_HINTS = new Set(["auto", "guidance_merge", "skill_install", "send_text"]);
const VALID_ACTION_TYPES = new Set(["slash_command", "send_text", "startup_proof"]);
const VALID_PHASES = new Set(["after_files", "after_ready"]);
const VALID_APPLIES_ON = new Set(["fresh_start", "restore"]);

// -- Validation --

/**
 * Validate a startup file entry.
 * @param raw - parsed file object
 * @param index - position in files array
 * @param prefix - error message prefix
 * @returns array of error strings
 */
function formatFieldValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}

function formatInvalidAppliesOn(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value === null) return "null";
  return "unsupported value";
}

export function validateStartupFile(raw: Record<string, unknown>, index: number, prefix: string): string[] {
  const errors: string[] = [];
  // Slice-03 V3: startup artifacts are files only. Context packs are composed
  // by `rig context` and delivered only through dedicated delivery verbs.
  const kind = (raw["kind"] as string | undefined) ?? "file";
  if (kind === "context_pack") {
    errors.push(`${prefix}files[${String(index)}]: compose context packs with 'rig context compose' and use a dedicated delivery verb; startup context-pack entries are not supported`);
    return errors;
  }
  if (kind !== "file") errors.push(`${prefix}files[${String(index)}].kind: must be file (got "${kind}")`);
  if (raw["orientation"] !== undefined && raw["orientation"] !== "role") {
    errors.push(`${prefix}files[${String(index)}].orientation: must be role`);
  }
  const pathErr = validateSafePath(raw["path"] as string, `${prefix}files[${String(index)}].path`);
  if (pathErr) errors.push(pathErr);
  if (raw["delivery_hint"] !== undefined && !VALID_DELIVERY_HINTS.has(raw["delivery_hint"] as string)) {
    errors.push(`${prefix}files[${String(index)}].delivery_hint: must be one of ${[...VALID_DELIVERY_HINTS].join(", ")} (got "${formatFieldValue(raw["delivery_hint"])}")`);
  }
  if (raw["applies_on"] !== undefined) {
    if (!Array.isArray(raw["applies_on"])) {
      errors.push(`${prefix}files[${String(index)}].applies_on: must be an array`);
    } else {
      for (const v of raw["applies_on"]) {
        if (!VALID_APPLIES_ON.has(v as string)) {
          errors.push(`${prefix}files[${String(index)}].applies_on: invalid value "${formatInvalidAppliesOn(v)}"; must be one of ${[...VALID_APPLIES_ON].join(", ")}`);
        }
      }
    }
  }
  return errors;
}

/**
 * Validate a startup action entry.
 * @param raw - parsed action object
 * @param index - position in actions array
 * @param prefix - error message prefix
 * @returns array of error strings
 */
export function validateStartupAction(rawInput: unknown, index: number, prefix: string): string[] {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return [`${prefix}actions[${String(index)}]: must be an object`];
  }
  const raw = rawInput as Record<string, unknown>;
  const errors: string[] = [];
  const type = raw["type"] as string;
  if (type === "shell") {
    errors.push(`${prefix}actions[${String(index)}].type: "shell" startup actions are not supported in v1; use "slash_command" or "send_text"`);
  } else if (!VALID_ACTION_TYPES.has(type)) {
    errors.push(`${prefix}actions[${String(index)}].type: must be one of ${[...VALID_ACTION_TYPES].join(", ")} (got "${type}")`);
  }
  if (!raw["value"] || typeof raw["value"] !== "string") {
    errors.push(`${prefix}actions[${String(index)}].value: must be a non-empty string`);
  }
  if (type === "startup_proof") {
    if (raw["value"] !== "authenticated" && raw["value"] !== "none") {
      errors.push(`${prefix}actions[${String(index)}].value: startup_proof must select authenticated or none`);
    }
    if (raw["idempotent"] !== true) {
      errors.push(`${prefix}actions[${String(index)}].idempotent: startup_proof selection must be true`);
    }
  }
  if (raw["phase"] !== undefined && !VALID_PHASES.has(raw["phase"] as string)) {
    errors.push(`${prefix}actions[${String(index)}].phase: must be one of ${[...VALID_PHASES].join(", ")} (got "${formatFieldValue(raw["phase"])}")`);
  }
  if (raw["idempotent"] === undefined || raw["idempotent"] === null) {
    errors.push(`${prefix}actions[${String(index)}].idempotent: required field`);
  } else if (typeof raw["idempotent"] !== "boolean") {
    errors.push(`${prefix}actions[${String(index)}].idempotent: must be a boolean`);
  }
  if (raw["applies_on"] !== undefined) {
    if (!Array.isArray(raw["applies_on"])) {
      errors.push(`${prefix}actions[${String(index)}].applies_on: must be an array`);
    } else {
      for (const v of raw["applies_on"]) {
        if (!VALID_APPLIES_ON.has(v as string)) {
          errors.push(`${prefix}actions[${String(index)}].applies_on: invalid value "${formatInvalidAppliesOn(v)}"; must be one of ${[...VALID_APPLIES_ON].join(", ")}`);
        }
      }
    }
  }
  // Restore-safety: non-idempotent actions must not apply on restore
  // This covers both explicit idempotent=false AND missing idempotent with default applies_on
  if (raw["idempotent"] === false || raw["idempotent"] === undefined) {
    const appliesOn = Array.isArray(raw["applies_on"]) ? raw["applies_on"] as string[] : ["fresh_start", "restore"];
    if (appliesOn.includes("restore")) {
      errors.push(`${prefix}actions[${String(index)}]: non-idempotent action must not apply on restore`);
    }
  }
  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a startup block (files + actions).
 * @param raw - parsed startup object
 * @param prefix - error message prefix
 * @returns array of error strings
 */
export function validateStartupBlock(raw: unknown, prefix: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object") return [`${prefix}: must be an object`];
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const rawFiles = obj["files"];
  if (rawFiles !== undefined) {
    if (!Array.isArray(rawFiles)) {
      errors.push(`${prefix}.files: must be an array`);
    } else {
      for (let i = 0; i < rawFiles.length; i++) {
        const entry: unknown = rawFiles[i];
        if (!isRecord(entry)) {
          errors.push(`${prefix}.files[${String(i)}]: must be an object`);
        } else {
          errors.push(...validateStartupFile(entry, i, `${prefix}.`));
        }
      }
    }
  }
  const rawActions = obj["actions"];
  if (rawActions !== undefined) {
    if (!Array.isArray(rawActions)) {
      errors.push(`${prefix}.actions: must be an array`);
    } else {
      for (let i = 0; i < rawActions.length; i++) {
        const entry: unknown = rawActions[i];
        if (!isRecord(entry)) {
          errors.push(`${prefix}.actions[${String(i)}]: must be an object`);
        } else {
          errors.push(...validateStartupAction(entry, i, `${prefix}.`));
        }
      }
    }
  }
  return errors;
}

// -- Normalization --

/**
 * Normalize a startup block into the canonical typed shape with defaults.
 * @param raw - parsed startup object
 * @returns normalized StartupBlock
 */
export function normalizeStartupBlock(raw: unknown): StartupBlock {
  if (!raw || typeof raw !== "object") return { files: [], actions: [] };
  const obj = raw as Record<string, unknown>;

  const files: StartupFile[] = Array.isArray(obj["files"])
    ? (obj["files"] as Record<string, unknown>[]).map((f) => ({
          kind: "file" as const,
          path: f["path"] as string,
          ...(f["orientation"] === "role" ? { orientation: "role" as const } : {}),
          deliveryHint: (f["delivery_hint"] as StartupFile["deliveryHint"] | undefined) ?? "auto",
          required: f["required"] !== false,
          appliesOn: Array.isArray(f["applies_on"])
            ? (f["applies_on"] as StartupFile["appliesOn"])
            : ["fresh_start", "restore"],
        }))
    : [];

  const actions: StartupAction[] = Array.isArray(obj["actions"])
    ? (obj["actions"] as Record<string, unknown>[]).map((a) => ({
        type: a["type"] as StartupAction["type"],
        value: a["value"] as string,
        phase: (a["phase"] as StartupAction["phase"] | undefined) ?? "after_files",
        appliesOn: Array.isArray(a["applies_on"])
          ? (a["applies_on"] as StartupAction["appliesOn"])
          : ["fresh_start", "restore"],
        idempotent: a["idempotent"] as boolean,
      }))
    : [];

  return { files, actions };
}
