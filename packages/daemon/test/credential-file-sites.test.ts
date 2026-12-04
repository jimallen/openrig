// workspaces-o9o.151: the daemon reads hosts.yaml through the CredentialFileReader port, under the one credential rule (since
// workspaces-06u5 there is no host bearer file to read). Real files through the production reader; every fixture sets its own mode, so the rows hold under any umask.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nodeCredentialFileReader } from "../src/adapters/node-credential-file-reader.js";
import { loadHostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daemon-cred-"))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function file(name: string, content: string, mode: number): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  fs.chmodSync(p, mode);
  return p;
}

const reader = nodeCredentialFileReader;

describe("loadHostRegistry reads hosts.yaml under the registry rule (o9o.151)", () => {
  const YAML = "hosts:\n  - id: vps\n    transport: http\n    url: http://vps:7433\n";

  it("loads one others may read but not change", () => {
    expect(loadHostRegistry(reader, file("hosts.yaml", YAML, 0o644))).toMatchObject({ ok: true });
  });

  it("refuses one group or others can change, naming the chmod go-w fix", () => {
    const r = loadHostRegistry(reader, file("hosts.yaml", YAML, 0o664));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("chmod go-w");
  });

  it("refuses a symlinked registry (the live-host census decides whether links are allowed; until then, refused)", () => {
    fs.symlinkSync(file("real.yaml", YAML, 0o644), path.join(dir, "hosts.yaml"));
    const r = loadHostRegistry(reader, path.join(dir, "hosts.yaml"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("symbolic link");
  });

  it("keeps the not-found message for a missing registry", () => {
    const r = loadHostRegistry(reader, path.join(dir, "nope.yaml"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("host registry not found");
  });
});
