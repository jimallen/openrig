// workspaces-pocg.37 (F620, Q606): Pure domain rules for Pi operator-login symlinking and Pi seat credential refusal
// (shaped after Codex's `seatLinkRefusal` in domain/provider/codex/codex-seat-home.ts).
// Zero node:fs, zero fs.Stats, zero errno strings, zero process.* reads.
import nodePath from "node:path";
import { setOff } from "../../active-occupant.js";
import {
  PI_AUTH_POLICY,
  PI_MODELS_POLICY,
  seatCredentialLinkPolicy,
  type CredentialFilePolicy,
  type CredentialFileRead,
} from "../../credential-file.js";
import { piAgentDirRefusal, type AgentDirRefusalWording, type PiAgentDirProbe, type PiPathEntry } from "./pi-agent-dir.js";

export type PiTargetFacts =
  | { readonly kind: "file" }
  | { readonly kind: "other" }
  | { readonly kind: "error"; readonly reason: string };

export type PiTextResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

export type PiLinkResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly alreadyExists: boolean; readonly reason: string };

export type PiOpResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface PiOperatorLoginPort extends PiAgentDirProbe {
  /** stat following links: the operator's file as Pi will see it through the link. */
  targetFacts(path: string): PiTargetFacts;
  /** lstat without following links: entries inside the seat agent dir. */
  seatEntry(path: string): PiPathEntry;
  readLink(path: string): PiTextResult;
  /** Read a seat's regular 2-byte auth.json stub under O_NOFOLLOW + PI_AUTH_POLICY. */
  readSeatStub(path: string): CredentialFileRead;
  /** Judge the operator's resolved real target under the credential rule without reading its bytes. */
  inspectCredential(path: string, policy: CredentialFilePolicy): { ok: true } | (CredentialFileRead & { ok: false });
  createSymlink(target: string, path: string): PiLinkResult;
  rename(from: string, to: string): PiOpResult;
  unlink(path: string): void;
  nextTempSuffix(): string;
}

export type LinkPiOperatorLoginResult =
  | { ok: true; lines: string[] }
  | { ok: false; error: string };

export const OPERATOR_LOGIN_DOC = "docs/reference/pi-operator-login.md";

export const OPERATOR_LOGIN_WORDING: AgentDirRefusalWording = {
  noun: "the operator login link",
  verb: "link",
  symlinkTail: "so the operator login cannot be linked into it. Replace the link with a real directory, or unset pi.operator_login_dir.",
};

function regularModelsMessage(file: string, size: number, target: string): string {
  return `${file} is a regular file (${String(size)} bytes), so pi.link_operator_models cannot link the operator's models.json (${target}). Move or remove ${file} so the next launch can link ${target}, or remove pi.link_operator_models from the spec to keep this seat's own models.json.`;
}

function regularModelsRefusal(port: PiOperatorLoginPort, file: string, target: string): string | null {
  const entry = port.seatEntry(file);
  if (entry.kind === "absent") return null;
  if (entry.kind === "error") return `cannot inspect ${file}: ${entry.reason}; not linking the operator models.json.`;
  if (entry.kind === "file") return regularModelsMessage(file, entry.size, target);
  if (entry.kind !== "symlink") return `${file} is not a regular file or a symlink; not replacing it.`;
  return null;
}

function isEmptyObjectStub(port: PiOperatorLoginPort, file: string): boolean {
  const read = port.readSeatStub(file);
  if (!read.ok) return false;
  try {
    const value: unknown = JSON.parse(read.content);
    return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
  } catch {
    return false;
  }
}

function linkOneFile(port: PiOperatorLoginPort, name: string, file: string, target: string): { line: string } | { error: string } {
  const shared = name === "auth.json"
    ? ` The login is shared with the operator's own Pi and every other seat linked to it; concurrent token refresh across them is not proven safe (${OPERATOR_LOGIN_DOC}).`
    : "";
  const entry = port.seatEntry(file);
  if (entry.kind === "error") {
    return { error: `cannot inspect ${file}: ${entry.reason}; not linking the operator ${name}.` };
  }
  if (entry.kind === "absent") {
    const created = port.createSymlink(target, file);
    if (!created.ok) {
      return { error: `could not link ${file} to ${target}: ${created.reason}${created.alreadyExists ? " (the name appeared during the launch)" : ""}; the seat's ${name} is unchanged.` };
    }
    return { line: `${name} linked to the operator's (${target}).${shared}` };
  }
  if (entry.kind === "symlink") {
    const read = port.readLink(file);
    if (!read.ok) return { error: `cannot read the link ${file}: ${read.reason}; not changing it.` };
    if (nodePath.resolve(nodePath.dirname(file), read.value) === target) {
      return { line: `${name} is linked to the operator's (${target}).${shared}` };
    }
    return { line: `${name} is a symlink to ${read.value}, not the operator's ${target}; left alone, so ${name} is NOT the operator's.` };
  }
  if (entry.kind !== "file") {
    return { error: `${file} is not a regular file or a symlink; not replacing it.` };
  }
  if (name === "auth.json" && entry.size === 2 && isEmptyObjectStub(port, file)) {
    const tmp = nodePath.join(nodePath.dirname(file), `.${name}.link.${port.nextTempSuffix()}.tmp`);
    const linked = port.createSymlink(target, tmp);
    if (!linked.ok) {
      return { error: `could not link ${tmp}: ${linked.reason}; the seat's ${name} is unchanged.` };
    }
    const renamed = port.rename(tmp, file);
    if (!renamed.ok) {
      port.unlink(tmp);
      return { error: `could not replace the empty ${file} with a link: ${renamed.reason}; it is unchanged.` };
    }
    return { line: `${name} was the empty 2-byte stub Pi leaves; replaced by a link to the operator's (${target}).${shared}` };
  }
  if (name === "models.json") {
    return { error: regularModelsMessage(file, entry.size, target) };
  }
  return { line: `auth.json is this seat's own file (${String(entry.size)} bytes) and holds its own login; left alone and used, not linked to the operator's.` };
}

/**
 * Pure domain policy for linking a Pi seat's `auth.json` (and optional `models.json`) to the operator's Pi folder.
 * Pre-validates all operator targets, state-root confinement, credential policy, and stale regular `models.json`
 * before mutating the seat directory.
 */
export function planAndLinkPiOperatorLogin(opts: {
  stateRoot: string;
  agentDir: string;
  sessionName: string;
  operatorDir: string | undefined;
  linkModels: boolean;
  port: PiOperatorLoginPort;
}): LinkPiOperatorLoginResult {
  const operatorDir = opts.operatorDir?.trim() ? opts.operatorDir : undefined;
  if (operatorDir === undefined) {
    return opts.linkModels
      ? { ok: false, error: `this member declares pi.link_operator_models but the host setting pi.operator_login_dir is not set, so there is no operator models.json to link. Set it (${setOff("rig config set pi.operator_login_dir <folder>")}) or remove link_operator_models from the spec.` }
      : { ok: true, lines: [] };
  }
  if (!nodePath.isAbsolute(operatorDir) || operatorDir.split(nodePath.sep).includes("..")) {
    return { ok: false, error: `pi.operator_login_dir ${JSON.stringify(operatorDir)} is not an absolute folder path without "..".` };
  }
  const dirRefusal = piAgentDirRefusal(opts.port, opts.stateRoot, opts.agentDir, OPERATOR_LOGIN_WORDING);
  if (dirRefusal) return { ok: false, error: dirRefusal };

  const names = opts.linkModels ? ["auth.json", "models.json"] : ["auth.json"];
  for (const name of names) {
    const target = nodePath.join(operatorDir, name);
    const targetInfo = opts.port.targetFacts(target);
    if (targetInfo.kind === "error") {
      return { ok: false, error: `the operator's ${name} (${target}) cannot be inspected (${targetInfo.reason}); not linking, because a link to a missing file would make Pi create "{}" in the operator's folder. Log in to Pi as the operator first (or fix pi.operator_login_dir).` };
    }
    if (targetInfo.kind !== "file") {
      return { ok: false, error: `the operator's ${name} (${target}) is not a regular file; not linking it.` };
    }
    const realTarget = opts.port.realPath(target);
    if (!realTarget.ok) {
      return { ok: false, error: `cannot resolve the operator's ${name} (${target}) or the Pi state root (${realTarget.reason}); not linking.` };
    }
    const realState = opts.port.realPath(opts.stateRoot);
    if (!realState.ok) {
      return { ok: false, error: `cannot resolve the operator's ${name} (${target}) or the Pi state root (${realState.reason}); not linking.` };
    }
    if (realTarget.path === realState.path || realTarget.path.startsWith(realState.path + nodePath.sep)) {
      return { ok: false, error: `the operator's ${name} (${target}) resolves to ${realTarget.path}, inside the Pi state root ${realState.path}; that is a seat's own file, not the operator's login. Point pi.operator_login_dir at the operator's own Pi folder.` };
    }
    const verdict = opts.port.inspectCredential(realTarget.path, name === "auth.json" ? PI_AUTH_POLICY : PI_MODELS_POLICY);
    if (!verdict.ok) {
      return { ok: false, error: `not linking this seat to the operator's ${name}: ${verdict.message}` };
    }
  }
  if (opts.linkModels) {
    const modelsFile = nodePath.join(opts.agentDir, "models.json");
    const modelsTarget = nodePath.join(operatorDir, "models.json");
    const conflict = regularModelsRefusal(opts.port, modelsFile, modelsTarget);
    if (conflict) return { ok: false, error: conflict };
  }
  const lines: string[] = [];
  for (const name of names) {
    const target = nodePath.join(operatorDir, name);
    const file = nodePath.join(opts.agentDir, name);
    const result = linkOneFile(opts.port, name, file, target);
    if ("error" in result) return { ok: false, error: result.error };
    lines.push(result.line);
  }
  return { ok: true, lines };
}

/** Port for judging a seat's credential files (`auth.json`, `models.json`) under the declared credential link policy. */
export type PiSeatCredentialReader = (file: string, policy: CredentialFilePolicy) => CredentialFileRead;

const PI_SEAT_CREDENTIAL_LINKS = [
  { name: "auth.json", link: "pi-auth" },
  { name: "models.json", link: "pi-models" },
] as const;

/**
 * Pure domain launch refusal over a Pi seat's credential files (`auth.json` and `models.json`),
 * mirroring Codex's `seatLinkRefusal` in `domain/provider/codex/codex-seat-home.ts`.
 * Missing files pass (the credential gate judges absence); any credential rule violation refuses the launch.
 */
export function piSeatCredentialRefusalWith(
  agentDir: string,
  operatorLoginDir: string | undefined,
  readSeatCredential: PiSeatCredentialReader,
): string | null {
  const operator = operatorLoginDir?.trim() ? operatorLoginDir : undefined;
  for (const { name, link } of PI_SEAT_CREDENTIAL_LINKS) {
    const file = nodePath.join(agentDir, name);
    const policy = seatCredentialLinkPolicy(link, operator ? nodePath.join(operator, name) : undefined);
    const read = readSeatCredential(file, policy);
    if (read.ok || read.problem === "missing") continue;
    return `seat credential file: ${read.message}`;
  }
  return null;
}
