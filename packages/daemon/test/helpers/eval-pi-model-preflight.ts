/**
 * workspaces-8z5r3: a zero-token check, before any pi arm starts, that the pinned pi model resolves in the environment a
 * pi arm actually gets. The U7e live run lost its whole pi arm at launch (`Model "ollamacloud/glm-5.2" not found`) although
 * the operator's own `pi --list-models` listed it: the provider was defined by an operator Pi extension, and an arm's Pi
 * runs with a seat-private PI_CODING_AGENT_DIR that holds only what the runner links into it.
 *
 * The check builds that seat agent dir the way the pane runner does (`piSeatPaths`, `linkPiOperatorLogin`,
 * `piSeatCredentialRefusal`), builds the child environment with the runner's own `buildPiChildEnv`, and runs
 * `pi --offline --list-models <model id>` in it: no request to any provider, so no tokens. Pi exits 0 when it lists no
 * models at all ("No models available"), so the exit status is never trusted: the pinned provider and model id must be a
 * row of the listing.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { linkPiOperatorLogin, piSeatCredentialRefusal } from "../../src/adapters/pi-operator-login.js";
import { buildPiChildEnv, piSeatPaths } from "../../src/adapters/pi-runner-protocol.js";

/** One row of `pi --list-models`: the provider and model id columns. */
export interface PiListedModel {
  readonly provider: string;
  readonly model: string;
}

/**
 * The rows of a `pi --list-models` table (header `provider  model  ...`). Output with no such header (for example
 * "No models available") has no rows.
 */
export function parsePiListedModels(output: string): PiListedModel[] {
  const lines = output.split(/\r?\n/);
  const header = lines.findIndex((line) => /^\s*provider\s+model\b/.test(line));
  if (header < 0) return [];
  const rows: PiListedModel[] = [];
  for (const line of lines.slice(header + 1)) {
    const [provider, model] = line.trim().split(/\s+/);
    if (provider && model) rows.push({ provider, model });
  }
  return rows;
}

/** The provider (before the first `/`) and model id (after it) of a pinned pi model, or null when it has no such form. */
export function splitPiPinnedModel(pinned: string): PiListedModel | null {
  const slash = pinned.indexOf("/");
  if (slash <= 0 || slash === pinned.length - 1) return null;
  return { provider: pinned.slice(0, slash), model: pinned.slice(slash + 1) };
}

export interface PiListModelsResult {
  readonly exitCode: number | null;
  readonly output: string;
}

/** Runs `pi` with the given argv and environment, returning its exit code and combined output. */
export type PiListModelsRunner = (args: readonly string[], env: Record<string, string>) => Promise<PiListModelsResult>;

/** The real runner: `pi` found on the child environment's PATH, 30 s bound. */
export const runPiListModels: PiListModelsRunner = (args, env) =>
  new Promise((resolve) => {
    execFile("pi", [...args], { env, timeout: 30_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : null;
      resolve({ exitCode: code, output: `${stdout}${stderr}` });
    });
  });

export interface PiModelPreflightInput {
  readonly pinnedModel: string;
  /** `pi.operator_login_dir` as the arm's private daemon is configured (undefined = none). */
  readonly operatorLoginDir: string | undefined;
  /** The arm's `pi.link_operator_models`. */
  readonly linkOperatorModels: boolean;
  /** The environment the arm's pi runner starts from (its HOME and PATH reach Pi through `buildPiChildEnv`). */
  readonly parentEnv: Readonly<Record<string, string | undefined>>;
  readonly runListModels?: PiListModelsRunner;
  /** Parent directory for the temporary seat state (default: the OS temp dir). */
  readonly tempParent?: string;
}

export type PiModelPreflightOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const PREFLIGHT_SESSION = "eval-pi-model-preflight";

/** Whether the pinned pi model resolves in a pi arm's environment, or why not. Removes its temporary seat state. */
export async function piModelPreflight(input: PiModelPreflightInput): Promise<PiModelPreflightOutcome> {
  const wanted = splitPiPinnedModel(input.pinnedModel);
  if (!wanted) {
    return { ok: false, reason: `pi_model_unresolvable: the pinned pi model "${input.pinnedModel}" is not of the form <provider>/<model>` };
  }
  const stateRoot = mkdtempSync(path.join(input.tempParent ?? os.tmpdir(), "eval-pi-preflight-"));
  try {
    const paths = piSeatPaths(stateRoot, PREFLIGHT_SESSION);
    mkdirSync(paths.agentDir, { recursive: true });
    mkdirSync(paths.sessionsDir, { recursive: true });
    const linked = linkPiOperatorLogin({
      stateRoot,
      agentDir: paths.agentDir,
      sessionName: PREFLIGHT_SESSION,
      operatorDir: input.operatorLoginDir,
      linkModels: input.linkOperatorModels,
    });
    if (!linked.ok) return { ok: false, reason: `pi_model_unresolvable: operator login: ${linked.error}` };
    const credentialRefusal = piSeatCredentialRefusal(paths.agentDir, input.operatorLoginDir);
    if (credentialRefusal) return { ok: false, reason: `pi_model_unresolvable: ${credentialRefusal}` };
    const env = buildPiChildEnv(input.parentEnv, { agentDir: paths.agentDir, sessionsDir: paths.sessionsDir, model: input.pinnedModel });
    env["PI_OFFLINE"] = "1";
    const run = input.runListModels ?? runPiListModels;
    const result = await run(["--offline", "--list-models", wanted.model], env);
    const rows = parsePiListedModels(result.output);
    if (rows.some((row) => row.provider === wanted.provider && row.model === wanted.model)) return { ok: true };
    const listed = rows.length === 0 ? "no models" : rows.map((row) => `${row.provider}/${row.model}`).join(", ");
    return {
      ok: false,
      reason: `pi_model_unresolvable: ${input.pinnedModel} is not listed by pi in the arm's environment (exit ${String(result.exitCode)}; listed: ${listed}). `
        + `The arm's Pi sees only what the runner links into its agent dir: auth.json and, with link_operator_models, models.json from `
        + `${input.operatorLoginDir ?? "<no pi.operator_login_dir>"}; operator Pi extensions are not loaded. Define the provider in that folder's models.json `
        + "(an apiKey written as a !command or $VAR, never the key), or point OPENRIG_PI_OPERATOR_LOGIN_DIR at an eval Pi folder that does.",
    };
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
}
