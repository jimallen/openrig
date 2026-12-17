import { requirePresent } from "./helpers/require-present.js";
// workspaces-8z5r3: the pinned pi model must resolve in a pi arm's environment before any arm starts (zero tokens).
// U7e lost its whole pi arm at launch: `Model "ollamacloud/glm-5.2" not found`, with the operator's own pi listing it.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePiListedModels, piModelPreflight, type PiListModelsRunner } from "./helpers/eval-pi-model-preflight.js";
import type { LiveArmRunContext } from "./helpers/eval-paired-rig-driver.js";
import { RigPairedArmDriver } from "./helpers/eval-paired-rig-driver.js";
import { runPairedEvals } from "./helpers/eval-paired-runner.js";
import type { PairedEvalCase } from "./helpers/eval-paired-schema.js";

const LISTED = "provider     model    context  max-out  thinking  images\nollamacloud  glm-5.2  1M       131.1K   yes       no    \n";
const NONE = "Warning: No models available. Use /login to log into a provider via OAuth or API key.\nNo models available.\n";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(path.join(os.tmpdir(), "eval-pi-preflight-test-")); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

function operatorDir(files: { auth?: boolean; models?: string }): string {
  const dir = path.join(tmp, "operator-pi");
  mkdirSync(dir, { recursive: true });
  if (files.auth !== false) writeFileSync(path.join(dir, "auth.json"), "{}", { mode: 0o600 });
  if (files.models !== undefined) writeFileSync(path.join(dir, "models.json"), files.models, { mode: 0o600 });
  return dir;
}

describe("parsePiListedModels", () => {
  it("reads the provider and model columns of every row", () => {
    expect(parsePiListedModels(`${LISTED}anthropic    claude-x 200K  64K  yes  yes\n`)).toEqual([
      { provider: "ollamacloud", model: "glm-5.2" },
      { provider: "anthropic", model: "claude-x" },
    ]);
  });

  it("has no rows for pi's empty answer", () => {
    expect(parsePiListedModels(NONE)).toEqual([]);
  });
});

describe("piModelPreflight with a fake pi", () => {
  it("passes when the pinned provider and model are a row, asking pi offline for the model id in the runner's env", async () => {
    const calls: { args: readonly string[]; env: Record<string, string>; agentEntries: string[] }[] = [];
    const run: PiListModelsRunner = (args, env) => {
      const agentDir = env["PI_CODING_AGENT_DIR"] ?? "";
      const auth = path.join(agentDir, "auth.json");
      calls.push({ args, env, agentEntries: existsSync(auth) && lstatSync(auth).isSymbolicLink() ? [readlinkSync(auth)] : [] });
      return Promise.resolve({ exitCode: 0, output: LISTED });
    };
    const dir = operatorDir({});
    const outcome = await piModelPreflight({
      pinnedModel: "ollamacloud/glm-5.2",
      operatorLoginDir: dir,
      linkOperatorModels: false,
      parentEnv: { PATH: "/usr/bin:/bin", HOME: tmp, OPENRIG_SEAT_CREDENTIAL: undefined },
      runListModels: run,
      tempParent: tmp,
    });
    expect(outcome).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(requirePresent(calls[0]).args).toEqual(["--offline", "--list-models", "glm-5.2"]);
    expect(requirePresent(calls[0]).env["PI_OFFLINE"]).toBe("1");
    expect(requirePresent(calls[0]).env["HOME"]).toBe(tmp);
    expect(requirePresent(calls[0]).env["PI_CODING_AGENT_DIR"]).toMatch(/eval-pi-model-preflight\/agent$/);
    expect(requirePresent(calls[0]).agentEntries).toEqual([path.join(dir, "auth.json")]);
    expect(existsSync(path.dirname(path.dirname(requirePresent(requirePresent(calls[0]).env["PI_CODING_AGENT_DIR"])))), "the temporary seat state is removed").toBe(false);
  });

  it("refuses pi's empty answer although pi exits 0, naming the model and the fix", async () => {
    const outcome = await piModelPreflight({
      pinnedModel: "ollamacloud/glm-5.2",
      operatorLoginDir: operatorDir({}),
      linkOperatorModels: false,
      parentEnv: { PATH: "/usr/bin:/bin", HOME: tmp },
      runListModels: () => Promise.resolve({ exitCode: 0, output: NONE }),
      tempParent: tmp,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("not reached: asserted above");
    expect(outcome.reason).toMatch(/^pi_model_unresolvable: ollamacloud\/glm-5\.2 is not listed by pi in the arm's environment \(exit 0; listed: no models\)/);
    expect(outcome.reason).toContain("models.json");
  });

  it("refuses the model id listed under another provider", async () => {
    const outcome = await piModelPreflight({
      pinnedModel: "otherprov/glm-5.2",
      operatorLoginDir: undefined,
      linkOperatorModels: false,
      parentEnv: { PATH: "/usr/bin:/bin", HOME: tmp },
      runListModels: () => Promise.resolve({ exitCode: 0, output: LISTED }),
      tempParent: tmp,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("not reached: asserted above");
    expect(outcome.reason).toContain("listed: ollamacloud/glm-5.2)");
  });

  it("refuses a pinned model with no provider, without running pi", async () => {
    const run = vi.fn<PiListModelsRunner>();
    const outcome = await piModelPreflight({ pinnedModel: "glm-5.2", operatorLoginDir: undefined, linkOperatorModels: false, parentEnv: {}, runListModels: run, tempParent: tmp });
    expect(outcome).toEqual({ ok: false, reason: 'pi_model_unresolvable: the pinned pi model "glm-5.2" is not of the form <provider>/<model>' });
    expect(run).not.toHaveBeenCalled();
  });

  it("links models.json when the arm declares link_operator_models", async () => {
    let modelsLink: string | null = null;
    const dir = operatorDir({ models: '{"providers":{}}' });
    await piModelPreflight({
      pinnedModel: "ollamacloud/glm-5.2",
      operatorLoginDir: dir,
      linkOperatorModels: true,
      parentEnv: { PATH: "/usr/bin:/bin", HOME: tmp },
      runListModels: (_args, env) => {
        const file = path.join(env["PI_CODING_AGENT_DIR"] ?? "", "models.json");
        modelsLink = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null;
        return Promise.resolve({ exitCode: 0, output: LISTED });
      },
      tempParent: tmp,
    });
    expect(modelsLink).toBe(path.join(dir, "models.json"));
  });
});

describe("the paired run refuses before any pi arm when the pinned pi model does not resolve", () => {
  const piCase: PairedEvalCase = {
    kind: "paired",
    id: "pi-case",
    name: "pi model preflight",
    prompt: "noop",
    fixtureRepo: "repo",
    runtimes: ["pi"],
    repetitions: 1,
    arms: [
      { id: "edg_off", includeEdgSkill: false },
      { id: "edg_on", includeEdgSkill: true },
    ],
    acceptance: { argv: ["node", "-e", "process.exit(0)"], timeoutMs: 5_000, expectExitCode: 0, expectFiles: [] },
  };

  it("starts no arm and names pi_model_unresolvable (the U7e launch failure, caught before tokens)", async () => {
    mkdirSync(path.join(tmp, "repo"), { recursive: true });
    const launched: LiveArmRunContext[] = [];
    const driver = new RigPairedArmDriver({
      fixtureReposRoot: tmp,
      parentEnv: { PATH: "/usr/bin:/bin", HOME: tmp },
      liveArmDeps: { piOperatorLoginDir: operatorDir({}) },
      runPiListModels: () => Promise.resolve({ exitCode: 0, output: NONE }),
      runIsolatedRigArm(ctx) {
        launched.push(ctx);
        return Promise.reject(new Error('pi launch failed: Model "ollamacloud/glm-5.2" not found'));
      },
    });
    await expect(runPairedEvals({
      cases: [piCase],
      driver,
      ledger: { measure: vi.fn() },
      pinnedModels: { pi: "ollamacloud/glm-5.2" },
      includedRuntimes: ["pi"],
    })).rejects.toThrow(/RigPairedArmDriver: pi arms refused: pi_model_unresolvable: ollamacloud\/glm-5\.2 is not listed/);
    expect(launched).toEqual([]);
  });

  it("checks with the operator folder and models.json link the arms get, and passes when the model is listed", async () => {
    mkdirSync(path.join(tmp, "repo"), { recursive: true });
    const dir = operatorDir({ models: '{"providers":{}}' });
    const seen: { auth: string | null; models: string | null }[] = [];
    const linkOf = (file: string): string | null => (existsSync(file) && lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null);
    const driver = new RigPairedArmDriver({
      fixtureReposRoot: tmp,
      parentEnv: { PATH: "/usr/bin:/bin", HOME: tmp },
      liveArmDeps: { piOperatorLoginDir: dir },
      runPiListModels: (_args, env) => {
        const agentDir = env["PI_CODING_AGENT_DIR"] ?? "";
        seen.push({ auth: linkOf(path.join(agentDir, "auth.json")), models: linkOf(path.join(agentDir, "models.json")) });
        return Promise.resolve({ exitCode: 0, output: LISTED });
      },
    });
    await driver.preflight(["pi"], { pi: "ollamacloud/glm-5.2" });
    expect(seen).toEqual([{ auth: path.join(dir, "auth.json"), models: path.join(dir, "models.json") }]);
  });
});

function piOnPath(): boolean {
  try {
    execFileSync("pi", ["--version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

// Real Pi, zero tokens: `--offline --list-models` sends no request. The provider is a fake on a dead loopback port whose
// key is a `!command` (never run by a listing). Needs `pi` on PATH: skipped, naming that condition, without it.
describe.skipIf(!piOnPath())("piModelPreflight with the real pi (needs pi on PATH; offline, zero tokens)", () => {
  const MODELS = JSON.stringify({
    providers: {
      evalfake: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "!true", models: [{ id: "m1" }] },
    },
  });
  const realEnv = (): Record<string, string | undefined> => ({ PATH: process.env["PATH"], HOME: path.join(tmp, "home") });

  it("resolves a provider the operator folder's linked models.json defines", async () => {
    mkdirSync(path.join(tmp, "home"), { recursive: true });
    const outcome = await piModelPreflight({ pinnedModel: "evalfake/m1", operatorLoginDir: operatorDir({ models: MODELS }), linkOperatorModels: true, parentEnv: realEnv(), tempParent: tmp });
    expect(outcome).toEqual({ ok: true });
  });

  it("refuses it when the folder has only auth.json (sparky's shape at U7e), though pi exits 0", async () => {
    mkdirSync(path.join(tmp, "home"), { recursive: true });
    const outcome = await piModelPreflight({ pinnedModel: "evalfake/m1", operatorLoginDir: operatorDir({}), linkOperatorModels: false, parentEnv: realEnv(), tempParent: tmp });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("not reached: asserted above");
    expect(outcome.reason).toMatch(/^pi_model_unresolvable: evalfake\/m1 is not listed by pi in the arm's environment \(exit 0; listed: no models\)/);
  });
});
