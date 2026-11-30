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
  return bundleInstallContextFromRows(rigName, offered, rigs.findRigsByName(rigName), unarchived, running,
    rigId => (db.prepare("SELECT source_ref FROM bootstrap_runs WHERE rig_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(rigId) as { source_ref: string } | undefined)?.source_ref ?? null,
    rigId => rigAdviceHandle(rigs, rigId, rigName));
}

/** Choose relevant installed teams in the domain, retaining the legacy lazy reads. */
export function bundleInstallContextFromRows(
  rigName: string, offered: BundleInstallContext["offered"], rigs: Array<{ id: RigId; name: string }>,
  unarchived: ReadonlySet<RigId>, running: (id: RigId) => number,
  sourceOf: (id: RigId) => string | null, adviceHandleOf: (id: RigId) => string,
): BundleInstallContext {
  const existing = rigs.filter(rig => unarchived.has(rig.id) || running(rig.id) > 0)
    .map(rig => {
      // The stored source is provenance; it does not prove an archive's current version.
      const source = sourceOf(rig.id);
      return { rigId: rig.id, name: rig.name, state: running(rig.id) > 0 ? "running" as const : "stopped" as const, source, version: null };
    });
  const handle = existing.length === 1 ? adviceHandleOf(existing[0]!.rigId) : rigName;
  return bundleInstallContextFromFacts(rigName, offered, existing, handle);
}

/** Render decisions from the installed-team facts; storage stays outside this function. */
export function bundleInstallContextFromFacts(
  rigName: string, offered: BundleInstallContext["offered"], existing: BundleInstallContext["existing"], handle: string,
): BundleInstallContext {
  const name = shellWord(handle);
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
