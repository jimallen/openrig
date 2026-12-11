// OF-200 review F3. hc cannot read a terminal's launch env back, and a label may not hold a credential, so a seat's terminal that is respawned after the daemon
// restarted (the daemon's record of what it was made with is gone) has only the identity names its launch wrote as labels. Those are not the seat's whole env:
// the daemon URL and the git worktree shim at the head of PATH are set by the daemon at launch
// and lived in the process that has since ended. The daemon holds both again from its own start (the URL from its bind plan, the shim directory is
// on disk), so the same composition NodeLauncher does at launch is rebuilt here, and the identity the labels kept wins over it.
import { withWorktreeShimPath } from "./git-worktree-shim.js";
import type { HostEnvironment } from "./host-environment.js";
import { seatBeadsActor } from "./seat/seat-beads-actor.js";
import { SEAT_GIT_EDITOR_KEYS, seatGitEditorEnv } from "./seat/seat-git-editor.js";

export interface SeatRestartEnvSources {
  /** The env every seat is launched with (startup.ts `launchSessionEnv`). */
  sessionEnv: Readonly<Record<string, string | undefined>>;
  /** Extra env per runtime (startup.ts `runtimeSessionEnv`). */
  runtimeSessionEnv: Readonly<Record<string, Readonly<Record<string, string | undefined>>>>;
  /** OF-205 (a): the runtime of the seat these identity labels name, from the daemon's own node record (startup.ts reads `nodes.runtime`, the value
   *  NodeLauncher picks the same layer by). A label can be written by anything that can run `hc` as the same user, so the label's `OPENRIG_RUNTIME`
   *  never chooses a layer: a seat the record does not know gets no runtime layer. */
  runtimeOf(identity: Readonly<Record<string, string>>): string | undefined;
  /** The host, for the default OpenRig home when neither the seat's env nor the daemon's names one. */
  host: Pick<HostEnvironment, "homeDir" | "openrigHome"> & Partial<Pick<HostEnvironment, "environment">>;
}

/** The env a seat's respawn is given when only its identity labels survive: the launch composition of NodeLauncher, then the labels' names on top. */
export function seatRestartEnv(identity: Readonly<Record<string, string>>, sources: SeatRestartEnvSources): Record<string, string> {
  const env: Record<string, string> = {};
  const runtime = sources.runtimeOf(identity);
  for (const layer of [sources.sessionEnv, runtime ? sources.runtimeSessionEnv[runtime] : undefined]) {
    for (const [key, value] of Object.entries(layer ?? {})) if (value !== undefined && value.trim() !== "") env[key] = value;
  }
  // The same home NodeLauncher gives the shim: the seat's own OPENRIG_HOME, else the daemon's, else the default.
  const home = sources.sessionEnv["OPENRIG_HOME"] ?? sources.host.openrigHome();
  withWorktreeShimPath(env, home);
  const actor = identity["OPENRIG_SESSION_NAME"] === undefined ? undefined : seatBeadsActor(identity["OPENRIG_SESSION_NAME"], runtime, sources.runtimeSessionEnv);
  // The identity the labels kept wins over the daemon's values, except the runtime: that is the record's, so a label cannot say it.
  const result = new Map(Object.entries({ ...env, ...identity, ...(runtime ? { OPENRIG_RUNTIME: runtime } : {}) }));
  if (identity["OPENRIG_SESSION_NAME"] !== undefined || runtime !== undefined) {
    const gitEditors = seatGitEditorEnv(runtime, {
      sessionEnv: sources.sessionEnv,
      runtimeEnv: sources.runtimeSessionEnv,
      inheritedEnv: sources.host.environment?.(),
    });
    for (const key of SEAT_GIT_EDITOR_KEYS) {
      if (!(key in gitEditors)) continue;
      const value = gitEditors[key];
      if (value === undefined) result.delete(key);
      else result.set(key, value);
    }
  }
  result.delete("BEADS_ACTOR");
  if (actor !== undefined) result.set("BEADS_ACTOR", actor);
  return Object.fromEntries(result);
}
