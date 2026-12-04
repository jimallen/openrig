// workspaces-06u5 N3: the default-home rule (D2 withholds the loopback test listener from the default home; OF-208 lets only its daemon
// run the real simctl). The rule is pure; the caller injects where the OS opens a path. A fake resolver stands in for the OS here.
import { describe, expect, it } from "vitest";
import { isDefaultOpenRigHome } from "../src/domain/default-home.js";

const userHome = "/home/u";
const links: Record<string, string> = { "/alias": "/home/u/.openrig", "/home/u/.openrig": "/home/u/.openrig", "/elsewhere": "/elsewhere" };
const realPath = (p: string): string => {
  const real = links[p];
  if (real === undefined) throw new Error(`cannot resolve ${p}`);
  return real;
};

describe("isDefaultOpenRigHome", () => {
  it("lexically equal paths are the default home, with or without a resolver", () => {
    expect(isDefaultOpenRigHome({ userHome, openrigHome: "/home/u/.openrig" })).toBe(true);
    expect(isDefaultOpenRigHome({ userHome, openrigHome: "/home/u/x/../.openrig/", realPath })).toBe(true);
  });

  it("a symlinked alias is the default home by real path", () => {
    expect(isDefaultOpenRigHome({ userHome, openrigHome: "/alias", realPath })).toBe(true);
  });

  it("without a resolver the alias is compared lexically (the simulator call site)", () => {
    expect(isDefaultOpenRigHome({ userHome, openrigHome: "/alias" })).toBe(false);
  });

  it("another real directory is not the default home", () => {
    expect(isDefaultOpenRigHome({ userHome, openrigHome: "/elsewhere", realPath })).toBe(false);
  });

  it("a path the resolver cannot resolve fails closed: the default home", () => {
    expect(isDefaultOpenRigHome({ userHome, openrigHome: "/unresolvable", realPath })).toBe(true);
  });

  it("an empty argument is never the default home", () => {
    expect(isDefaultOpenRigHome({ userHome: "", openrigHome: "/alias", realPath })).toBe(false);
    expect(isDefaultOpenRigHome({ userHome, openrigHome: "", realPath })).toBe(false);
  });
});
