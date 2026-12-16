// Node fs adapter for Pi operator-login symlinking and seat credential checks (workspaces-pocg.37, F620).
// All link-refusal and credential-confinement policy lives in `domain/provider/pi/pi-operator-login.ts`.
import fs from "node:fs";
import nodePath from "node:path";
import {
  PI_AUTH_POLICY,
  seatCredentialLinkPolicy,
  type CredentialFilePolicy,
  type CredentialFileRead,
} from "../domain/credential-file.js";
import {
  OPERATOR_LOGIN_DOC,
  piSeatCredentialRefusalWith,
  planAndLinkPiOperatorLogin,
  type LinkPiOperatorLoginResult,
  type PiOperatorLoginPort,
} from "../domain/provider/pi/pi-operator-login.js";
import { inspectCredentialFile, narrowOwnFile, readCredentialFile, readOwnFile } from "./node-credential-file-reader.js";

export { OPERATOR_LOGIN_DOC, type LinkPiOperatorLoginResult };

export interface PiOperatorLoginFs {
  lstat(p: string): fs.Stats;
  /** stat that follows links: the operator's file as Pi will see it through the link. */
  stat(p: string): fs.Stats;
  realpath(p: string): string;
  readlink(p: string): string;
  /** workspaces-o9o.151 (verify-sec2 F1): the seat's own auth.json stub, narrowed then read under the credential rule (O_NOFOLLOW). */
  readSeatStub(p: string): CredentialFileRead;
  symlink(target: string, p: string): void;
  rename(from: string, to: string): void;
  unlink(p: string): void;
  /** workspaces-o9o.151: the operator's file judged under the credential rule (ours, no group/other bits, capped) WITHOUT reading it. */
  inspectCredential(p: string, policy: CredentialFilePolicy): { ok: true } | (CredentialFileRead & { ok: false });
}

export const realPiOperatorLoginFs: PiOperatorLoginFs = {
  lstat: (p) => fs.lstatSync(p),
  stat: (p) => fs.statSync(p),
  // .native: the platform's canonical path, case included (review N2).
  realpath: (p) => fs.realpathSync.native(p),
  readlink: (p) => fs.readlinkSync(p),
  readSeatStub: (p) => readOwnFile(p, PI_AUTH_POLICY),
  symlink: (target, p) => { fs.symlinkSync(target, p); },
  rename: (a, b) => { fs.renameSync(a, b); },
  unlink: (p) => { fs.unlinkSync(p); },
  inspectCredential: (p, policy) => inspectCredentialFile(p, policy),
};

const errnoCode = (err: unknown): string => {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "error";
};

function adaptOperatorLoginFs(io: PiOperatorLoginFs, tempSuffix?: () => string): PiOperatorLoginPort {
  const classifyStats = (st: fs.Stats) => {
    if (st.isSymbolicLink()) return { kind: "symlink" as const };
    if (st.isDirectory()) return { kind: "directory" as const };
    if (st.isFile()) return { kind: "file" as const, size: st.size };
    return { kind: "other" as const };
  };
  return {
    entryAt(p) {
      try {
        return classifyStats(io.lstat(p));
      } catch (err) {
        return { kind: "error", reason: errnoCode(err) };
      }
    },
    seatEntry(p) {
      try {
        return classifyStats(io.lstat(p));
      } catch (err) {
        const c = errnoCode(err);
        return c === "ENOENT" ? { kind: "absent" } : { kind: "error", reason: c };
      }
    },
    realPath(p) {
      try {
        return { ok: true, path: io.realpath(p) };
      } catch (err) {
        return { ok: false, reason: errnoCode(err) };
      }
    },
    targetFacts(p) {
      try {
        const st = io.stat(p);
        return st.isFile() ? { kind: "file" } : { kind: "other" };
      } catch (err) {
        return { kind: "error", reason: errnoCode(err) };
      }
    },
    readLink(p) {
      try {
        return { ok: true, value: io.readlink(p) };
      } catch (err) {
        return { ok: false, reason: errnoCode(err) };
      }
    },
    readSeatStub(p) {
      return io.readSeatStub(p);
    },
    inspectCredential(p, policy) {
      return io.inspectCredential(p, policy);
    },
    createSymlink(target, p) {
      try {
        io.symlink(target, p);
        return { ok: true };
      } catch (err) {
        const c = errnoCode(err);
        return { ok: false, alreadyExists: c === "EEXIST", reason: c };
      }
    },
    rename(from, to) {
      try {
        io.rename(from, to);
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: errnoCode(err) };
      }
    },
    unlink(p) {
      try {
        io.unlink(p);
      } catch {
        /* the temp link may not exist */
      }
    },
    nextTempSuffix() {
      return tempSuffix ? tempSuffix() : `${String(process.pid)}.${Math.random().toString(36).slice(2, 10)}`;
    },
  };
}

export function linkPiOperatorLogin(opts: {
  /** The Pi state root (`<OPENRIG_HOME>/state/pi`). */
  stateRoot: string;
  agentDir: string;
  sessionName: string;
  /** `pi.operator_login_dir`; undefined or "" = the host declares no operator login. */
  operatorDir: string | undefined;
  /** The member's `pi.link_operator_models`. */
  linkModels: boolean;
  fsOps?: PiOperatorLoginFs;
  /** Test seam for the temp link name. */
  tempSuffix?: () => string;
}): LinkPiOperatorLoginResult {
  const io = opts.fsOps ?? realPiOperatorLoginFs;
  return planAndLinkPiOperatorLogin({
    stateRoot: opts.stateRoot,
    agentDir: opts.agentDir,
    sessionName: opts.sessionName,
    operatorDir: opts.operatorDir,
    linkModels: opts.linkModels,
    port: adaptOperatorLoginFs(io, opts.tempSuffix),
  });
}

function readSeatCredentialOnDisk(file: string, policy: CredentialFilePolicy): CredentialFileRead {
  // The seat's own plain file is OpenRig's (Pi writes it in the seat's agent dir): narrowed to 0600 like the terminal token
  // (o9o.78), never refused for its mode, so the launch gate still sees what it saw before. A link is judged by the policy.
  let isLink = false;
  try { isLink = fs.lstatSync(file).isSymbolicLink(); } catch { /* missing: readCredentialFile says so */ }
  if (!isLink) {
    const refused = narrowOwnFile(file, policy);
    if (refused && refused.problem !== "missing") return refused;
  }
  return readCredentialFile(file, policy);
}

/**
 * workspaces-o9o.151: the reader the pane runner gives its Pi credential notice and evidence (pi-readiness.ts).
 */
export function piSeatMetadataReader(operatorLoginDir: string | undefined): (file: string) => string {
  const operator = operatorLoginDir?.trim() ? operatorLoginDir : undefined;
  return (file) => {
    const name = nodePath.basename(file);
    const link = name === "auth.json" ? "pi-auth" : name === "models.json" ? "pi-models" : null;
    if (link === null) {
      if (fs.statSync(file).size > 1024 * 1024) throw new Error("Unbounded metadata");
      return fs.readFileSync(file, "utf8");
    }
    const policy = seatCredentialLinkPolicy(link, operator ? nodePath.join(operator, name) : undefined);
    const read = readSeatCredentialOnDisk(file, policy);
    if (read.ok) return read.content;
    throw read.problem === "missing" ? Object.assign(new Error(read.message), { code: "ENOENT" }) : new Error(read.message);
  };
}

/**
 * workspaces-o9o.151 / workspaces-pocg.37 (F620): delegates Pi seat credential refusal to the pure domain rule
 * `piSeatCredentialRefusalWith` over the Node disk reader.
 */
export function piSeatCredentialRefusal(agentDir: string, operatorLoginDir: string | undefined): string | null {
  return piSeatCredentialRefusalWith(agentDir, operatorLoginDir, readSeatCredentialOnDisk);
}
