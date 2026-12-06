// OPR.0.4.8.3 — built-in policy reference materializer (guard-sealed plan v2
// eea3c778). Projects the packaged built-in policies to the stable inspection
// path $OPENRIG_HOME/reference/policies/builtin/ so operators can read (and
// copy-to-customize) them without spelunking the install tree.
//
// Contract (guard ruling):
//   - EXACTLY the known five built-ins — locked|standard|open|yolo|auto — are ever
//     materialized; stranger files in the bundled dir are never copied.
//   - Copies are byte-identical, mode 0444 read-only INSPECTION copies. The
//     mode is a copy-to-customize affordance, not a security boundary; it is
//     reconciled on BOTH the refresh and content-skip paths, and it never
//     applies to user-custom copies (this module only writes the four stable
//     names under targetDir).
//   - Best-effort: a missing bundled dir or file is a named skip, never a
//     throw. No resolver, no writer surface — paths are injected by the
//     caller (startup wires the packaged geometry).
import * as nodePath from "node:path";

export const BUILTIN_POLICY_NAMES = ["locked", "standard", "open", "yolo", "auto"] as const;

export interface BuiltinPolicyReferenceFiles {
  ensureDir(dir: string): void;
  readBytes(file: string): Buffer | null;
  setReadOnlyMode(file: string, mode: number): void;
  replaceReadOnlyFile(file: string, bytes: Buffer, mode: number): void;
}

export interface MaterializeBuiltinPolicyReferenceDeps {
  /** the packaged source dir (…/policies/builtin next to the daemon dist) */
  bundledDir: string;
  /** the stable target dir ($OPENRIG_HOME/reference/policies/builtin) */
  targetDir: string;
  files: BuiltinPolicyReferenceFiles;
}

export interface MaterializeBuiltinPolicyReferenceResult {
  written: string[];
  skipped: string[];
}

const READ_ONLY_MODE = 0o444;

export function materializeBuiltinPolicyReference(
  deps: MaterializeBuiltinPolicyReferenceDeps,
): MaterializeBuiltinPolicyReferenceResult {
  const written: string[] = [];
  const skipped: string[] = [];
  deps.files.ensureDir(deps.targetDir);
  for (const name of BUILTIN_POLICY_NAMES) {
    const file = `${name}.policy.md`;
    const source = nodePath.join(deps.bundledDir, file);
    const target = nodePath.join(deps.targetDir, file);
    const bytes = deps.files.readBytes(source);
    if (!bytes) {
      skipped.push(file); // missing source: named, never thrown (best-effort)
      continue;
    }
    const existing = deps.files.readBytes(target);
    if (existing?.equals(bytes)) {
      // content-skip path still reconciles the inspection mode
      deps.files.setReadOnlyMode(target, READ_ONLY_MODE);
      continue;
    }
    deps.files.replaceReadOnlyFile(target, bytes, READ_ONLY_MODE);
    written.push(file);
  }
  return { written, skipped };
}
