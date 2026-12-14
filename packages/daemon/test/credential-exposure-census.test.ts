// workspaces-lxf5 R4: every loopback write now carries a token, so a token must never reach a child's argv (any local user
// reads /proc/<pid>/cmdline and `ps`) or a file another user can read. The census scans every non-test source file under
// packages/*/src and the daemon's shipped asset scripts; the planted sources below prove each rule finds its case and
// passes the safe form beside it.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanCredentialExposure, scanCredentialTree } from "./helpers/credential-exposure-scanner.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const rulesOf = (source: string, file = "planted.ts"): string[] => scanCredentialExposure(file, source).findings.map((f) => f.rule);

describe("workspaces-lxf5 R4: no token in argv, no token file without mode 0600", () => {
  it("the tracked source has no violation, and the scan reaches the real credential writers", () => {
    const scan = scanCredentialTree(REPO_ROOT);
    const violations = scan.findings.filter((f) => f.rule !== "credential-write-ok");
    console.log(`credential census: ${String(scan.files)} files, ${String(scan.execCalls)} exec calls, ${String(scan.writeCalls)} fs writes, ${String(violations.length)} violations`);
    expect(violations).toEqual([]);
    // Population controls: a zero above means nothing only if the scan saw the exec and write sites at all.
    expect(scan.files).toBeGreaterThan(1000);
    expect(scan.execCalls).toBeGreaterThan(50);
    expect(scan.writeCalls).toBeGreaterThan(100);
    const okWriters = new Set(scan.findings.filter((f) => f.rule === "credential-write-ok").map((f) => f.file));
    // workspaces-06u5 (C3): terminal-token-file.ts is deleted with the terminal token, and neither routes/hosts.ts nor
    // cli/src/commands/host.ts writes a bearer file any more (pairing is deleted, D4); the remaining writer keeps the reach control.
    for (const file of [
      "packages/daemon/src/adapters/activity-endpoint-file.ts",
    ]) expect(okWriters, file).toContain(file);
  });

  describe("planted cases (positive controls)", () => {
    it("a token in an exec argv is found", () => {
      expect(rulesOf(`import { spawn } from "node:child_process"; spawn("curl", ["-H", hookToken]);`)).toEqual(["argv-credential"]);
      expect(rulesOf(`import { execFileSync } from "node:child_process"; execFileSync("rig", [\`--header=\${bearer}\`]);`)).toEqual(["argv-credential"]);
      expect(rulesOf(`cp.execSync(\`curl -H "Authorization: Bearer \${terminalToken}" x\`);`)).toEqual(["argv-credential"]);
    });

    it("a --token flag in an argv list is found, wherever the list is built", () => {
      expect(rulesOf(`const args = ["send", "--token", value];`)).toEqual(["argv-credential-flag"]);
      expect(rulesOf(`args.push("--bearer=" + v);`)).toEqual(["argv-credential-flag"]);
      expect(rulesOf(`args.push("--api-key", v);`)).toEqual(["argv-credential-flag"]);
      expect(rulesOf(`execa("x", ["--password", v]);`)).toEqual(["argv-credential", "argv-credential-flag"]);
      expect(rulesOf(`const cmd = \`rig send --token \${v}\`;`)).toEqual([]);
    });

    it("a token written without mode 0600 is found, and the 0600 form passes", () => {
      expect(rulesOf(`import fs from "node:fs"; fs.writeFileSync(tokenPath, value);`)).toEqual(["credential-write-mode"]);
      expect(rulesOf(`import { writeFile } from "node:fs/promises"; await writeFile(p, token, "utf8");`)).toEqual(["credential-write-mode"]);
      expect(rulesOf(`import fs from "node:fs"; function saveSecret(p, v) { fs.writeFileSync(p, v, { mode: 0o644 }); }`)).toEqual(["credential-write-mode"]);
      expect(rulesOf(`import fs from "node:fs"; fs.writeFileSync(tokenPath, value, { mode: 0o600 });`)).toEqual(["credential-write-ok"]);
      expect(rulesOf(`import fs from "node:fs"; fs.openSync(tokenFile, fs.constants.O_WRONLY | fs.constants.O_CREAT, 0o600);`)).toEqual(["credential-write-ok"]);
    });
  });

  describe("negative controls: the forms the rules must pass", () => {
    it("a header, a RegExp exec, a read and a non-fs open are not violations", () => {
      expect(rulesOf(`await fetch(url, { headers: { authorization: \`Bearer \${token}\` } });`)).toEqual([]);
      expect(rulesOf(`const m = RESUME_TOKEN.exec(token); const n = /x/.exec(token); const o = tokenRe.exec(token);`)).toEqual([]);
      expect(rulesOf(`import fs from "node:fs"; fs.openSync(tokenFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);`)).toEqual([]);
      expect(rulesOf(`const paint = (token, text) => open(token, text);`)).toEqual([]);
      expect(rulesOf(`import { spawn } from "node:child_process"; spawn("tmux", ["send-keys", "-t", pane, text]);`)).toEqual([]);
    });
  });
});
