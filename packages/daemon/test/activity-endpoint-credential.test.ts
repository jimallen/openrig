// workspaces-o9o.151: the activity-endpoint.json snapshot is read under the credential rule. Its baseUrl decides where a seat's
// relay sends its reports (workspaces-06u5 D3: the file carries no token any more, and the reports none), so every reader of it (the
// daemon, the Pi and stub runners, the plugin's .cjs relay) takes it only from a plain file of ours with no group/other bits, and they
// agree, fixture by fixture. Every fixture sets its own mode.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readActivityEndpointFile, writeActivityEndpointFile } from "../src/adapters/activity-endpoint-file.js";
import { resolveActivityEndpoint } from "../src/adapters/runner-pane-io.js";
import { resolveStubActivityEndpoint } from "../src/adapters/stub-runner.js";

const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  resolveEndpoint: (env: Record<string, string | undefined>) => { baseUrl?: string };
};

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "act-cred-"))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const FILE_URL = "http://100.64.9.9:17433";
const ENDPOINT = JSON.stringify({ baseUrl: FILE_URL });

describe("writeActivityEndpointFile never writes through a planted link (o9o.151)", () => {
  it("replaces a symlink at activity-endpoint.json with a plain 0600 file and leaves the link's target alone", () => {
    const target = path.join(dir, "elsewhere");
    fs.writeFileSync(target, "untouched", { mode: 0o600 });
    fs.symlinkSync(target, path.join(dir, "activity-endpoint.json"));
    writeActivityEndpointFile(dir, { baseUrl: FILE_URL });
    expect(fs.readFileSync(target, "utf8")).toBe("untouched");
    const st = fs.lstatSync(path.join(dir, "activity-endpoint.json"));
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(readActivityEndpointFile(dir)).toEqual({ baseUrl: FILE_URL });
  });
});

describe("every reader of activity-endpoint.json takes its URL only from a plain file of ours, and they agree (o9o.151)", () => {
  interface Fixture { name: string; make: (p: string) => void; accepted: boolean }
  const plain = (mode: number) => (p: string) => { fs.writeFileSync(p, ENDPOINT); fs.chmodSync(p, mode); };
  const FIXTURES: Fixture[] = [
    { name: "0600, ours", make: plain(0o600), accepted: true },
    { name: "0400, ours", make: plain(0o400), accepted: true },
    { name: "0640 (group can read)", make: plain(0o640), accepted: false },
    { name: "0604 (others can read)", make: plain(0o604), accepted: false },
    { name: "0620 (group can write)", make: plain(0o620), accepted: false },
    { name: "a symlink to a 0600 file", make: (p) => { const t = p + ".real"; plain(0o600)(t); fs.symlinkSync(t, p); }, accepted: false },
    { name: "a directory", make: (p) => { fs.mkdirSync(p, { mode: 0o700 }); }, accepted: false },
    { name: "a hard link (a second name reaches the same 0600 file)", make: (p) => { plain(0o600)(p); fs.linkSync(p, p + ".second-name"); }, accepted: false },
    { name: "a FIFO (the open must not hang)", make: (p) => execFileSync("mkfifo", ["-m", "600", p]), accepted: false },
    { name: "over the 16 KiB cap", make: (p) => { fs.writeFileSync(p, JSON.stringify({ baseUrl: FILE_URL, pad: "x".repeat(17 * 1024) })); fs.chmodSync(p, 0o600); }, accepted: false },
  ];
  const env = (home: string) => ({ OPENRIG_HOME: home, HOME: home });

  for (const f of FIXTURES) {
    it(`${f.name}: ${f.accepted ? "taken" : "refused"} by all four readers`, () => {
      f.make(path.join(dir, "activity-endpoint.json"));
      const verdicts = {
        daemon: readActivityEndpointFile(dir)?.baseUrl === FILE_URL,
        runner: resolveActivityEndpoint(env(dir))?.baseUrl === FILE_URL,
        stub: resolveStubActivityEndpoint(env(dir))?.baseUrl === FILE_URL,
        relay: relay.resolveEndpoint(env(dir)).baseUrl === FILE_URL,
      };
      expect(verdicts).toEqual({ daemon: f.accepted, runner: f.accepted, stub: f.accepted, relay: f.accepted });
    });
  }

  it("CONTROL: a URL in the environment is still used when the file is refused (only the file is distrusted)", () => {
    plain(0o644)(path.join(dir, "activity-endpoint.json"));
    const e = { ...env(dir), OPENRIG_URL: "http://100.64.7.8:7433" };
    expect(relay.resolveEndpoint(e)).toEqual({ baseUrl: "http://100.64.7.8:7433" });
    expect(resolveActivityEndpoint(e)).toEqual({ baseUrl: "http://100.64.7.8:7433" });
    expect(resolveStubActivityEndpoint(e)).toEqual({ baseUrl: "http://100.64.7.8:7433" });
  });
});
