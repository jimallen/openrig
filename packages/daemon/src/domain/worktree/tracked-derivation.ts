// workspaces-5k4o4: when an ignored file whose name looks secret is known to hold nothing but committed content: it is a byte copy of a
// tracked file (or of an earlier version of it) under that file's own name, or a compiler's product of one. Bounded context: seat worktree placement, beside the removal rule that asks it.
// A name alone never decides: a product must have the name of a compiled tracked source AND bytes of its type. Whatever fits neither
// form is not derived, and the removal rule keeps the tree for it. The sources are the tree's own and, for a file in a Swift package's .build
// folder, those its dependencies' checkouts have committed (swift-package-checkout.ts, workspaces-z95ks). PURE: an adapter reads the bytes.

/** One ignored file and the tracked file it was derived from. */
export interface TrackedDerivation {
  readonly file: string;
  readonly source: string;
}

/** The compiler products recognised, as clang, gcc and Swift write them. Every kind but two starts with a magic word. */
export type BuildProductKind = "object" | "dependencies" | "diagnostics" | "swift-dependencies" | "swift-constants" | "swift-module" | "index-record" | "index-unit";

export interface BuildProductName {
  readonly kind: BuildProductKind;
  /** Whether a tracked file's basename is a source this product's name fits. */
  readonly fits: (sourceBase: string) => boolean;
}

/** What follows the source's name in each kind. An index file has a base-36 hash after the extension. */
const PRODUCT_NAMES: readonly (readonly [RegExp, BuildProductKind])[] = [
  [/^(.+)\.o$/, "object"],
  [/^(.+)\.d$/, "dependencies"],
  [/^(.+)\.dia$/, "diagnostics"],
  [/^(.+)\.swiftdeps$/, "swift-dependencies"],
  [/^(.+)\.swiftconstvalues$/, "swift-constants"],
  [/^(.+)~partial\.swiftmodule$/, "swift-module"],
  [/^(.+\.swift)-[0-9A-Z]{1,13}$/, "index-record"],
  [/^(.+)\.o-[0-9A-Z]{1,13}$/, "index-unit"],
];
const COMPILED_SOURCE = /^(.+)\.(?:swift|c|cc|cpp|cxx|m|mm|s)$/i;
/** The names a source file shares with a credential store. Every other secret pattern (.env, key files, a secrets folder) stays a secret. */
const SOURCE_LIKE_NAME = /^(?:credentials|token)/i;

/** What build product `relPath` is by its name, or null. The name starts with that of a compiled source, with or without its extension. */
export function buildProductName(relPath: string): BuildProductName | null {
  const parts = relPath.split("/");
  const base = parts.pop() ?? "";
  if (parts.some((part) => part.toLowerCase() === "secrets") || !SOURCE_LIKE_NAME.test(base)) return null;
  for (const [pattern, kind] of PRODUCT_NAMES) {
    const made = pattern.exec(base)?.[1];
    if (made === undefined) continue;
    return { kind, fits: (sourceBase) => {
      const stem = COMPILED_SOURCE.exec(sourceBase)?.[1];
      return stem !== undefined && (made === stem || made === sourceBase);
    } };
  }
  return null;
}

/** The first four bytes of each kind that has a magic word, in hex: for an object, ELF, and Mach-O in both word sizes and byte orders. */
const MAGIC: Readonly<Record<Exclude<BuildProductKind, "dependencies" | "swift-constants">, readonly string[]>> = {
  object: ["7f454c46", "feedface", "feedfacf", "cefaedfe", "cffaedfe"],
  diagnostics: ["44494147"], // DIAG
  "swift-dependencies": ["44455053"], // DEPS
  "swift-module": ["e29ca80e"], // SWIFTMODULE_SIGNATURE in the compiler's ModuleFormat.h
  "index-record": ["49445852"], // IDXR
  "index-unit": ["49445855"], // IDXU
};

/** Whether the bytes are those of this kind of product of the source `sourceBase`. */
export function isBuildProductOf(kind: BuildProductKind, bytes: Buffer, sourceBase: string): boolean {
  // This file lists constant values, so only the empty list is known to hold none.
  if (kind === "swift-constants") return bytes.toString("utf8").trim() === "[]";
  if (kind !== "dependencies") return MAGIC[kind].includes(bytes.subarray(0, 4).toString("hex"));
  // `target : prerequisite ...`: the source must be a prerequisite, by its whole basename.
  return bytes.toString("utf8").replace(/\\\r?\n/g, " ").split(/\r?\n/).some((rule) => {
    const colon = /:(?=\s)/.exec(rule);
    return colon !== null && rule.slice(colon.index + 1).split(/\s+/).some((word) => word.slice(word.lastIndexOf("/") + 1) === sourceBase);
  });
}
