import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const GUIDED_REFUSAL = { error: "ob79_refusal", what_to_do: "Connect to the trusted tailnet." } as const;

/** A loopback-only fake daemon and private home for process-level command rows. */
interface Answer { status: number; body: unknown; headers?: Record<string, string> | undefined }
export async function guidedRefusalDaemon(options: { responses?: Record<string, Answer | Answer[]> | (() => Record<string, Answer | Answer[]>) } = {}) {
  const requests: string[] = [];
  const home = await mkdtemp(join(tmpdir(), "openrig-refusal-"));
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? ""} ${request.url ?? ""}`);
    const healthy = request.url === "/healthz";
    const key = `${request.method ?? ""} ${request.url ?? ""}`;
    const responses = typeof options.responses === "function" ? options.responses() : options.responses;
    const configured = responses?.[key];
    const chosen = Array.isArray(configured) ? configured[requests.filter((entry) => entry === key).length - 1] : configured;
    response.writeHead(chosen?.status ?? (healthy ? 200 : 403), { "content-type": "application/json", ...chosen?.headers });
    response.end(JSON.stringify(chosen ? chosen.body : healthy ? { ok: true } : GUIDED_REFUSAL));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  const url = `http://127.0.0.1:${String(address.port)}`;

  async function run(args: string[], entry?: string, opts?: { json?: boolean; env?: Record<string, string> | undefined }) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(key)));
    Object.assign(env, { HOME: home, OPENRIG_HOME: home, OPENRIG_URL: url,
      OPENRIG_SESSION_NAME: "ob79@stub", XDG_CONFIG_HOME: join(home, "config"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
      AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      ...opts?.env });
    const cli = entry ?? fileURLToPath(new URL("../../dist/bin-wrapper.js", import.meta.url));
    const argv = opts?.json === false ? [cli, ...args] : [cli, ...args, "--json"];
    const child = spawn(process.execPath, argv, { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
    const exit = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => child.kill(), 15_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => { clearTimeout(timer); resolve(code); });
    });
    return { stdout, stderr, exit };
  }

  async function close() {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(home, { recursive: true, force: true });
  }
  return { url, home, requests, run, close };
}
