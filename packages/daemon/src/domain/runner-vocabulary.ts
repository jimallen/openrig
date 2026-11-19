// The runner vocabulary (workspaces-31l, hexagonal unit 3): what OpenRig's domain says about the pda and pi runtimes,
// moved here verbatim from the fork-authored parts of src/adapters/pda-runner-protocol.ts and
// src/adapters/pi-runner-protocol.ts (git blame at release-7 d44afc9bb: every moved line is the fork's). Those files keep
// their paths and their exports by re-exporting these names, so the adapters, the runners and their tests are unchanged.
//
// Here: the runtime and resume-token names, a seat's pda binding and its spec block, the resume token's grammar and the
// restore warning, the held codes, the usage fact's shape, and pi's env-passthrough and model-override rules. All of it is
// side-effect-free and imports nothing, so a runner entry that loads the protocol files still loads no daemon module with
// I/O. What stays in the adapters is the wire and the files: seat paths, the runner-state sidecar, locks, argv, the
// outbox, pane sanitising and cost derivation. The domain reads a runner's state through the RunnerStateReader port.

// ── pda (from src/adapters/pda-runner-protocol.ts) ────────────────────────────────────────────────────────────

export const PDA_RUNTIME = "pda";
export const PDA_RESUME_TYPE = "pda_agent";

// ── The binding: which pda agent a seat drives, and where ─────────────────────

/** pda's agent-name rule, pinned by value (pda `app.mjs:22` NAME_PATTERN). OpenRig never imports pda. */
export const PDA_AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** pda's root agent (`app.mjs:23` ROOT_NAME = "main"), pinned by value. A seat may never bind it (Jim, J-1). */
export const PDA_ROOT_AGENT = "main";
/** pda binds 127.0.0.1 only (`main.mjs:60`); this is its default port. */
export const PDA_DEFAULT_BASE_URL = "http://127.0.0.1:8150";

export interface PdaBinding {
  agent: string;
  /** Always the canonical loopback form `http://127.0.0.1:<port>`, no trailing slash. */
  baseUrl: string;
}

// Canonical form only: no leading zero, so two spellings of one port can never compare unequal.
const LOOPBACK_BASE_URL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;

/** The ONE loopback rule. The schema (L2b), the runner's --base-url check (L1a) and the resume-token
 *  validator (L2a) all call this, so "loopback only" cannot drift between its three sites. `localhost` is a
 *  name and `[::1]` could never connect to pda; both are refused, as are https, paths, userinfo and ports
 *  outside 1-65535. */
export function isPdaLoopbackBaseUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = LOOPBACK_BASE_URL.exec(value);
  if (!m) return false;
  const port = Number(m[1]);
  return port >= 1 && port <= 65535;
}

export type PdaAgentNameProblem = "not_a_string" | "pattern" | "root_agent";

/** Why `value` cannot name a pda agent a seat may bind, or null when it can. */
export function pdaAgentNameProblem(value: unknown): PdaAgentNameProblem | null {
  if (typeof value !== "string") return "not_a_string";
  if (!PDA_AGENT_NAME_PATTERN.test(value)) return "pattern";
  if (value === PDA_ROOT_AGENT) return "root_agent";
  return null;
}

// ── The `pda:` member block of a rig spec (schema rule; L2b wires it into rigspec-schema.ts) ──

/** The closed key set of a member's `pda:` block. */
export const PDA_SPEC_BLOCK_KEYS = ["agent", "base_url"] as const;

export type PdaSpecBlockResult =
  | { ok: true; binding: PdaBinding }
  | { ok: false; errors: string[] };

/** Validate a member's `pda:` block. `agent` is required and has NO default; `agent: main` is refused
 *  (J-1). `base_url` is optional, defaults to PDA_DEFAULT_BASE_URL, and must be `http://127.0.0.1:<port>`.
 *  Unknown keys are refused. `where` prefixes every error (e.g. `pods[0].members[1].pda`). */
export function parsePdaSpecBlock(raw: unknown, where = "pda"): PdaSpecBlockResult {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [`${where}: must be a mapping with a required 'agent'`] };
  }
  const block = raw as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(block)) {
    if (!(PDA_SPEC_BLOCK_KEYS as readonly string[]).includes(key)) {
      errors.push(`${where}.${key}: unknown key; a pda block takes only ${PDA_SPEC_BLOCK_KEYS.join(", ")}`);
    }
  }
  const agentProblem = "agent" in block ? pdaAgentNameProblem(block.agent) : "missing";
  if (agentProblem === "missing") errors.push(`${where}.agent: required; it names the pda agent this seat drives (there is no default)`);
  else if (agentProblem === "not_a_string" || agentProblem === "pattern") {
    errors.push(`${where}.agent: must match ${PDA_AGENT_NAME_PATTERN.source}`);
  } else if (agentProblem === "root_agent") {
    errors.push(`${where}.agent: '${PDA_ROOT_AGENT}' is pda's root agent and cannot be bound to a seat`);
  }
  const baseUrl = "base_url" in block ? block.base_url : PDA_DEFAULT_BASE_URL;
  if (!isPdaLoopbackBaseUrl(baseUrl)) {
    errors.push(`${where}.base_url: must be http://127.0.0.1:<port> with a port from 1 to 65535 (pda listens on loopback only)`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, binding: { agent: block.agent as string, baseUrl: baseUrl as string } };
}

// ── Resume token ─────────────────────────────────────────────────────────────

/** The resume token names the binding: `http://127.0.0.1:<port>/agents/<agent>`. It holds no secret. */
export function formatPdaResumeToken(binding: PdaBinding): string {
  return `${binding.baseUrl}/agents/${binding.agent}`;
}

const RESUME_TOKEN = /^(http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4})\/agents\/([^/]+)$/;

/** The binding a resume token names, or null when it is not a well-formed pda token. Strict: the same
 *  loopback and agent-name rules as the spec block, so a token can never name `main` or a remote host. */
export function parsePdaResumeToken(token: unknown): PdaBinding | null {
  if (typeof token !== "string") return null;
  const m = RESUME_TOKEN.exec(token);
  if (!m) return null;
  const [, baseUrl, agent] = m as unknown as [string, string, string];
  if (!isPdaLoopbackBaseUrl(baseUrl) || pdaAgentNameProblem(agent) !== null) return null;
  return { agent, baseUrl };
}

/** Review nit D4: restore resumes the TOKEN's binding. When the node's persisted spec binding
 *  (`nodes.pda_binding`, L2b) names another agent or URL, restore must say so rather than silently doing
 *  something other than the spec says. Returns the warning text, or null when they agree or the spec
 *  binding is unknown. L2a's pda resume branch emits it; pda has no fresh start, so the only rebind is to
 *  re-instantiate the seat. */
export function pdaRestoreBindingWarning(specBinding: PdaBinding | null, tokenBinding: PdaBinding): string | null {
  if (!specBinding) return null;
  if (specBinding.agent === tokenBinding.agent && specBinding.baseUrl === tokenBinding.baseUrl) return null;
  return `The seat's spec binds pda agent '${specBinding.agent}' at ${specBinding.baseUrl}, but its resume token names `
    + `'${tokenBinding.agent}' at ${tokenBinding.baseUrl}. Restore resumes '${tokenBinding.agent}' (the token), and messages `
    + `read for one agent are never sent to the other. To bind the seat to '${specBinding.agent}', re-instantiate the seat; `
    + `a pda seat has no fresh start.`;
}

/** Codes that hold the outbox head and need a person. */
export type PdaHeldCode = "pda_message_held" | "pda_agent_missing" | "pda_unauthorized";

/** The held codes, in one place for the sidecar parser, the hook mapping and the RSI permission-stall predicate. */
export const PDA_HELD_CODES: readonly PdaHeldCode[] = ["pda_message_held", "pda_agent_missing", "pda_unauthorized"];
const HELD_CODES: ReadonlySet<string> = new Set<PdaHeldCode>(PDA_HELD_CODES);

/** Is this subtype one of the codes the runner reports as a held message (`Notification/<code>`, OF-89)? The daemon
 *  maps exactly these, for a pda seat only, to needs_input. */
export function isPdaHeldCode(value: string | null | undefined): value is PdaHeldCode {
  return typeof value === "string" && HELD_CODES.has(value);
}

/** Why a fact's cost is what it is. `model_priced`: pi-ai's price × tokens, stored as given (a real 0 only
 *  with 0 tokens). `declared_zero_price`: the provider declares a zero price table, so a 0 for tokens > 0 says
 *  nothing about spend and is stored as NULL. `absent`: no usable cost. */
export type PdaCostBasis = "model_priced" | "declared_zero_price" | "absent";
export type PdaUsageOrigin = "own" | "other" | "unknown";

export interface PdaUsageTokens { input: number; output: number; cacheRead: number; cacheWrite: number }

/** One assistant entry's usage, as the runner posts it. Numbers and ids only: never text or tool output. */
export interface PdaUsageFact extends PdaUsageTokens {
  conversationId: string;
  entryId: string;
  entryTimestamp: string;
  kind: "assistant";
  provider: string | null;
  model: string | null;
  api: string | null;
  responseId: string | null;
  stopReason: string | null;
  costTotal: number | null;
  costBasis: PdaCostBasis;
  origin: PdaUsageOrigin;
}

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
  if (/^PI_CODING_AGENT_/.test(name)) return "is a Pi isolation variable, which the runner sets";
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
  if (providers.length > PI_MODEL_OVERRIDES_MAX_PROVIDERS) errors.push(`at most ${PI_MODEL_OVERRIDES_MAX_PROVIDERS} providers`);
  for (const provider of providers) {
    const providerRefusal = piModelOverrideKeyRefusal(provider);
    if (providerRefusal) { errors.push(`provider name ${JSON.stringify(provider)} ${providerRefusal}`); continue; }
    const models = value[provider];
    if (!isPlainRecord(models) || Object.keys(models).length === 0) { errors.push(`${provider}: must be a non-empty mapping of model -> { contextWindow }`); continue; }
    if (Object.keys(models).length > PI_MODEL_OVERRIDES_MAX_MODELS) errors.push(`${provider}: at most ${PI_MODEL_OVERRIDES_MAX_MODELS} models`);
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
        else if (w > PI_MODEL_OVERRIDE_MAX_CONTEXT_WINDOW) errors.push(`${at}.contextWindow: at most ${PI_MODEL_OVERRIDE_MAX_CONTEXT_WINDOW}`);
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
    const models: Record<string, { contextWindow: number }> = {};
    for (const model of Object.keys(input[provider]!).sort()) models[model] = { contextWindow: input[provider]![model]!.contextWindow };
    out[provider] = models;
  }
  return out;
}
