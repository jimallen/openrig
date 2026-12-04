// workspaces-o9o.151: the CLI reads hosts.yaml under the one credential rule (workspaces-06u5: it no longer reads a terminal
// token, nor a host's bearer file: a host is reached by its URL alone)
// (@openrig/daemon/credential-file): a symlink, a file others can read (a secret) or change (the registry) is refused, and the
// refusal names the file and the fix. Every fixture sets its own mode, so the rows hold under any umask.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadHostRegistry } from "../src/host-registry.js";

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cli-cred-"))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function file(name: string, content: string, mode: number): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  fs.chmodSync(p, mode);
  return p;
}

describe("loadHostRegistry reads hosts.yaml under the registry rule (o9o.151)", () => {
  const YAML = "hosts:\n  - id: vps\n    transport: http\n    url: http://vps:7433\n";

  it("loads one others may read but not change", () => {
    expect(loadHostRegistry(file("hosts.yaml", YAML, 0o644))).toMatchObject({ ok: true });
  });

  it("refuses one group or others can change, naming the chmod go-w fix", () => {
    const r = loadHostRegistry(file("hosts.yaml", YAML, 0o664));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("chmod go-w");
  });

  it("refuses a symlinked registry (the live-host census decides whether links are allowed; until then, refused)", () => {
    fs.symlinkSync(file("real.yaml", YAML, 0o644), path.join(dir, "hosts.yaml"));
    const r = loadHostRegistry(path.join(dir, "hosts.yaml"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("symbolic link");
  });

  it("keeps the not-found message for a missing registry", () => {
    const r = loadHostRegistry(path.join(dir, "nope.yaml"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("host registry not found");
  });
});
