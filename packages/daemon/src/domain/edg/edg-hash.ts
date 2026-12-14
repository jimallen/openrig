// EDG hashing (workspaces-q0ygw.1.1): one canonical JSON form, so a graph, a step's literal argv or a receipt hashes the same however
// its keys were ordered. Used for the graph hash a run is bound to, and by Phase 1's certificates.
import { createHash } from "node:crypto";

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** JSON with every object's keys sorted, no whitespace; undefined properties are omitted, as JSON.stringify omits them. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

function canonical(value: unknown): Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: a number must be finite");
    return value;
  }
  if (Array.isArray(value)) return value.map((item: unknown) => canonical(item));
  if (typeof value === "object") {
    const out: Record<string, Json> = {};
    for (const key of Object.keys(value).sort()) {
      const entry: unknown = Reflect.get(value, key);
      if (entry !== undefined) out[key] = canonical(entry);
    }
    return out;
  }
  throw new TypeError(`canonicalJson: a ${typeof value} has no JSON form`);
}

/** sha256 of the canonical JSON, lower-case hex. */
export function canonicalHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
