// workspaces-pocg.5 (build-arch's daemon DDD review, Tier 1 item 2): the Runtime value object.
//
// A seat runs under one runtime: Claude Code, Codex, Pi, OMP, the stub of the scenario fixtures, or a bare terminal. The daemon
// used to name that concept eleven times (one type alias per file) in two spellings, "claude-code" and "claude", so a ProviderKind
// value could never equal a NativeRuntime value for the same runtime, and the two SkillRuntime definitions disagreed about "pi".
//
// One closed set, one spelling. `Runtime` is a closed literal union rather than a branded string: the set is closed, and a literal
// union makes `runtime === "claude"` a compile error (no overlap), which is the bug this closes. The spelling stored in the database,
// in rig specs and on the wire is unchanged: "claude-code". The other spelling, "claude", is a different concept (the VENDOR of a
// native runtime: the provider id of `rig provider status`, the plugin family of `plugin_type`, the program on PATH) and is reached
// only through the named conversions below, never written beside a Runtime.
//
// Domain core: no I/O, no framework import.

/** Every runtime a seat can run under, as registered by the daemon (startup.ts). The one spelling of each. */
export const RUNTIMES = ["claude-code", "codex", "pi", "agy", "stub", "terminal"] as const;
export type Runtime = (typeof RUNTIMES)[number];

export function isRuntime(value: unknown): value is Runtime {
  return typeof value === "string" && (RUNTIMES as readonly string[]).includes(value);
}

/** A stored runtime retired by this daemon; its old seat remains readable but cannot be restored. */
export function isRetiredRuntime(value: unknown): value is "pda" | "omp" {
  return value === "pda" || value === "omp";
}

/** The runtimes of a vendor's own CLI: native resume, process lineage, effort, skill projection and agent images apply to these. */
export const NATIVE_RUNTIMES: readonly ["claude-code", "codex"] = ["claude-code", "codex"] as const satisfies readonly Runtime[];
export type NativeRuntime = (typeof NATIVE_RUNTIMES)[number];

export function isNativeRuntime(value: unknown): value is NativeRuntime {
  return typeof value === "string" && (NATIVE_RUNTIMES as readonly string[]).includes(value);
}

/** The runtimes the daemon hosts through its own runner (pi-runner), not a vendor CLI. */
export const RUNNER_RUNTIMES: readonly ["pi"] = ["pi"] as const satisfies readonly Runtime[];
export type RunnerRuntime = (typeof RUNNER_RUNTIMES)[number];

/** The runtimes that run as a CLI program in a pane and keep a skills home: the native pair and Pi. */
export const SKILL_RUNTIMES: readonly [...typeof NATIVE_RUNTIMES, "pi", "agy"] = [...NATIVE_RUNTIMES, "pi", "agy"] as const satisfies readonly Runtime[];
export type SkillRuntime = (typeof SKILL_RUNTIMES)[number];

export function isSkillRuntime(value: unknown): value is SkillRuntime {
  return typeof value === "string" && (SKILL_RUNTIMES as readonly string[]).includes(value);
}

/** A plugin resource declared for the other vendor's CLI than this runtime's does not apply to the seat. "auto", no declaration, and a
 *  runtime that is not a vendor CLI are never excluded. (bundle-behaviour: which plugins a seat's bundle carries.) */
export function pluginTypeExcludes(pluginType: unknown, runtime: unknown): boolean {
  return isVendor(pluginType) && isNativeRuntime(runtime) && pluginType !== vendorOf(runtime);
}

/** A runtime as discovery reports it before it is known (a process seen in a pane): any runtime, or "unknown". */
export type RuntimeHint = Runtime | "unknown";

/** The vendor of a native runtime: the one spelling of "claude" and "codex" the daemon uses for a provider, a plugin family and
 *  a vendor's program. It is not a Runtime: "claude" is never a value a seat's runtime column holds. */
export const VENDORS = ["claude", "codex"] as const;
export type Vendor = (typeof VENDORS)[number];

export function isVendor(value: unknown): value is Vendor {
  return typeof value === "string" && (VENDORS as readonly string[]).includes(value);
}

/** A plugin resource's `plugin_type`: a vendor's plugin family, or "auto" (the adapter detects the manifest directory). */
export const PLUGIN_TYPES: readonly [...typeof VENDORS, "auto"] = [...VENDORS, "auto"] as const;
export type PluginType = (typeof PLUGIN_TYPES)[number];

export function isPluginType(value: unknown): value is PluginType {
  return typeof value === "string" && (PLUGIN_TYPES as readonly string[]).includes(value);
}

const VENDOR_OF: Readonly<Record<NativeRuntime, Vendor>> = { "claude-code": "claude", codex: "codex" };
const NATIVE_OF: Readonly<Record<Vendor, NativeRuntime>> = { claude: "claude-code", codex: "codex" };

/** The vendor of a native runtime ("claude-code" is Claude's, "codex" is Codex's). */
export function vendorOf(runtime: NativeRuntime): Vendor {
  return VENDOR_OF[runtime];
}

/** The native runtime a vendor's CLI is. */
export function nativeRuntimeOf(vendor: Vendor): NativeRuntime {
  return NATIVE_OF[vendor];
}

/** Reads a runtime from text that may spell it either way: "claude-code", or "claude" (the vendor spelling, accepted at an edge
 *  that takes a vendor's word, such as a plugin family). Null for anything else, so a caller decides what an unknown one means. */
export function parseRuntime(raw: unknown): Runtime | null {
  if (isRuntime(raw)) return raw;
  return raw === "claude" ? "claude-code" : null;
}

const PROGRAMS: Readonly<Partial<Record<Runtime, string>>> = { "claude-code": "claude", codex: "codex", pi: "pi", agy: "agy" };

/** The program a runtime launches on PATH (`claude` for "claude-code"), or null for a runtime with no program of its own (stub and terminal). */
export function programOf(runtime: Runtime): string | null {
  return PROGRAMS[runtime] ?? null;
}

/** The program a native runtime launches on PATH: `claude` for "claude-code", `codex` for "codex". Total over the native runtimes, so a
 *  caller that has one needs no null check. A process-name check for a vendor's CLI takes its name from here, never from a literal. */
export function programOfNative(runtime: NativeRuntime): string {
  return vendorOf(runtime);
}

/** The vendor a resume token belongs to, for the wake of a seat (wake-resolver). A seat whose runtime is not a native one, or not
 *  recorded, with a resume token has always been woken as a Claude seat; that legacy default is this named policy, not a literal at the call. */
export function vendorForWake(runtime: unknown): Vendor {
  return isNativeRuntime(runtime) ? vendorOf(runtime) : vendorOf("claude-code");
}

/** The program table, for the one place that lists every runtime's program (host-readiness's preflight). */
export const RUNTIME_PROGRAMS: Readonly<Partial<Record<Runtime, string>>> = PROGRAMS;
