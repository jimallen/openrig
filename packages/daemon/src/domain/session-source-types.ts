/**
 * Member-level launch input for declaring how a new managed seat should
 * derive its starting context. Discriminated union over `mode`:
 *
 * - `fork` — start from a prior native runtime conversation source
 *   (Claude `--fork-session` / Codex `fork`); persists a NEW post-fork
 *   token; identity-honest (parent token is NEVER persisted onto the
 *   new seat). v1 supports `ref.kind: "native_id"` only.
 *
 * - `rebuild` — fresh-launch a new seat seeded with operator-declared
 *   artifacts (CULTURE, role doc, handover packet, queue files, session
 *   logs). NO native-runtime resume or fork; NO `resumeToken` on the
 *   resulting seat; `continuityOutcome` is `"rebuilt"` (NEVER `"fresh"`,
 *   `"resumed"`, or `"forked"`). v1 supports `ref.kind: "artifact_set"`
 *   only, with `ref.value` as a non-empty array of file paths in
 *   operator-declared trust-precedence order.
 */
export type SessionSourceSpec =
  | SessionSourceForkSpec
  | SessionSourceRebuildSpec
  | SessionSourceAgentImageSpec;

interface SessionSourceForkSpec {
  mode: "fork";
  ref: {
    kind: "native_id" | "artifact_path" | "name" | "last";
    value?: string;
  };
}

export interface SessionSourceRebuildSpec {
  mode: "rebuild";
  ref: {
    kind: "artifact_set";
    value: string[];
  };
}

/**
 * PL-016 Item 4 — agent_image session source.
 * The instantiator looks up the named image in the
 * AgentImageLibraryService, captures the runtime resume token from the
 * manifest, and dispatches the launch through the existing fork code
 * path (forkSource: { kind: "native_id", value: <resumeToken> }) so
 * `nativeResumeProbe` semantics are preserved.
 *
 * v0 supports `ref.kind: "image_name"` only; `image_id` and
 * `image_hash` are NAMED v1+ triggers per PRD § v0 Out.
 */
interface SessionSourceAgentImageSpec {
  mode: "agent_image";
  ref: {
    kind: "image_name";
    value: string;
    /** Optional version selector; defaults to "1" at consumption
     *  time (matches the manifest convention). */
    version?: string;
  };
}

/**
 * Reference to a named agent-starter registry entry. Artifact-seeded
 * fresh-launch context: the starter's curated artifacts are added to the
 * member's startup-file chain at launch time. Composes additively with
 * `sessionSource` (independent semantics: starter_ref seeds context;
 * session_source declares the runtime-source mode). v0 schema constraint:
 * `starter_ref` MAY combine with `session_source.mode: "rebuild"` (both
 * apply on `fresh_start`) but MAY NOT combine with `session_source.mode:
 * "fork"` (the v1+ "Real native-fork-from-registered-thread-id starter
 * proof" trigger covers that composition).
 */
export interface StarterRefSpec {
  /** Registry key. Matches an entry at `<registryRoot>/<name>.yaml`. */
  name: string;
}
