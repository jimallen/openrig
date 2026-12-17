/**
 * workspaces-1lk (verify-sec2): the one check that an hc core target is a test's own private core and never the account's live
 * one. The orphan watchdog runs `hc server stop` for its target when its owner dies, so a target that named the live core (the
 * default session, a session the live install uses, the account's runtime dir, or a dir that resolves to one) would stop the
 * host's own hc server. PrivateCoreGuard, hc-scratch and the watchdog arm through this check alone; the watchdog script repeats
 * the part that can change after arming (where the runtime dir resolves) right before it runs hc.
 *
 * A target is private only when all of these hold:
 * - `hc` is the binary the fixture was given: an absolute path to an executable file (never looked up on PATH here);
 * - `session` is set, a plain name, not `default` and not a session the live install uses (its sockets in the account's runtime
 *   dir, its state dirs under the account's own state home);
 * - `runtimeDir` resolves (realpath, not lexically) strictly inside a temp root this process made and recorded (`mkPrivateHcRoot`,
 *   `registerPrivateHcRoot`), is not,
 *   does not contain and is not inside the account's runtime dir, and its `herdr-core` folder, where hc puts the socket, is not a
 *   symlink.
 */
import { accessSync, constants, lstatSync, mkdtempSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { hcSessionOfSocketFileName } from "../../src/adapters/hc-client.js";
import { must } from "./must.js";

export interface HcCoreTarget { hc: string; runtimeDir: string; session: string }

/** What the account's live hc install uses: its runtime dirs and every session name it has a socket or a state dir for. */
export interface LiveHcInstall { runtimeDirs: string[]; sessions: ReadonlySet<string> }

const SESSION_NAME = /^[A-Za-z0-9._-]+$/;

// Read once, at load: a test that later copies a core's env into process.env must not turn that core's dir into "the default".
// The account's home is the HOME of the run (the passwd entry is asked in trusted-scaffold.ts alone; hc-test-isolation-census.test.ts).
const RUNTIME_AT_LOAD = process.env["XDG_RUNTIME_DIR"];
const STATE_AT_LOAD = process.env["XDG_STATE_HOME"];
const HOME_AT_LOAD = process.env["HOME"];

/** The resolved temp roots this process made with mkPrivateHcRoot. */
const ownRoots: Set<string> = new Set();

/**
 * Records `root`, a folder the caller has just made with mkdtempSync, as this process's own (the record holds its resolved form; the
 * caller keeps the path as made: on macOS resolving /tmp adds /private, and the socket path must stay as short as before). It returns
 * nothing, so each maker keeps its own `const root = mkdtempSync(...)`: the line hc-test-isolation-census.test.ts pins, and the provenance
 * scoped-delete-census.test.ts proves the root's recursive delete by.
 */
export function registerPrivateHcRoot(root: string): void {
  ownRoots.add(realpathSync(root));
}

/** A fresh temp root under `base` (mkdtemp), recorded as this process's own (registerPrivateHcRoot). */
export function mkPrivateHcRoot(base: string, prefix: string): string {
  const root = mkdtempSync(join(base, prefix));
  registerPrivateHcRoot(root);
  return root;
}

/** True when `path`, resolved through its nearest existing ancestor (symlinks followed), lies strictly inside a root this process made and
 *  recorded as its own private one. The path itself need not exist yet. */
export function isInsideOwnPrivateRoot(path: string): boolean {
  const real = resolveThroughExistingAncestor(path);
  return [...ownRoots].some((root) => strictlyInside(root, real));
}

/** realpath of the nearest ancestor that exists, with the missing remainder appended: a config dir that is about to be made resolves where it will land. */
export function resolveThroughExistingAncestor(path: string): string {
  let head = path;
  const tail: string[] = [];
  for (;;) {
    const real = resolved(head);
    if (real !== null) return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    const parent = dirname(head);
    if (parent === head) return path;
    tail.push(basename(head));
    head = parent;
  }
}

const strictlyInside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
};

const names = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };
const resolved = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };

const absolute = (dirs: (string | undefined)[]): string[] => dirs.filter((d): d is string => typeof d === "string" && isAbsolute(d));
const accountRuntimeDirs = (): string[] => {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return absolute([RUNTIME_AT_LOAD, uid === undefined ? undefined : `/run/user/${String(uid)}`]);
};
const accountStateHomes = (): string[] => absolute([STATE_AT_LOAD, HOME_AT_LOAD === undefined ? undefined : join(HOME_AT_LOAD, ".local", "state")]);

/**
 * The account's live install, read from its runtime dirs and state homes (directory listings only; nothing is contacted). A test
 * passes fake dirs of its own.
 */
export function liveHcInstall(runtimeDirs: string[] = accountRuntimeDirs(), stateHomes: string[] = accountStateHomes()): LiveHcInstall {
  const sessions: Set<string> = new Set(["default"]);
  // `<runtime>/herdr-core/<session>.sock`: the session is the name less its trailing `.sock`, by hcSocketFileName's exact inverse (a
  // session may have dots in its name, so nothing else is cut). A holder's `<session>.holder.<id>.sock` (hc's own naming, seen on
  // Sparky) also names its session, which is refused too; the inverse alone refuses `<session>.holder.<id>` as well.
  for (const dir of runtimeDirs) {
    for (const n of names(join(dir, "herdr-core"))) {
      const s = hcSessionOfSocketFileName(n);
      if (!s) continue;
      sessions.add(s);
      const holder = /^(.+)\.holder\.[^./]+$/.exec(s);
      if (holder) sessions.add(must(holder[1]));
    }
  }
  // `<state home>/herdr-core/<session>/`.
  for (const dir of stateHomes) for (const n of names(join(dir, "herdr-core"))) sessions.add(n);
  return { runtimeDirs: [...new Set(runtimeDirs)], sessions };
}

/**
 * Refuses (throws) any target that is not provably this process's own private core; returns the runtime dir as it resolves,
 * which the watchdog checks again before it runs hc. `live` is the account's install (a test passes a fake one of its own).
 */
export function assertPrivateHcTarget(target: HcCoreTarget, live: LiveHcInstall = liveHcInstall()): string {
  const { hc, runtimeDir, session } = target;
  if (!isAbsolute(hc)) throw new Error(`hc core target: the hc binary must be the absolute path the fixture was given, got ${JSON.stringify(hc)}`);
  let hcIsFile = false;
  try { accessSync(hc, constants.X_OK); hcIsFile = statSync(hc).isFile(); } catch { /* refused below */ }
  if (!hcIsFile) throw new Error(`hc core target: ${hc} is not an executable file`);

  if (!session) throw new Error("hc core target: HC_SESSION is unset or empty, which names the default core");
  if (!SESSION_NAME.test(session)) throw new Error(`hc core target: session ${JSON.stringify(session)} is not a plain name`);
  if (live.sessions.has(session)) throw new Error(`hc core target: session ${JSON.stringify(session)} is one the live hc install uses`);

  if (!isAbsolute(runtimeDir)) throw new Error(`hc core target: the runtime dir must be an absolute path, got ${JSON.stringify(runtimeDir)}`);
  const real = resolved(runtimeDir);
  if (real === null) throw new Error(`hc core target: the runtime dir ${runtimeDir} does not resolve`);
  if (![...ownRoots].some((root) => strictlyInside(root, real))) {
    throw new Error(`hc core target: the runtime dir ${runtimeDir} resolves to ${real}, not inside a temp root this process made`);
  }
  for (const dir of live.runtimeDirs) {
    const d = resolved(dir) ?? dir;
    if (real === d || strictlyInside(d, real) || strictlyInside(real, d)) {
      throw new Error(`hc core target: the runtime dir ${runtimeDir} (${real}) is, contains or is inside the live runtime dir ${dir}`);
    }
  }
  let hcDirIsLink = false;
  try { hcDirIsLink = lstatSync(join(real, "herdr-core")).isSymbolicLink(); } catch { /* absent: hc makes it */ }
  if (hcDirIsLink) throw new Error(`hc core target: ${join(real, "herdr-core")} is a symlink, so the socket could be elsewhere`);
  return real;
}
