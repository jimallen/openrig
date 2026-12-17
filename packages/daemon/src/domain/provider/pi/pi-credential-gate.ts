// workspaces-pocg.37 (F620, Q606): Pure domain Pi credential classification, fail-closed launch gate,
// sticky runtime taint, and OpenRouter charge provenance decisions.
// Zero node:fs, zero fs.Stats, zero errno strings, zero process.env reads.
import path from "node:path";
import { setOff } from "../../active-occupant.js";
import type { Clock } from "../../time-values.js";
import { PI_PROVIDER_ENV_VARS, providerFromModel } from "./pi-provider-env.js";

/** Domain-words outcome of reading one Pi metadata file (auth.json, models.json, settings.json). */
export type PiMetadataRead =
  | { readonly kind: "read"; readonly content: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

export type PiMetadataReader = (file: string) => PiMetadataRead;

/** The version from `pi --version` output (the same shapes piVersionNotice accepts), "pi " and "v" dropped, or undefined: "1.4.0",
 *  or "1.8.0-rc.1" whole. A pre-release or build suffix is kept, because it is not the release a credential table was measured on:
 *  the table lookup is exact, so such a Pi gets no table and is exempt with the measuring message (3pjo review F1). */
export function piVersionNumber(output: string): string | undefined {
  return /^(?:pi\s+)?v?(\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][\w.-]{1,40})?)$/i.exec(output.trim())?.[1];
}

type JsonObject = Record<string, unknown> & Partial<Record<"access" | "apiKey" | "baseUrl" | "expires" | "headers" | "key" | "modelOverrides" | "models" | "providers" | "refresh" | "type", unknown>>;
function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a models.json provider entry can change how Pi authenticates for that provider (Pi 1.3.0
 *  provider-composer.js): a key, OAuth, headers, an auth header, or a base URL (where the key is sent), on the
 *  entry or on any of its custom models or model overrides. An entry that only adds or adjusts models without
 *  these keeps the inherited credential (for OpenRouter, the environment key). */
export function providerEntryAuth(entry: unknown): "none" | "bearing" | "unknown" {
  if (!object(entry)) return "unknown";
  if (["apiKey", "oauth", "headers", "authHeader", "baseUrl"].some((field) => entry[field] !== undefined)) return "bearing";
  const carries = (model: unknown): "none" | "bearing" | "unknown" =>
    !object(model) ? "unknown" : model.baseUrl !== undefined || model.headers !== undefined ? "bearing" : "none";
  const parts: ("none" | "bearing" | "unknown")[] = [];
  if (entry.models !== undefined) {
    if (!Array.isArray(entry.models)) return "unknown";
    parts.push(...entry.models.map(carries));
  }
  if (entry.modelOverrides !== undefined) {
    if (!object(entry.modelOverrides)) return "unknown";
    parts.push(...Object.values(entry.modelOverrides).map(carries));
  }
  return parts.includes("bearing") ? "bearing" : parts.includes("unknown") ? "unknown" : "none";
}

/** Pi 1.3.0 parses models.json as JSON.parse(stripJsonComments(stripBom(text))) (model-config.js, utils/json.js):
 *  `//` line comments outside strings and trailing commas are removed. The same here, so a file Pi reads is read. */
export function parsePiModelsJson(text: string): unknown {
  const stripped = text.replace(/^\uFEFF/, "")
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m.startsWith('"') ? m : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail: string | undefined) => tail ?? (m.startsWith('"') ? m : ""));
  return JSON.parse(stripped);
}

export type PiCredentialSource =
  | { kind: "stored-sign-in" | "stored-key" | "models-key"; provider: string }
  | { kind: "managed-env"; provider: string; envVar: string }
  | { kind: "none"; provider: string; envVar: string | undefined }
  | { kind: "unknown" };

/**
 * Pure domain classifier for which credential Pi will resolve for a provider in the managed child
 * environment and agent directory, in Pi's own order: auth.json -> models.json -> PI_PROVIDER_ENV_VARS.
 */
export function piCredentialSourceWith(opts: {
  model?: string | undefined;
  agentDir: string;
  env: Readonly<Record<string, string | undefined>>;
  readMetadata: PiMetadataReader;
}): PiCredentialSource {
  const provider = providerFromModel(opts.model);
  if (!provider || !/^[a-z0-9-]{1,64}$/i.test(provider)) return { kind: "unknown" };
  const readObject = (name: string): JsonObject => {
    const res = opts.readMetadata(path.join(opts.agentDir, name));
    if (res.kind === "absent") return {};
    if (res.kind === "unreadable") throw new Error("Unreadable metadata");
    const text = res.content;
    if (text.length > 1024 * 1024) throw new Error("Unbounded metadata");
    const value: unknown = name === "models.json" ? parsePiModelsJson(text) : JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!object(value)) throw new Error("Unknown metadata");
    return value;
  };
  // Literal keys can be observed without evaluating Pi's $ENV/!command
  // language. Those forms are unknown here, never executed or printed.
  const literalKey = (value: unknown): boolean => typeof value === "string"
    && value.trim().length > 0 && !value.startsWith("!") && !value.includes("$");
  try {
    const auth = readObject("auth.json")[provider];
    if (auth !== undefined) {
      if (!object(auth)) return { kind: "unknown" };
      if (auth.type === "oauth" && typeof auth.access === "string" && auth.access.length > 0
        && typeof auth.refresh === "string" && auth.refresh.length > 0 && typeof auth.expires === "number") {
        return { kind: "stored-sign-in", provider };
      }
      if (auth.type === "api_key" && literalKey(auth.key)) return { kind: "stored-key", provider };
      return { kind: "unknown" };
    }
    const models = readObject("models.json");
    if (models.providers !== undefined && !object(models.providers)) return { kind: "unknown" };
    const custom = object(models.providers) ? models.providers[provider] : undefined;
    // An entry that can't change authentication keeps the inherited credential: fall through to it.
    if (custom !== undefined && providerEntryAuth(custom) !== "none") {
      if (!object(custom) || !literalKey(custom.apiKey)) return { kind: "unknown" };
      return { kind: "models-key", provider };
    }
    const key = Object.hasOwn(PI_PROVIDER_ENV_VARS, provider) ? PI_PROVIDER_ENV_VARS[provider] : undefined;
    if (key && opts.env[key]?.trim()) return { kind: "managed-env", provider, envVar: key };
    return { kind: "none", provider, envVar: key };
  } catch {
    // Parse/read errors may include secrets. Do not report their message.
    return { kind: "unknown" };
  }
}

/** Advisory launch notice from a classified {@link PiCredentialSource}. */
export function formatPiCredentialNotice(source: PiCredentialSource): string {
  const unknown = "Pi credential status unknown; launch continues. The managed seat may use saved model settings, dynamic credentials or a provider extension. Default Pi logins are not automatically shared.";
  switch (source.kind) {
    case "unknown": return unknown;
    case "stored-sign-in": return `Pi stored sign-in present for ${source.provider}; validity and refresh are unverified. Launch continues.`;
    case "stored-key": return `Pi stored provider key present for ${source.provider}; validity is unverified. Launch continues.`;
    case "models-key": return `Pi model configuration has a provider key for ${source.provider}; validity is unverified. Launch continues.`;
    case "managed-env": return `Pi provider key present in the managed environment for ${source.provider}; validity is unverified. Launch continues.`;
    case "none": {
      const fix = source.envVar
        ? `Set ${source.envVar} in the daemon environment and add its name to recovery.provider_auth_env_allowlist, then have the operator restart the daemon and relaunch the seat, or sign in using this seat's PI_CODING_AGENT_DIR.`
        : "Configure this provider in the seat's PI_CODING_AGENT_DIR (auth.json or models.json), or sign in to Pi using that directory.";
      return `No stored sign-in or provider key was found for Pi provider ${source.provider} in this managed seat. ${fix} Pi may resolve another credential source; launch continues. Default Pi logins are not automatically shared.`;
    }
  }
}

export function piCredentialNoticeWith(opts: {
  model?: string | undefined;
  agentDir: string;
  env: Readonly<Record<string, string | undefined>>;
  readMetadata: PiMetadataReader;
}): string {
  return formatPiCredentialNotice(piCredentialSourceWith(opts));
}

export type PiCredentialTable = Readonly<Record<string, readonly string[]>>;

const PI_1_4_0_CREDENTIAL_ENV: PiCredentialTable = {
  "github-copilot": ["COPILOT_GITHUB_TOKEN"],
  anthropic: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_IDENTITY_TOKEN_FILE"],
  "openai-codex": [],
  "ant-ling": ["ANT_LING_API_KEY"],
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_CN_API_KEY"],
  "qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  azure: ["AZURE_OPENAI_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  google: ["GEMINI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  xai: ["XAI_API_KEY"],
  typesafe: ["TYPESAFE_API_KEY"],
  radius: ["RADIUS_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
  zai: ["ZAI_API_KEY"],
  "zai-coding-cn": ["ZAI_CODING_CN_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  "minimax-cn": ["MINIMAX_CN_API_KEY"],
  moonshotai: ["MOONSHOT_API_KEY"],
  "moonshotai-cn": ["MOONSHOT_API_KEY"],
  huggingface: ["HF_TOKEN"],
  fireworks: ["FIREWORKS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  baseten: ["BASETEN_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  "opencode-go": ["OPENCODE_API_KEY"],
  "kimi-coding": ["KIMI_API_KEY"],
  meta: ["META_API_KEY"],
  "cloudflare-workers-ai": ["CLOUDFLARE_API_KEY", "CLOUDFLARE_ACCOUNT_ID"],
  "cloudflare-ai-gateway": ["CLOUDFLARE_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"],
  xiaomi: ["XIAOMI_API_KEY"],
  "xiaomi-token-plan-cn": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
  "xiaomi-token-plan-ams": ["XIAOMI_TOKEN_PLAN_AMS_API_KEY"],
  "xiaomi-token-plan-sgp": ["XIAOMI_TOKEN_PLAN_SGP_API_KEY"],
};

/** workspaces-3pjo: Pi 1.8.0, measured the same way (scripts/measure-pi-credential-env.mjs). */
const PI_1_8_0_CREDENTIAL_ENV: PiCredentialTable = {
  ...PI_1_4_0_CREDENTIAL_ENV,
  "qwen-token-plan": ["QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-cn": ["QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
  "qwen-token-plan-individual": ["QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_API_KEY"],
  "qwen-token-plan-individual-cn": ["QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY", "QWEN_TOKEN_PLAN_CN_API_KEY"],
};

export const PI_CREDENTIAL_TABLES: Readonly<Record<string, PiCredentialTable>> = {
  "1.4.0": PI_1_4_0_CREDENTIAL_ENV,
  "1.8.0": PI_1_8_0_CREDENTIAL_ENV,
};
export const PI_CREDENTIAL_TABLE_PI_VERSIONS: readonly string[] = Object.keys(PI_CREDENTIAL_TABLES);
const PI_NEWEST_CREDENTIAL_TABLE = PI_1_8_0_CREDENTIAL_ENV;

export type PiCredentialLaunchGate =
  | { action: "proceed" }
  | { action: "refuse"; message: string }
  | { action: "exempt"; message: string };

const PI_CREDENTIAL_ENV_NOTE: Readonly<Record<string, string>> = {
  anthropic: " (Pi's workload identity federation needs ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_IDENTITY_TOKEN_FILE together)",
  "cloudflare-workers-ai": " (Pi needs CLOUDFLARE_API_KEY and CLOUDFLARE_ACCOUNT_ID together)",
  "cloudflare-ai-gateway": " (Pi needs CLOUDFLARE_API_KEY, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_GATEWAY_ID together)",
};

export function piCredentialLaunchGate(
  source: PiCredentialSource,
  extensions: PiCredentialEvidence["extensions"],
  agentDir: string,
  env: Readonly<Record<string, string | undefined>> = {},
  piVersion?: () => string | undefined,
): PiCredentialLaunchGate {
  if (source.kind !== "none") return { action: "proceed" };
  const provider = source.provider;
  const [first, ...others] = Object.values(PI_CREDENTIAL_TABLES).flatMap((table) => {
    const names = Object.hasOwn(table, provider) ? table[provider] : undefined;
    return names === undefined ? [] : [names];
  });
  if (first === undefined) return { action: "proceed" };
  const exemptByEnv = (name: string): PiCredentialLaunchGate => ({ action: "exempt", message: `No stored sign-in or models.json key was found for Pi provider ${provider}, but ${name} is present in the seat's environment (for example through env_passthrough), which Pi reads for this provider; validity is unverified. Launch continues.` });
  const readByEvery = first.filter((name) => others.every((names) => names.includes(name)));
  const presentForEvery = readByEvery.find((name) => !!env[name]?.trim());
  if (presentForEvery !== undefined) return exemptByEnv(presentForEvery);
  if (extensions !== "none") {
    return { action: "exempt", message: `No stored sign-in or provider key was found for Pi provider ${provider}, but ${extensions === "present" ? "a Pi extension is configured" : "this seat's Pi extension configuration could not be read"} and may supply the credential, so the launch is not refused.` };
  }
  let table = PI_NEWEST_CREDENTIAL_TABLE;
  if (piVersion !== undefined) {
    const version = piVersion();
    const measured = version !== undefined && Object.hasOwn(PI_CREDENTIAL_TABLES, version) ? PI_CREDENTIAL_TABLES[version] : undefined;
    if (measured === undefined) {
      return { action: "exempt", message: `No stored sign-in or provider key was found for Pi provider ${provider}, but the refusal tables were measured on Pi ${PI_CREDENTIAL_TABLE_PI_VERSIONS.join(" and ")} and this seat's Pi is ${version ?? "of unknown version"}, so the launch is not refused. The table needs measuring for this Pi (scripts/measure-pi-credential-env.mjs; docs/reference/pi-operator-login.md).` };
    }
    table = measured;
  }
  const piEnv = Object.hasOwn(table, provider) ? table[provider] : undefined;
  if (piEnv === undefined) return { action: "proceed" };
  const present = piEnv.find((name) => !!env[name]?.trim());
  if (present !== undefined) return exemptByEnv(present);
  const viaEnv = piEnv.length > 0 ? `, or pass ${piEnv.join(" or ")} through the member's env_passthrough${PI_CREDENTIAL_ENV_NOTE[provider] ?? ""}` : "";
  const own = source.envVar ? `set ${source.envVar} in the daemon environment and add its name to recovery.provider_auth_env_allowlist` : `sign in for this seat (run Pi once with PI_CODING_AGENT_DIR=${agentDir} and /login ${provider})`;
  return { action: "refuse", message: `No Pi credential for provider ${provider} in this managed seat; the launch is refused before Pi starts. Fix: set pi.operator_login_dir to the operator's Pi agent folder (${setOff("rig config set pi.operator_login_dir <folder>")}) and relaunch the seat${viaEnv}, or ${own}.` };
}

export interface PiCredentialEvidence {
  at: number;
  source: PiCredentialSource;
  extensions: "none" | "present" | "unknown";
  modelsOpenRouterEntry: "none" | "present" | "unknown";
  fingerprint: string;
}

export function piCredentialEvidenceWith(opts: {
  agentDir: string;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  clock: Clock;
  statId: (file: string) => string;
  listDir: (dir: string) => string[];
  readMetadata: PiMetadataReader;
}): PiCredentialEvidence {
  const at = Date.parse(opts.clock.now());
  const files = ["auth.json", "models.json", "settings.json"].map((name) => path.join(opts.agentDir, name))
    .concat(path.join(opts.cwd, ".pi", "settings.json"));
  const dirs = [path.join(opts.agentDir, "extensions"), path.join(opts.cwd, ".pi", "extensions")];
  let extensions: PiCredentialEvidence["extensions"] = "none";
  let modelsOpenRouterEntry: PiCredentialEvidence["modelsOpenRouterEntry"] = "none";
  const modelsRead = opts.readMetadata(path.join(opts.agentDir, "models.json"));
  if (modelsRead.kind === "unreadable") {
    modelsOpenRouterEntry = "unknown";
  } else if (modelsRead.kind === "read") {
    try {
      if (modelsRead.content.length > 1024 * 1024) throw new Error("Unbounded metadata");
      const models: unknown = parsePiModelsJson(modelsRead.content);
      if (!object(models)) throw new Error("Unknown metadata");
      if (models.providers !== undefined) {
        if (!object(models.providers)) throw new Error("Unknown metadata");
        if (Object.hasOwn(models.providers, "openrouter")) {
          const auth = providerEntryAuth(models.providers["openrouter"]);
          modelsOpenRouterEntry = auth === "bearing" ? "present" : auth === "unknown" ? "unknown" : "none";
        }
      }
    } catch {
      modelsOpenRouterEntry = "unknown";
    }
  }
  const parts: string[] = [];
  try {
    for (const file of files) parts.push(`${file}=${opts.statId(file)}`);
    for (const dir of dirs) {
      const names = opts.listDir(dir).sort();
      parts.push(`${dir}/=${names.join("|")}`);
      if (names.length > 0) extensions = "present";
    }
    for (const file of files.slice(2)) {
      const read = opts.readMetadata(file);
      if (read.kind === "absent") continue;
      if (read.kind === "unreadable") throw new Error("Unreadable settings");
      if (read.content.length > 1024 * 1024) throw new Error("Unbounded metadata");
      const settings: unknown = JSON.parse(read.content.replace(/^\uFEFF/, ""));
      if (!object(settings)) throw new Error("Unknown metadata");
      for (const key of ["packages", "extensions"]) {
        const value = settings[key];
        if (value === undefined || (Array.isArray(value) && value.length === 0)) continue;
        extensions = "present";
      }
    }
  } catch {
    extensions = "unknown";
  }
  return {
    at,
    source: piCredentialSourceWith({ model: "openrouter/charge-lookup", agentDir: opts.agentDir, env: opts.env, readMetadata: opts.readMetadata }),
    extensions,
    modelsOpenRouterEntry,
    fingerprint: parts.join("\n"),
  };
}

export function credentialTaint(e: PiCredentialEvidence): { sticky: string } | null {
  const when = new Date(e.at).toISOString();
  const kept = "and Pi keeps what it loaded until it restarts or reloads";
  if (e.extensions === "present") return { sticky: `a Pi extension was configured when observed at ${when}, ${kept}` };
  if (e.modelsOpenRouterEntry === "present" || e.source.kind === "models-key") {
    return { sticky: `models.json had a credential-bearing OpenRouter provider entry when observed at ${when}, ${kept}` };
  }
  if (e.extensions === "unknown") return { sticky: `Pi's extension configuration couldn't be checked when observed at ${when}, ${kept}` };
  if (e.modelsOpenRouterEntry === "unknown") return { sticky: `models.json couldn't be checked for an OpenRouter entry when observed at ${when}, ${kept}` };
  if (e.source.kind === "unknown") return { sticky: `Pi's OpenRouter credential source couldn't be classified when observed at ${when}, ${kept}` };
  return null;
}

export function judgeChargeProvenance(
  before: PiCredentialEvidence | null,
  after: PiCredentialEvidence,
  entryTimestamp: string,
): { ok: true; credentialSource: string } | { ok: false; reason: string } {
  const t = Date.parse(entryTimestamp);
  if (!before || Number.isNaN(t) || t <= before.at) {
    return { ok: false, reason: "made before this runner observed Pi's credential; the credential it used is unknown" };
  }
  for (const e of [before, after]) {
    if (e.source.kind !== "managed-env" || e.source.provider !== "openrouter") {
      return { ok: false, reason: `Pi's OpenRouter credential around the request was ${e.source.kind}, not the key OpenRig forwarded` };
    }
    if (e.extensions !== "none") {
      return { ok: false, reason: e.extensions === "present"
        ? "a Pi extension is configured and could have supplied the credential"
        : "Pi's extension configuration couldn't be checked" };
    }
    if (e.modelsOpenRouterEntry !== "none") {
      return { ok: false, reason: e.modelsOpenRouterEntry === "present"
        ? "models.json has a credential-bearing OpenRouter entry"
        : "models.json couldn't be checked for an OpenRouter entry" };
    }
  }
  if (before.fingerprint !== after.fingerprint) return { ok: false, reason: "Pi's credential or extension files changed around the request" };
  const envVar = before.source.kind === "managed-env" ? before.source.envVar : "OPENROUTER_API_KEY";
  return { ok: true, credentialSource: `${envVar} (forwarded by OpenRig; Pi's credential observed before and after the request)` };
}
