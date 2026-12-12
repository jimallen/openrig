// workspaces-ca02.4: the one place an adapter reads the platform's errno name off a node:fs failure, without a cast.
/** The errno name (EEXIST, ENOENT, ...) on an Error node:fs threw, or undefined: an Error with no string code, or anything thrown
 *  that is not an Error, carries no errno and is never mapped to a domain answer. */
export function errnoCode(err: unknown): string | undefined {
  if (!(err instanceof Error) || !("code" in err)) return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}
