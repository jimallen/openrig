// Pure runner vocabulary shared by the domain and Pi adapter.

// Historical held reports must remain non-authoritative when read from the activity store.
/** Codes that hold the outbox head and need a person. */
export type PdaHeldCode = "pda_message_held" | "pda_agent_missing" | "pda_unauthorized";

/** The held codes, in one place for the sidecar parser, the hook mapping and the RSI permission-stall predicate. */
export const PDA_HELD_CODES: readonly PdaHeldCode[] = ["pda_message_held", "pda_agent_missing", "pda_unauthorized"];
const HELD_CODES: ReadonlySet<string> = new Set<PdaHeldCode>(PDA_HELD_CODES);

/** Recognize historical held-message reports so they cannot authorize a send. */
export function isPdaHeldCode(value: string | null | undefined): value is PdaHeldCode {
  return typeof value === "string" && HELD_CODES.has(value);
}

/** Why a fact's cost is what it is. `model_priced`: pi-ai's price × tokens, stored as given (a real 0 only
 *  with 0 tokens). `declared_zero_price`: the provider declares a zero price table, so a 0 for tokens > 0 says
 *  nothing about spend and is stored as NULL. `absent`: no usable cost. */
// ── pi (from src/adapters/pi-runner-protocol.ts) ─────────────────────────────────────────────────────────────

/** A seat's extra environment names (spec member `env_passthrough`): the variables its pi child keeps beyond the
 *  baseline, taken by name from the runner's own environment (the seat pane's, as a Codex seat inherits it). Names
 *  only: no value is ever in the spec, the database, the command line or a log. Never an OpenRig or legacy rig
 *  variable (identity and routing are the launcher's, and tokens never cross), never Pi's own isolation variables. */
export const PI_ENV_PASSTHROUGH_MAX = 32;
/** Names that change what a process runs or loads, so a passed value would run code before any tool is chosen. The
 *  baseline still keeps PATH: this refuses it only as an extra, so a spec cannot widen the list to it. */
const PI_ENV_LOADER_PREFIX = /^(LD_|DYLD_)/;
const PI_ENV_CODE_LOADING_NAMES = new Set([
  "PATH", "IFS", "ENV", "BASH_ENV", "ZDOTDIR", "SHELLOPTS", "BASHOPTS", "PROMPT_COMMAND",
  "NODE_OPTIONS", "NODE_PATH",
  "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP",
  "PERL5OPT", "PERL5LIB",
  "RUBYOPT", "RUBYLIB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS",
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXEC_PATH",
]);
export function piEnvPassthroughRefusal(name: string): string | null {
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) return "is not an environment variable name (A-Z, 0-9 and _, at most 64 characters)";
  if (/^(OPENRIG_|RIGGED_)/.test(name)) return "is an OpenRig variable, which the launcher sets and never passes through";
  if (name.startsWith("PI_CODING_AGENT_")) return "is a Pi isolation variable, which the runner sets";
  if (PI_ENV_LOADER_PREFIX.test(name) || PI_ENV_CODE_LOADING_NAMES.has(name)) return "changes what a process runs or loads, so it never passes through";
  return null;
}

/** OF-270: a Pi seat's model overrides (spec member `model_overrides`), the shape of Pi's own models.json
 *  `providers.<provider>.modelOverrides.<model>`: `{ <provider>: { <model>: { contextWindow: <tokens> } } }`. The runner
 *  merges them into the seat's agent-dir models.json at every launch. Only `contextWindow` is accepted today; a
 *  further Pi field is one more entry in PI_MODEL_OVERRIDE_FIELDS and its check below, never a pass-through. */
export type PiModelOverrides = Record<string, Record<string, { contextWindow: number }>>;
export const PI_MODEL_OVERRIDE_FIELDS: readonly string[] = ["contextWindow"];
export const PI_MODEL_OVERRIDES_MAX_PROVIDERS = 16;
export const PI_MODEL_OVERRIDES_MAX_MODELS = 32;
export const PI_MODEL_OVERRIDE_MAX_CONTEXT_WINDOW = 100_000_000;
const PI_MODEL_OVERRIDE_UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const piOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `key` holds a C0 control character (U+0000 to U+001F) or DEL (U+007F), read per UTF-16 code unit. */
function holdsControlCharacter(key: string): boolean {
  for (let i = 0; i < key.length; i++) {
    const unit = key.charCodeAt(i);
    if (unit <= 0x1f || unit === 0x7f) return true;
  }
  return false;
}

function piModelOverrideKeyRefusal(key: string): string | null {
  if (key.length === 0 || key.length > 128) return "must be 1 to 128 characters";
  if (holdsControlCharacter(key) || key !== key.trim()) return "must not hold control characters or leading or trailing spaces";
  if (PI_MODEL_OVERRIDE_UNSAFE_KEYS.has(key)) return "is not allowed as a name";
  return null;
}

/** Every reason `value` is not a valid `model_overrides` (empty = valid). Paths are relative; the caller prefixes them. */
export function piModelOverridesErrors(value: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainRecord(value) || Object.keys(value).length === 0) return ["must be a non-empty mapping of provider -> model -> { contextWindow }"];
  const providers = Object.keys(value);
  if (providers.length > PI_MODEL_OVERRIDES_MAX_PROVIDERS) errors.push(`at most ${String(PI_MODEL_OVERRIDES_MAX_PROVIDERS)} providers`);
  for (const provider of providers) {
    const providerRefusal = piModelOverrideKeyRefusal(provider);
    if (providerRefusal) { errors.push(`provider name ${JSON.stringify(provider)} ${providerRefusal}`); continue; }
    const models = value[provider];
    if (!isPlainRecord(models) || Object.keys(models).length === 0) { errors.push(`${provider}: must be a non-empty mapping of model -> { contextWindow }`); continue; }
    if (Object.keys(models).length > PI_MODEL_OVERRIDES_MAX_MODELS) errors.push(`${provider}: at most ${String(PI_MODEL_OVERRIDES_MAX_MODELS)} models`);
    for (const model of Object.keys(models)) {
      const modelRefusal = piModelOverrideKeyRefusal(model);
      if (modelRefusal) { errors.push(`${provider}: model name ${JSON.stringify(model)} ${modelRefusal}`); continue; }
      const entry = models[model];
      const at = `${provider}.${model}`;
      if (!isPlainRecord(entry) || Object.keys(entry).length === 0) { errors.push(`${at}: must be a mapping holding contextWindow`); continue; }
      for (const field of Object.keys(entry)) {
        if (!PI_MODEL_OVERRIDE_FIELDS.includes(field)) errors.push(`${at}: unknown key ${JSON.stringify(field)} (only ${PI_MODEL_OVERRIDE_FIELDS.join(", ")} is accepted)`);
      }
      if (piOwn(entry, "contextWindow")) {
        const w = entry["contextWindow"];
        if (typeof w !== "number" || !Number.isSafeInteger(w) || w <= 0) errors.push(`${at}.contextWindow: must be a positive integer (tokens)`);
        else if (w > PI_MODEL_OVERRIDE_MAX_CONTEXT_WINDOW) errors.push(`${at}.contextWindow: at most ${String(PI_MODEL_OVERRIDE_MAX_CONTEXT_WINDOW)}`);
      }
    }
  }
  return errors;
}

/** A validated copy in a stable key order (so the persisted text and the runner flag are canonical), or null if invalid. */
export function normalizePiModelOverrides(value: unknown): PiModelOverrides | null {
  if (piModelOverridesErrors(value).length > 0) return null;
  const input = value as Record<string, Record<string, { contextWindow: number }>>;
  const out: PiModelOverrides = {};
  for (const provider of Object.keys(input).sort()) {
    const providerModels = input[provider];
    if (providerModels === undefined) {
      throw new Error(`Expected validated model overrides for provider "${provider}"`);
    }
    const models: Record<string, { contextWindow: number }> = {};
    for (const model of Object.keys(providerModels).sort()) {
      const entry = providerModels[model];
      if (entry === undefined) {
        throw new Error(`Expected validated model override for "${provider}.${model}"`);
      }
      models[model] = { contextWindow: entry.contextWindow };
    }
    out[provider] = models;
  }
  return out;
}
