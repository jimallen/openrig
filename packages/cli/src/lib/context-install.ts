import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { parseManifest } from "@openrig/daemon/context-pack-manifest";

// Slice-03 Atom 2 — mirror the daemon's per-segment ref contract at the
// local install boundary. This must run before creating the context store.
const SAFE_REF_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertSafeInstallRef(ref: string): void {
  const safe =
    ref.length > 0 &&
    ref.split("/").every(
      (segment) => segment.length > 0 && segment !== "." && segment !== ".." && SAFE_REF_SEGMENT.test(segment),
    );
  if (!safe) {
    throw new Error(
      `unsafe install ref '${ref}' — a ref must be one or more '/'-separated segments, each matching ` +
        `[A-Za-z0-9][A-Za-z0-9._-]{0,63} (no '.'/'..', no absolute path, no empty segment, no ` +
        `whitespace or injection), so packs stay inside the context store root.`,
    );
  }
}

export function assertTreeHasNoSymlinks(root: string): void {
  const stack = [root];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absPath = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Context pack directories must not contain symlinks: ${absPath}`);
      }
      if (entry.isDirectory()) stack.push(absPath);
    }
  }
}

// Slice-03 lineage repair (R2 HIGH-1): a lexically-safe path-like install ref
// can still escape the store if one of its parent namespace segments is a
// symlink (or a non-directory). Walk every ANCESTOR segment under the store root
// and reject before the copy — the FS-canonical containment the lexical ref
// check alone cannot give, mirroring the daemon compose namespace walk
// (context-pack-library-service.ts). A not-yet-created segment (ENOENT) is safe:
// cpSync will materialize it as a real directory.
export function assertDestinationNamespaceContained(targetRoot: string, installName: string): void {
  const segments = installName.split("/");
  let cursor = targetRoot;
  for (const segment of segments.slice(0, -1)) {
    cursor = join(cursor, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(
        `unsafe install ref '${installName}' — its namespace segment '${cursor}' is a symlink or non-directory, ` +
          `so the copy would escape the context store root. Remove it or install under a different --name.`,
      );
    }
  }
}

// Keep the CLI's existing copy-boundary suffix refusal for bare dotfiles such
// as `.md`, which the daemon parser accepts but the old CLI did not.
const CLI_COPY_SUFFIXES = new Set([".md", ".markdown", ".yaml", ".yml", ".txt", ".sh", ".ts", ".mjs", ".py"]);

export function validateContextPackManifestForInstall(manifestPath: string): void {
  let rawYaml: string;
  try {
    rawYaml = readFileSync(manifestPath, "utf-8");
  } catch (err) {
    throw new Error(`manifest at ${manifestPath} is not valid YAML: ${(err as Error).message}`, { cause: err });
  }
  const manifest = parseManifest(rawYaml, manifestPath);
  // The CLI has long refused a leading backslash at its local copy boundary.
  // Keep that filesystem-specific refusal while the daemon parser owns the
  // manifest schema, including atoms and profiles.
  for (const [index, file] of manifest.files.entries()) {
    if (file.path.startsWith("\\")) {
      throw new Error(`manifest at ${manifestPath} files[${String(index)}].path '${file.path}' must be a relative path inside the pack (no '..' segments, no leading '/')`);
    }
    if (!CLI_COPY_SUFFIXES.has(extname(file.path))) {
      throw new Error(`manifest at ${manifestPath} files[${String(index)}].path '${file.path}' has an unsupported suffix; allowed: ${Array.from(CLI_COPY_SUFFIXES).join(", ")}`);
    }
  }
}
