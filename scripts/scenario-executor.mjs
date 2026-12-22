// Client-side helpers for the existing scenario scripts; never runs a daemon.
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {object} DockerServer The fields read from the Server part of docker version.
 * @property {string} [Os]
 * @property {string} [Arch]
 */

/**
 * @param {DockerServer | null | undefined} server
 * @returns {string}
 */
export function dockerPlatform(server) {
  const arch = server?.Arch;
  if (server?.Os !== 'linux' || arch === undefined || !['amd64', 'arm64'].includes(arch)) {
    throw new Error(`Unsupported Docker server: ${server?.Os}/${arch}`);
  }
  return `linux/${arch}`;
}

/**
 * @param {readonly string[]} argv
 * @param {{ timeoutMs: number, killAfterMs?: number }} deadline
 * @returns {Promise<number>}
 */
export async function runWithDeadline(argv, { timeoutMs, killAfterMs = 15000 }) {
  return new Promise(resolveResult => {
    if (argv[0] === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || killAfterMs <= 0) {
      throw new Error('Command and positive finite deadline required');
    }
    const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', detached: true });
    /** @type {number | undefined} */
    let forced;
    /** @type {NodeJS.Timeout | undefined} */
    let escalation;
    let finished = false;
    /** @param {NodeJS.Signals} signal */
    const signalChild = signal => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    };
    /** @param {number} code */
    const terminate = code => {
      if (forced !== undefined) return;
      forced = code;
      signalChild('SIGTERM');
      escalation = setTimeout(() => signalChild('SIGKILL'), killAfterMs);
    };
    const timeout = setTimeout(() => terminate(124), timeoutMs);
    const interrupt = () => terminate(130);
    const shutdown = () => terminate(143);
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', shutdown);
    /** @param {number} code */
    const finish = code => {
      if (finished) return;
      finished = true;
      if (forced !== undefined) signalChild('SIGKILL');
      clearTimeout(timeout); clearTimeout(escalation);
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', shutdown);
      resolveResult(forced ?? code);
    };
    child.once('error', error => {
      console.error(`Cannot run ${argv[0]}: ${error.message}`);
      finish(127);
    });
    child.once('close', (code, signal) => finish(code ?? (128 + (signal === null ? 0 : constants.signals[signal] ?? 0))));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [operation, ...args] = process.argv.slice(2);
    if (operation === 'platform') {
      const version = spawnSync('docker', ['version', '--format', '{{json .Server}}'], { encoding: 'utf8', timeout: 30000 });
      if (version.error || version.status !== 0) throw new Error(version.error?.message ?? version.stderr);
      const server = JSON.parse(version.stdout);
      const platform = dockerPlatform(server);
      if (args[0]) writeFileSync(args[0], JSON.stringify({ platform, server }, null, 2) + '\n');
      console.log(platform);
    } else if (operation === 'timeout') {
      process.exitCode = await runWithDeadline(args.slice(1), { timeoutMs: Number(args[0]) * 1000 });
    } else {
      throw new Error('Expected platform [receipt-path] or timeout <seconds> <command> [args...]');
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
