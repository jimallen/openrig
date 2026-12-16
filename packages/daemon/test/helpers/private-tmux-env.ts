// workspaces-4bq: the environment of a real-tmux test whose server is started by the product TmuxAdapter, through
// `/bin/sh -c <command>`. The adapter's own new-session carries no `-f`, so the server reads the first config tmux finds:
// $XDG_CONFIG_HOME/tmux/tmux.conf, then $HOME/.tmux.conf and $HOME/.config/tmux/tmux.conf. Its socket is
// <TMUX_TMPDIR>/tmux-<uid>/default. Keeping all three inside the test's own root is what keeps the owner's config and the
// owner's server out of reach (workspaces-ve1: a private socket alone loaded the owner's config and continuum restored his
// sessions). The env is built here and checked here, before any tmux can start; nothing is inherited from this process
// except PATH.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/**
 * Every test file whose tmux server the product TmuxAdapter starts with a real exec, repo-relative, with how many tmux environments
 * (one per describe that starts a server) it builds through privateTmuxEnv. Read by real-tmux-private-env-census.test.ts (each builds every
 * env here, before any tmux call) and by the tmux census (test-tmux-no-user-config-census.test.ts), which cannot read the adapter's
 * commands: they are built at run time and carry no -f. Both check the population against this list exactly.
 */
export const REAL_ADAPTER_TESTS: Readonly<Record<string, number>> = {
  "packages/daemon/test/claude-home-tmux-respawn.real.test.ts": 1,
  "packages/daemon/test/dlno-agy-per-seat-home.real.test.ts": 1,
  "packages/daemon/test/host-readiness.real.test.ts": 2,
  "packages/daemon/test/launch-failure-pane-tail.real.test.ts": 1,
  "packages/daemon/test/launch-line-startup-read.real.test.ts": 1,
  "packages/daemon/test/transcript-rotation-soft-wrap.real.test.ts": 1,
};

/** Whether a test file's text constructs a TmuxAdapter whose exec runs real processes with an env: `/bin/sh -c <command>` or the
 *  adapter's argv path `execFile(argv[0], argv.slice(1))`. */
export const isRealAdapterTest = (text: string): boolean =>
  text.includes('new TmuxAdapter(') && /execFile\(("\/bin\/sh", \["-c", cmd\]|(?:argv\[0\]!|must\(argv\[0\]\)), argv\.slice\(1\)), \{ env/.test(text);

/** The variables that decide which config a starting tmux server reads and which server a client reaches. */
export const TMUX_PRIVATE_VARS = ["HOME", "XDG_CONFIG_HOME", "TMUX_TMPDIR"] as const;

/** The real path of `p`, resolved through its nearest existing ancestor when `p` itself does not exist yet. */
function realOrNearest(p: string): string {
  let probe = resolve(p);
  const rest: string[] = [];
  while (!existsSync(probe)) {
    const up = dirname(probe);
    if (up === probe) break;
    rest.unshift(basename(probe));
    probe = up;
  }
  return join(realpathSync(probe), ...rest);
}

const inside = (p: string, root: string): boolean => p === root || p.startsWith(root + sep);

/**
 * Throw unless HOME, XDG_CONFIG_HOME and TMUX_TMPDIR are each set, absolute and (through any symlink) inside `root`, `root`
 * is its own real path, and no TMUX or TMUX_PANE ties a client to an inherited server.
 */
export function assertPrivateTmuxEnv(env: NodeJS.ProcessEnv, root: string): void {
  if (!isAbsolute(root) || realpathSync(root) !== root) {
    throw new Error(`private tmux env: the root ${root} must be an absolute real path (no symlink in it)`);
  }
  for (const name of TMUX_PRIVATE_VARS) {
    const value = env[name];
    if (!value || !isAbsolute(value)) throw new Error(`private tmux env: ${name} must be an absolute path inside ${root}, got ${JSON.stringify(value)}`);
    const real = realOrNearest(value);
    if (!inside(real, root)) throw new Error(`private tmux env: ${name}=${value} resolves to ${real}, outside ${root}`);
  }
  for (const name of ["TMUX", "TMUX_PANE"]) {
    if (env[name] !== undefined) throw new Error(`private tmux env: ${name} is set, which ties a tmux client to an inherited server`);
  }
}

/**
 * The environment for a real-tmux test rooted at `root` (a directory the test made): PATH from this process, HOME and
 * TMUX_TMPDIR at the root, XDG_CONFIG_HOME under it, TERM and SHELL fixed. Checked by assertPrivateTmuxEnv before it is returned.
 */
export function privateTmuxEnv(root: string, opts: { shell?: string } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"], HOME: root, XDG_CONFIG_HOME: join(root, ".config"), TMUX_TMPDIR: root,
    TERM: "xterm-256color", SHELL: opts.shell ?? "/bin/sh",
  };
  assertPrivateTmuxEnv(env, root);
  return env;
}
