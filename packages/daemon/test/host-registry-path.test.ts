// workspaces-egy6.1.1 slice 2b: the hosts registry reader keeps no default path any more. The domain names it from the host's answer (hostRegistryPath), and the composition
// root hands each consumer that path as a function, so the OpenRig home is read when the registry is read (a daemon whose home moves between two reads follows it).

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hostRegistryPath } from "../src/domain/hosts/hosts-registry-reader.js";
import { createNodeHostEnvironment } from "../src/adapters/node-host-environment.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

describe("hostRegistryPath (workspaces-egy6.1.1 slice 2b)", () => {
  it("is hosts.yaml under the OpenRig home the host reports: against the fake host and the real adapter", () => {
    expect(hostRegistryPath(fixedHostEnvironment())).toBe("/fixture/home/.openrig/hosts.yaml");
    expect(hostRegistryPath(fixedHostEnvironment({ openrigHome: "/elsewhere" }))).toBe("/elsewhere/hosts.yaml");
    const real = createNodeHostEnvironment(() => "tmux");
    expect(hostRegistryPath(real)).toBe(join(real.openrigHome(), "hosts.yaml"));
  });

  it("answers from the host when asked: a host whose home moves is followed", () => {
    let home = "/one";
    const host = { openrigHome: () => home };
    expect(hostRegistryPath(host)).toBe("/one/hosts.yaml");
    home = "/two";
    expect(hostRegistryPath(host)).toBe("/two/hosts.yaml");
  });
});

// The composition root names the path for each consumer that has no default: pinned by text (startup.ts runs no unit test end to end), with a positive control.
describe("the composition root wires the hosts registry path from the host (workspaces-egy6.1.1 slice 2b)", () => {
  const startup = readFileSync(join(import.meta.dirname, "..", "src", "startup.ts"), "utf8");
  const WIRED = /hostRegistryPath\(hostEnvironment\)/g;

  it("population: the far daemons, the workflow runtime, the host resolver and the EDG cross-host continuation host registry each name it, as a function where the consumer asks for one", () => {
    expect(startup).toMatch(/new FarDaemons\(\{[^}]*hostRegistryPath: \(\) => hostRegistryPath\(hostEnvironment\)/);
    // Since workspaces-pocg.9.52 startup composes the runtime at the adapter edge (composeWorkflowRuntime), which forwards this dep.
    expect(startup).toMatch(/composeWorkflowRuntime\(\{[^]*?hostRegistryPath: \(\) => hostRegistryPath\(hostEnvironment\)/);
    expect(startup).toMatch(/loadHostRegistry\(nodeCredentialFileReader, hostRegistryPath\(hostEnvironment\)\)/);
    // workspaces-q0ygw.3.4 (EDG P3e): cross-host --on-receipt continuation service and observer read hosts.yaml via edgHostRegistry.
    expect(startup).toMatch(/const edgHostRegistry = \(\) => loadHostRegistry\(nodeCredentialFileReader, hostRegistryPath\(hostEnvironment\)\);/);
    expect(startup.match(WIRED)?.length, "wired uses in startup.ts").toBe(4);
  });

  it("positive control: a constant path or a bare loader call does not match", () => {
    expect("loadHostRegistry(nodeCredentialFileReader, '/x/hosts.yaml')").not.toMatch(/loadHostRegistry\(nodeCredentialFileReader, hostRegistryPath\(hostEnvironment\)\)/);
    expect("new FarDaemons({ selfHost: s, hostRegistryPath: () => '/x' })").not.toMatch(/new FarDaemons\(\{[^}]*hostRegistryPath: \(\) => hostRegistryPath\(hostEnvironment\)/);
  });
});
