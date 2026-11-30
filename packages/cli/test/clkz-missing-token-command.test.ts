import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));

describe("missing home token on a rejected write", () => {
  it.each([
    ["send human", ["send", "worker@rig", "hello"]],
    ["send json", ["send", "worker@rig", "hello", "--json"]],
    ["queue human", ["queue", "create", "--source", "sender@rig", "--destination", "worker@rig", "--summary", "test", "--body", "hello"]],
    ["queue json", ["queue", "create", "--source", "sender@rig", "--destination", "worker@rig", "--summary", "test", "--body", "hello", "--json"]],
    ["doctor json", ["doctor", "--no-seat-shell", "--json"]],
  ])("%s names the missing file and its source", async (_name, args) => {
    const root = mkdtempSync(path.join(tmpdir(), "clkz-missing-"));
    const home = path.join(root, "home"), instance = path.join(home, "instance"), runtime = path.join(root, "runtime");
    mkdirSync(instance, { recursive: true }); mkdirSync(runtime);
    const requests: Array<{ method: string | undefined; authorization: string | undefined }> = [];
    const server = createServer((req, res) => {
      requests.push({ method: req.method, authorization: req.headers.authorization });
      req.resume(); req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.statusCode = req.method === "POST" ? 401 : 200;
        res.end(JSON.stringify(req.method === "POST" ? { error: "unauthorized", what_to_do: "supply the token" } : {}));
      });
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server has no TCP address");
    try {
      const child = spawn(process.execPath, [cli, ...args], { cwd: root, env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, OPENRIG_HOME: instance, XDG_RUNTIME_DIR: runtime, OPENRIG_URL: `http://127.0.0.1:${address.port}` } });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; }); child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      expect(code).toBe(1);
      expect(requests.some((request) => request.method === "POST" && request.authorization === undefined)).toBe(true);
      const output = args[0] === "send" && !args.includes("--json") ? stderr : stdout;
      expect(output).toContain("token-file-missing");
      expect(output).toContain(path.join(instance, "terminal-token"));
      expect(output).toContain("OPENRIG_HOME");
      if (args.includes("--json") && args[0] !== "doctor") {
        expect(JSON.parse(stdout)).toMatchObject({ withheld_reason: "token-file-missing", withheld_token_path: path.join(instance, "terminal-token"), withheld_token_source: "OPENRIG_HOME" });
      }
      if (args[0] === "doctor") {
        const data = JSON.parse(stdout) as { checks: Array<{ name: string; message: string }> };
        expect(data.checks.find((row) => row.name === "host_daemon_checks")?.message).toContain("token-file-missing");
      }
    } finally {
      server.close(); await once(server, "close"); rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
