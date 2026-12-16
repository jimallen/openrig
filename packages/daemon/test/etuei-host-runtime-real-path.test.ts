// workspaces-etuei (coverage-gaps L398): the host's runtime dir is judged as the operating system resolves it, not only as written.
// /var/run/user/<uid> is /run/user/<uid> where /var/run links to /run (sparky); a seat env naming the host's runtime dir or socket
// through such an alias, with a state dir that is not the account's, must be refused exactly as the canonical spelling is.
// The resolver is injected, so every case here is deterministic on any host.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { coreRuntimeLocationRefusal } from "../src/adapters/hc-client.js";

const account = { uid: 1000, home: "/home/u" };
const otherHome = { HOME: "/scratch/other-home" };
const REFUSED = /refusing to start an hc core/;

/** A resolver that maps the given aliases and resolves every other path by path rules only. */
function resolver(aliases: Record<string, string>): (path: string) => string {
  return (path) => aliases[resolve(path)] ?? resolve(path);
}

describe("etuei: XDG_RUNTIME_DIR naming the host's runtime dir through an alias", () => {
  it("is refused when it resolves to /run/user/<uid> and the state dir is not the account's", () => {
    const realPath = resolver({ "/var/run/user/1000": "/run/user/1000" });
    expect(coreRuntimeLocationRefusal({ ...otherHome, XDG_RUNTIME_DIR: "/var/run/user/1000" }, realPath, "linux", account)).toMatch(REFUSED);
  });

  it("is refused when the host's own dir resolves elsewhere and the env names that resolved form", () => {
    const realPath = resolver({ "/run/user/1000": "/var/real/user/1000" });
    expect(coreRuntimeLocationRefusal({ ...otherHome, XDG_RUNTIME_DIR: "/var/real/user/1000" }, realPath, "linux", account)).toMatch(REFUSED);
  });

  it("control: the same alias with the account's own HOME passes (the account's own core)", () => {
    const realPath = resolver({ "/var/run/user/1000": "/run/user/1000" });
    expect(coreRuntimeLocationRefusal({ HOME: "/home/u", XDG_RUNTIME_DIR: "/var/run/user/1000" }, realPath, "linux", account)).toBeNull();
  });

  it("control: a private runtime dir that resolves to itself passes with a private HOME", () => {
    expect(coreRuntimeLocationRefusal({ ...otherHome, XDG_RUNTIME_DIR: "/scratch/run" }, resolver({}), "linux", account)).toBeNull();
  });
});

describe("etuei: HC_SOCKET under a symlinked parent that is the host's runtime dir", () => {
  it("is refused when the socket resolves under /run/user/<uid>", () => {
    const realPath = resolver({ "/srv/link/herdr-core/default.sock": "/run/user/1000/herdr-core/default.sock" });
    expect(coreRuntimeLocationRefusal({ ...otherHome, HC_SOCKET: "/srv/link/herdr-core/default.sock" }, realPath, "linux", account)).toMatch(REFUSED);
  });

  it("control: a socket that resolves outside the host's runtime dir passes", () => {
    expect(coreRuntimeLocationRefusal({ ...otherHome, HC_SOCKET: "/scratch/run/default.sock" }, resolver({}), "linux", account)).toBeNull();
  });
});

describe("etuei: a runtime dir or socket the operating system cannot resolve is refused (fail closed)", () => {
  const throwing = (bad: string) => (path: string): string => {
    if (resolve(path) === bad) throw new Error(`cannot resolve ${path}`);
    return resolve(path);
  };

  it("an unresolvable XDG_RUNTIME_DIR is refused, naming the path", () => {
    const refusal = coreRuntimeLocationRefusal({ ...otherHome, XDG_RUNTIME_DIR: "/scratch/loop" }, throwing("/scratch/loop"), "linux", account);
    expect(refusal).toMatch(/runtime dir \/scratch\/loop cannot be resolved/);
  });

  it("an unresolvable HC_SOCKET is refused, naming the path", () => {
    const refusal = coreRuntimeLocationRefusal({ ...otherHome, HC_SOCKET: "/scratch/loop/x.sock" }, throwing("/scratch/loop/x.sock"), "linux", account);
    expect(refusal).toMatch(/socket \/scratch\/loop\/x\.sock cannot be resolved/);
  });

  it("an absent host runtime dir is not a refusal by itself (its written form still counts)", () => {
    expect(coreRuntimeLocationRefusal({ ...otherHome, XDG_RUNTIME_DIR: "/scratch/run" }, throwing("/run/user/1000"), "linux", account)).toBeNull();
    expect(coreRuntimeLocationRefusal({ ...otherHome, XDG_RUNTIME_DIR: "/run/user/1000" }, throwing("/run/user/1000"), "linux", account)).toMatch(REFUSED);
  });
});
