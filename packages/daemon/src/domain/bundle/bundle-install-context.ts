import type Database from "better-sqlite3";
import { RigRepository } from "../rig-repository.js";
import { makeRunningSessionCounter, setOff, type LifecycleHeld } from "../running-name-guard.js";
import { shellWord } from "../active-occupant.js";
import type { SeatInventory } from "../node-inventory.js";
import path from "node:path";
import type { BundleFileReader } from "./bundle-ports.js";
import { parsePodBundleManifest } from "./bundle-types.js";
import { rigAdviceHandle } from "../rig-ref.js";
import type { RigId } from "../rig-id.js";

export interface BundleInstallContext {
  offered: { name: string; version: string | null; source: string };
  existing: Array<{ rigId: RigId; name: string; state: "running" | "stopped"; source: string | null; version: null }>;
  resolutions: string[];
}

/** Read the same session predicate as the import guard. A stored rig is not necessarily running. */
export function bundleInstallContext(
  db: Database.Database, inventory: SeatInventory, rigName: string, offered: BundleInstallContext["offered"], lifecycleHeld?: LifecycleHeld,
): BundleInstallContext {
  const running = makeRunningSessionCounter(db, inventory, lifecycleHeld);
  const rigs = new RigRepository(db);
  const unarchived = new Set(rigs.findUnarchivedRigsByName(rigName).map(rig => rig.id));
  const existing = rigs.findRigsByName(rigName)
    .filter(rig => unarchived.has(rig.id) || running(rig.id) > 0)
    .map(rig => {
      // History records the source used, not immutable manifest bytes. Never infer
      // an installed version from an archive that may since have been replaced.
      const source = (db.prepare("SELECT source_ref FROM bootstrap_runs WHERE rig_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(rig.id) as { source_ref: string } | undefined)?.source_ref ?? null;
      return { rigId: rig.id, name: rig.name, state: running(rig.id) > 0 ? "running" as const : "stopped" as const, source, version: null };
    });
  // OF-135: `rig up`/`rig down` name the one existing team so they reach it alone (its id when the name is shared).
  // `rig ps --rig` matches names only, and with a shared name it lists every rig carrying it, so it keeps the name
  // (review-x2 F2).
  const name = shellWord(existing.length === 1 ? rigAdviceHandle(rigs, existing[0]!.rigId, rigName) : rigName);
  const psName = shellWord(rigName);
  // OF-287 nits: each resolution is printed alone and an operator may paste from a command onward, so every command is set off
  // (setOff) and nothing but a comma or a full stop follows its closing mark; names and ids go through shellWord.
  return {
    offered, existing,
    resolutions: existing.length === 0 ? [] : [
      `Use the existing team: look at it with ${setOff(`rig ps --rig ${psName} --nodes`)}, then ${existing.every(rig => rig.state === "stopped") ? `resume it with ${setOff(`rig up --existing ${name}`)}` : "send work to its existing seats"}.`,
      `${existing.some(rig => rig.state === "running") ? `Stop it with ${setOff(`rig down ${name}`)}, then retry` : "Retry"} this install to replace the stopped team. The earlier generation is archived; the result gives its rig unarchive command.`,
      "Cancel this install and keep the existing team. --target selects a directory; it does not rename a team.",
    ],
  };
}

// Before 0.6.7 an unnamed bundle was "my-bundle" ("github-bundle" for a link), so a team installed then carries that
// name in its folder; context.existing already requires a team with the offered rig's name.
const EARLIER_DEFAULT_NAMES = new Set(["my-bundle", "github-bundle"]);

/** Require the recorded folder when available; old generations retain the manifest-only check. */
export function isExistingBundleTarget(reader: BundleFileReader, context: BundleInstallContext, target: string, db: Database.Database): boolean {
  if (context.existing.length === 0) return false;
  try {
    const repo = new RigRepository(db);
    const recordedRoots = context.existing.flatMap(rig => {
      const root = repo.getRigInstallRoot(rig.rigId);
      return root === null ? [] : [root];
    });
    // An unbound older generation must not weaken a known generation's folder identity.
    if (recordedRoots.length > 0 && !recordedRoots.includes(reader.nativeRealPath(target))) return false;
    const manifest = parsePodBundleManifest(reader.readText(path.join(target, "bundle.yaml"))) as Record<string, unknown> | null;
    const name = manifest?.["name"];
    return manifest?.["schema_version"] === 2
      && (name === context.offered.name || (typeof name === "string" && EARLIER_DEFAULT_NAMES.has(name)));
  } catch {
    // Missing or unreadable identity keeps the existing first-install conflict handling.
    return false;
  }
}

export function bundleInstallContextLines(context: BundleInstallContext, includeChoices = true, goneRigIds: ReadonlySet<string> = new Set()): string[] {
  return [
    ...context.existing.map(rig => `Installed team "${rig.name}" (${rig.rigId}): ${goneRigIds.has(rig.rigId) ? "all seats lost their terminals" : rig.state}; source: ${rig.source ?? "not recorded"}; version: not recorded.`),
    `Offered bundle "${context.offered.name}": version ${context.offered.version ?? "not recorded"}; source: ${context.offered.source}.`,
    ...(includeChoices ? context.resolutions : []),
  ];
}
