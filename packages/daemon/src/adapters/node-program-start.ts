// workspaces-ca02.6: a failed spawn, mapped once into the domain's words (domain/program-start.ts).
import type { ProgramStartFailure, ProgramStartFailureKind } from "../domain/program-start.js";
import { errnoCode } from "./node-errno.js";

/** ENOENT is `not_installed`; any other errno, an Error with no code, or a non-Error is `could_not_start`. */
export function programStartFailureKindOf(err: unknown): ProgramStartFailureKind {
  return errnoCode(err) === "ENOENT" ? "not_installed" : "could_not_start";
}

/** The kind, and the errno name for the message (the failure's own message when it carries none). */
export function programStartFailureOf(err: unknown): ProgramStartFailure {
  return { kind: programStartFailureKindOf(err), detail: errnoCode(err) ?? (err instanceof Error ? err.message : String(err)) };
}
