import nodePath from "node:path";
import type { GuardedReadOps } from "./credential-file.js";
import { checkGuardedFileWith, type GuardedFileKind } from "./culture-file-guard.js";
import { runningShippedSpecsRoot } from "./builtin-startup-files.js";
import { confineUnderRoot, isInside, realOrSame } from "./confined-ref.js";
import { untrustedPathProblem, type PathJudgeIo } from "./provider/codex/codex-mcp-servers.js";

/**
 * TRUST BOUNDARY (read this before changing anything here). Same decision as culture-file-guard.ts.
 *
 * The caller of the daemon API (`rig up`, `rig add/grow --agent-ref`, MCP `rig_add`, a rig spec's
 * `agent_ref`) is TRUSTED: whoever can reach the daemon can already start a seat in any folder, so a persona
 * folder allowlist cannot be the security boundary and there is none. `path:/abs/dir` may name any persona
 * folder on the host. These checks guard against ACCIDENTS and SWAPS, not a hostile caller: a `local:` ref that
 * wanders out of the tree it was written in (a stray `..`, a symlink that points elsewhere), an agent.yaml that
 * is a FIFO/device/directory, a runaway file, or a hard link that aliases some other file.
 *
 * `local:` refs. A `local:` ref is resolved against the folder that carries it (the rig root for a member's
 * agent_ref, the importing persona's folder for an import), after realpath. The result must stay inside that
 * folder's SPEC TREE ROOT: the nearest ancestor (the folder itself included) that has both an `agents/` and a
 * `rigs/` child, else the root the ref was reached under (a persona's imports share the rig folder that
 * named the persona; a `path:` persona that is not in a marked tree is confined to its own folder), else the
 * folder itself. That is the layout the shipped specs and the deployed release use
 * (`<root>/rigs/<rig>/rig.yaml` naming `local:../../agents/<persona>`), so they keep working; a ref that
 * leaves the tree (`local:../../etc`, a symlink out) is refused with a message that says to use `path:`.
 * It could not be a literal "stay inside the carrying folder": 44 of the 52 `local:` refs in the repo's specs
 * (every built-in factory/starter rig and every shared-import) and all 9 in the deployed jims-team rig climb
 * out of their own folder to a sibling `agents/` tree (census in the commit message).
 *
 * `path:` refs. Must be absolute; `..` is normalised away. The folder is CHECKED by its realpath but RECORDED as typed
 * (OF-99, see asTyped). No allowlist.
 *
 * `shipped:` refs (workspaces-o9o.1). Relative to the RUNNING install's specs folder (runningShippedSpecsRoot:
 * `<install>/daemon/specs`, or `packages/daemon/specs` in a checkout), so one spec names the same persona on every
 * install prefix. Confined like a `local:` ref, to that folder: both the lexical and the real target must be inside it
 * (`..` or a symlink out is refused), and so are the persona's own `local:` imports. Recorded as typed under the root as
 * given (OF-99). Node already reports the module's real path, so in production the root is the install's real folder;
 * the stored files then follow a moved install through the existing re-anchoring (builtin-startup-files.ts).
 *
 * `agents-release:` refs (workspaces-o9o.53). Relative to the DEPLOYED AGENTS RELEASE, `<home>/.agents-release/current`
 * (handed in as `agentsReleaseRoot` by the adapter, adapters/agents-release-root.ts: home is the daemon's own), so a spec names a reviewed persona of that release on every
 * host. Confined to it exactly as a `shipped:` ref is to the install (confineUnderRoot: the lexical and the real target),
 * and so are the persona's own `local:` imports; recorded as typed under the root as given, so a restore or a fresh
 * launch follows `current` to the next release (OF-99). Unlike the install, the release lives in the user's home, so it
 * is not trusted by identity: the persona folder must also pass the path rule spec and MCP files already use
 * (untrustedPathProblem: owned by you or root with no group/other-writable component, as written and as resolved, and
 * not in a git work tree, a `.workspaces` folder or a temp root). A deployed release (a read-only `git archive`
 * export) passes; `current` pointed into a checkout does not.
 *
 * Persona file. The resolver reads exactly one file per persona folder, `agent.yaml`. It must be, after
 * realpath, a regular file with a single link, at most PERSONA_FILE_MAX_BYTES, read through ONE descriptor
 * opened with O_NOFOLLOW|O_NONBLOCK (the shared reader in culture-file-guard.ts), so a FIFO cannot hang the
 * daemon. RESIDUAL: the files a persona names (guidance, skills, startup files) are read later by the
 * adapters, projection and bundle vendoring; they are NOT covered here. A CONTENT swap of a regular,
 * single-link, under-cap agent.yaml between the check and the parse is not detected either.
 *
 * WHEN CONFINEMENT IS CHECKED (OF-101). `local:` confinement, the persona-file guard and the cycle check run
 * at RESOLVE time only (`rig up`, `rig add/grow`, an import, a fresh re-read). Nothing re-runs them when the
 * recorded startup files are replayed (restore, resume): they are recorded under the folder AS TYPED (OF-99, asTyped), so a replay reads
 * whatever that path points to NOW, even if a symlink in it was retargeted outside the spec tree after the ref
 * was confined. Two windows follow from that, both accepted under the trust decision above (the caller is
 * trusted; these checks catch accidents and swaps made while resolving): (1) resolve-to-replay, as just
 * described; (2) check-then-read on agent.yaml: realpath, open, fstat and read share one descriptor and the path
 * is re-resolved afterwards (a swap is refused as `changed`), but the confinement test and the persona read are
 * two steps, so a link retargeted between them is judged on the old target and read from the new one. The files
 * a replay then reads (guidance, skills, startup files) go through the adapters' own reads, not this guard.
 * (3) check-to-delivery on a fresh launch (workspaces-0i8n; accepted 2026-11-28 as option A of the CoS's question to Jim,
 * recorded on that bead): readSeatStartupFromSpec
 * (rigspec-instantiator.ts) compares the spec's and the seat's agent_ref by the real folder they reach
 * (seatIdentityDrift, sharedPersonaFolder) and checks the persona it read came from that folder, but the plan records
 * the folder as typed, and the adapters read its files by path only after the launch's awaited collision check, stop
 * and harness start. A link on the typed path retargeted in that window delivers files the check never compared.
 * Precondition: a concurrent writer as the daemon's own user (or root) that can rewrite links in the persona path;
 * that writer can edit the persona files directly, so it is outside the threat, as for o9o.17. Benign reach: an
 * agents release that flips `current` mid-launch while one ref goes through `current` and the other names a release
 * folder (one release apart), or `current` pointed into a checkout mid-launch, which delivers that one launch's
 * persona files past the path rule above; in both cases the next fresh launch's check refuses (startup_source_changed
 * or the path rule), so the effect is one launch.
 *
 * Cap: the largest agent.yaml in real use, measured 2026-10-15, is 2,115 bytes (the built-in `shared`
 * persona; the deployed release's largest is 1,218). 64 KiB is ~31x that, and far below any credential
 * bundle or log.
 */
export const PERSONA_FILE_MAX_BYTES: number = 64 * 1024;

export const PERSONA_FILE_KIND: GuardedFileKind = {
  label: "persona file",
  maxBytes: PERSONA_FILE_MAX_BYTES,
  notFoundHint: "check the agent_ref",
  notRegularHint: "an agent.yaml must be a plain file",
  article: "an agent.yaml",
};

/** Thrown by {@link readPersonaFileWith}; the resolver turns it into a `ref_refused` result. */
export class PersonaFileRefused extends Error {}

/**
 * Read one persona file (agent.yaml) through the shared guarded file reader `ops`. Throws {@link PersonaFileRefused} with the
 * refusal message. The node:fs binding, and the resolver's production additions built on it (`guardedAgentRefFsOps`: realpath for
 * confinement and this reader), live in adapters/node-guarded-file-reader.ts (workspaces-yx6).
 */
export function readPersonaFileWith(ops: GuardedReadOps, path: string): string {
  const checked = checkGuardedFileWith(ops, PERSONA_FILE_KIND, path, path);
  if (!checked.ok) throw new PersonaFileRefused(checked.message);
  return checked.content;
}

export interface AgentRefFs {
  exists(path: string): boolean;
  realpath?(path: string): string;
  /** The specs folder a `shipped:` ref is relative to; the running install's when unset (tests point it elsewhere). */
  shippedSpecsRoot?: string;
  /** The folder an `agents-release:` ref is relative to: production hands it `<home>/.agents-release/current`
   *  (adapters/agents-release-root.ts). Unset, an `agents-release:` ref is refused rather than guessed. */
  agentsReleaseRoot?: string;
  /** How an `agents-release:` persona folder is judged: the file-system reads of the path trust rule. Absent: such a ref is refused. */
  pathJudgeIo?: PathJudgeIo | undefined;
}


export type AgentRefDir =
  | { ok: true; dir: string; /** The root this persona's own `local:` imports are confined to (set for a `local:` ref only). */ importRoot?: string }
  | { ok: false; kind: "malformed" | "refused"; message: string };

/**
 * OF-99: the folder a seat's startup files are recorded under is the path AS TYPED (through any symlink), so a
 * later replay reads whatever the link points to then (`~/.agents-release/current/agents/x` follows `current`
 * to the next release). Confinement, the persona-file guard and cycle detection still work on the REAL
 * location. The typed form is used only when it names the same folder as the real one; otherwise (a `..`
 * that climbs through a symlink lands somewhere else) the real folder is returned.
 */
function asTyped(fs: AgentRefFs, typed: string, real: string): string {
  return realOrSame(fs, typed) === real ? typed : real;
}

/** The spec tree root of a real folder: nearest ancestor (itself included) with `agents/` and `rigs/` children, if any. */
export function specTreeRoot(fs: AgentRefFs, realDir: string): string | undefined {
  for (let dir = realDir; ; ) {
    if (fs.exists(nodePath.join(dir, "agents")) && fs.exists(nodePath.join(dir, "rigs"))) return dir;
    const parent = nodePath.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Turn an agent_ref (or an import ref) into the persona folder to load, or a refusal. Pure apart from the
 * injected `exists`/`realpath`; nothing is created. `baseDir` is the folder a `local:` ref is relative to.
 */
export function resolveAgentRefDir(ref: string, baseDir: string, fs: AgentRefFs, inheritedRoot?: string): AgentRefDir {
  if (ref.startsWith("local:")) {
    const rel = ref.slice("local:".length);
    if (!rel) return { ok: false, kind: "malformed", message: `Cannot resolve agent_ref "${ref}"` };
    const realBase = realOrSame(fs, nodePath.resolve(baseDir));
    // No marked tree: the root is the one the carrying persona was reached under (a rig's own folder for a
    // member's agent_ref), else the carrying folder itself.
    const root = specTreeRoot(fs, realBase) ?? inheritedRoot ?? realBase;
    const lexical = nodePath.resolve(realBase, rel);
    const target = realOrSame(fs, lexical);
    // Both the lexical and the real location must be inside: a `..` that escapes is refused even when the
    // target does not exist, and a symlink that resolves outside is refused after realpath.
    if (!isInside(root, lexical) || !isInside(root, target)) {
      return {
        ok: false,
        kind: "refused",
        message: `agent_ref "${ref}" resolves to ${target}, outside ${root} (the tree it is relative to); a local: ref must stay inside that tree, use path:/absolute/dir for a persona outside it`,
      };
    }
    return { ok: true, dir: asTyped(fs, nodePath.resolve(baseDir, rel), target), importRoot: root };
  }
  if (ref.startsWith("path:")) {
    const abs = ref.slice("path:".length);
    if (!abs) return { ok: false, kind: "malformed", message: `Cannot resolve agent_ref "${ref}"` };
    if (!nodePath.isAbsolute(abs)) {
      return { ok: false, kind: "refused", message: `agent_ref "${ref}": a path: ref must be an absolute path (use local: for a path relative to the rig)` };
    }
    // The path as typed (normalised), not its realpath: see asTyped.
    const typed = nodePath.resolve(abs);
    return { ok: true, dir: asTyped(fs, typed, realOrSame(fs, typed)) };
  }
  if (ref.startsWith("shipped:")) {
    const rel = ref.slice("shipped:".length);
    if (!rel) return { ok: false, kind: "malformed", message: `Cannot resolve agent_ref "${ref}"` };
    if (nodePath.isAbsolute(rel)) {
      return { ok: false, kind: "refused", message: `agent_ref "${ref}": a shipped: ref must be a path relative to the installed OpenRig's specs folder` };
    }
    const confined = confineUnderRoot(fs.shippedSpecsRoot ?? runningShippedSpecsRoot(), rel, fs);
    if (!confined.ok) {
      return {
        ok: false,
        kind: "refused",
        message: `agent_ref "${ref}" resolves to ${confined.real}, outside ${confined.root}, the installed OpenRig's specs folder; a shipped: ref must stay inside it`,
      };
    }
    return { ok: true, dir: asTyped(fs, confined.typed, confined.real), importRoot: confined.root };
  }
  if (ref.startsWith("agents-release:")) {
    const rel = ref.slice("agents-release:".length);
    if (!rel) return { ok: false, kind: "malformed", message: `Cannot resolve agent_ref "${ref}"` };
    if (nodePath.isAbsolute(rel)) {
      return { ok: false, kind: "refused", message: `agent_ref "${ref}": an agents-release: ref must be a path relative to the deployed agents release (~/.agents-release/current)` };
    }
    if (!fs.agentsReleaseRoot) {
      return { ok: false, kind: "refused", message: `agent_ref "${ref}": this resolver has no deployed agents release to resolve an agents-release: ref against` };
    }
    const confined = confineUnderRoot(fs.agentsReleaseRoot, rel, fs);
    if (!confined.ok) {
      return {
        ok: false,
        kind: "refused",
        message: `agent_ref "${ref}" resolves to ${confined.real}, outside ${confined.root}, the deployed agents release; an agents-release: ref must stay inside it`,
      };
    }
    // A missing folder is left to the resolver's own "not found"; one that exists must be the user's, unshared and outside
    // any checkout or temp folder.
    if (!fs.pathJudgeIo) return { ok: false, kind: "refused", message: `agent_ref "${ref}": this daemon has no path judge configured, so the persona folder cannot be judged` };
    const judged = untrustedPathProblem(confined.typed, "the persona folder", {}, fs.pathJudgeIo);
    if (judged?.kind === "untrusted") return { ok: false, kind: "refused", message: `agent_ref "${ref}": ${judged.why}` };
    return { ok: true, dir: asTyped(fs, confined.typed, confined.real), importRoot: confined.root };
  }
  return { ok: false, kind: "malformed", message: `Cannot resolve agent_ref "${ref}"` };
}
