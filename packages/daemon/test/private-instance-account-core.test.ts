// workspaces-4t07: a daemon with its own OPENRIG_HOME must not put its seats on the account's hc core. The refusal is a function of
// the env, the instance and the account (all injected here) and of how the OS resolves paths (read-only realpath; the alias rows use
// their own temp dirs or an injected resolver). No socket is opened, no core is started. The daemon's start path calls it before it
// writes anything (a TypeScript parse of index.ts, never a grep of prose).
import { mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { hcSocketSpelling, privateInstanceOnAccountCoreRefusal, resolveHcSocket, SHARE_ACCOUNT_CORE_ENV } from "../src/adapters/hc-client.js";
import { accountCoreRefusalAtStart } from "../src/index.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { osResolvedPath } from "../src/adapters/os-resolved-path.js";
import { must } from "./helpers/must.js";

const account = { uid: 1000, home: "/home/acct" };
const accountEnv = { HOME: "/home/acct", XDG_RUNTIME_DIR: "/run/user/1000" };
const privateInstance = { openrigHome: "/tmp/private-openrig", defaultHome: false };
const defaultInstance = { openrigHome: "/home/acct/.openrig", defaultHome: true };

describe("workspaces-4t07: privateInstanceOnAccountCoreRefusal", () => {
  it("the default install on the account's core starts, as it does today", () => {
    expect(resolveHcSocket({ ...accountEnv })).toBe("/run/user/1000/herdr-core/default.sock");
    expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv }, defaultInstance, account, osResolvedPath)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/home/acct" }, defaultInstance, account, osResolvedPath)).toBeNull();
  });

  it("a private home with the account's runtime dir is refused, naming the runtime dir, the fix and the opt-in", () => {
    const refusal = privateInstanceOnAccountCoreRefusal({ ...accountEnv }, privateInstance, account, osResolvedPath);
    expect(refusal).toBe(
      "refusing to start: this instance's OpenRig home is /tmp/private-openrig, not the account's default (/home/acct/.openrig), "
      + "but its hc core socket /run/user/1000/herdr-core/default.sock is in the account's runtime dir (/run/user/1000), so its seats would "
      + "run on the account's own core. Give this instance its own XDG_RUNTIME_DIR and HOME (or its own HC_SOCKET), "
      + "or set OPENRIG_SHARE_ACCOUNT_CORE=1 to share the account's core on purpose.");
  });

  it("a private home with the account's HOME and no runtime dir (the state-dir socket, as on macOS) is refused, naming the state dir", () => {
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: "/home/acct" }, privateInstance, account, osResolvedPath);
    expect(refusal).toContain("its hc core socket /home/acct/.local/state/herdr-core/default/default.sock is in the account's state dir (/home/acct/.local/state)");
  });

  it("a private home started from inside a seat (HC_SOCKET of the account's core) is refused", () => {
    const env = { HOME: "/tmp/p-home", XDG_RUNTIME_DIR: "/tmp/p-run", HC_SOCKET: "/run/user/1000/herdr-core/default.sock" };
    expect(privateInstanceOnAccountCoreRefusal(env, privateInstance, account, osResolvedPath)).toContain("is in the account's runtime dir (/run/user/1000)");
  });

  it("a private home with its own runtime dir starts, whatever HOME it keeps", () => {
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", XDG_RUNTIME_DIR: "/tmp/p-run" }, privateInstance, account, osResolvedPath)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/home/acct", XDG_RUNTIME_DIR: "/tmp/p-run" }, privateInstance, account, osResolvedPath)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home" }, privateInstance, account, osResolvedPath)).toBeNull();
  });

  it("a sibling directory sharing the prefix is not the account's (/run/user/10000, /home/acct/.local/stateful)", () => {
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", XDG_RUNTIME_DIR: "/run/user/10000" }, privateInstance, account, osResolvedPath)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ XDG_STATE_HOME: "/home/acct/.local/stateful" }, privateInstance, account, osResolvedPath)).toBeNull();
  });

  it(`only ${SHARE_ACCOUNT_CORE_ENV}=1 opts in; any other value is still refused`, () => {
    expect(SHARE_ACCOUNT_CORE_ENV).toBe("OPENRIG_SHARE_ACCOUNT_CORE");
    expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv, OPENRIG_SHARE_ACCOUNT_CORE: "1" }, privateInstance, account, osResolvedPath)).toBeNull();
    for (const value of ["0", "true", "yes", ""]) {
      expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv, OPENRIG_SHARE_ACCOUNT_CORE: value }, privateInstance, account, osResolvedPath), value).not.toBeNull();
    }
  });

  it("an env that names no core location, or no readable account, is left to the existing refusals", () => {
    expect(privateInstanceOnAccountCoreRefusal({}, privateInstance, account, osResolvedPath)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv }, privateInstance, null, osResolvedPath)).toBeNull();
  });
});

describe("workspaces-4t07 review F1: the account's dirs are judged as the OS resolves them", () => {
  /** /var/run is /run on Linux hosts such as sparky: the resolver the OS would apply, injected so the row holds on any host. */
  const varRunIsRun = (p: string) => (p === "/var/run" || p.startsWith("/var/run/") ? `/run${p.slice("/var/run".length)}` : p);
  const asWritten = (p: string) => p;

  it("an alias of the account's runtime dir (XDG_RUNTIME_DIR or HC_SOCKET through /var/run) is refused", () => {
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", XDG_RUNTIME_DIR: "/var/run/user/1000" }, privateInstance, account, varRunIsRun))
      .toContain("is in the account's runtime dir (/run/user/1000)");
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", HC_SOCKET: "/var/run/user/1000/herdr-core/default.sock" }, privateInstance, account, varRunIsRun))
      .toContain("is in the account's runtime dir (/run/user/1000)");
  });

  it("a non-normal HC_SOCKET that names the account's runtime dir is refused even with no resolver", () => {
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", HC_SOCKET: "/run/user/1000x/../1000/herdr-core/default.sock" }, privateInstance, account, asWritten))
      .toContain("is in the account's runtime dir (/run/user/1000)");
  });

  it("a HOME that is a symlink to the account's home (real dirs) is refused: the socket resolves into the account's state dir", () => {
    const root = mkTemp(join(tmpdir(), "4t07-alias-"));
    const home = join(root, "acct");
    mkdirSync(join(home, ".local", "state"), { recursive: true });
    symlinkSync(home, join(root, "alias"));
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: join(root, "alias") }, privateInstance, { uid: 1000, home }, osResolvedPath);
    expect(refusal).toContain("is in the account's state dir");
    // Control: the same layout with a HOME of its own passes.
    mkdirSync(join(root, "other", ".local", "state"), { recursive: true });
    expect(privateInstanceOnAccountCoreRefusal({ HOME: join(root, "other") }, privateInstance, { uid: 1000, home }, osResolvedPath)).toBeNull();
  });

  it("the account's own home path is a symlink (real dirs): a HOME naming the real home is still refused", () => {
    const root = mkTemp(join(tmpdir(), "4t07-acct-alias-"));
    const real = join(root, "real-home");
    mkdirSync(join(real, ".local", "state"), { recursive: true });
    symlinkSync(real, join(root, "acct-link"));
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: real }, privateInstance, { uid: 1000, home: join(root, "acct-link") }, osResolvedPath);
    expect(refusal).toContain("is in the account's state dir");
  });

  it("a socket path the OS cannot resolve (a dangling symlink on the way) is refused: it cannot be told apart from the account's", () => {
    const root = mkTemp(join(tmpdir(), "4t07-dangling-"));
    symlinkSync(join(root, "missing"), join(root, "dangling"));
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", HC_SOCKET: join(root, "dangling", "default.sock") }, privateInstance, account, osResolvedPath);
    expect(refusal).toContain("cannot be resolved by the operating system, so it cannot be told apart from the account's own core");
    expect(refusal).toContain("OPENRIG_SHARE_ACCOUNT_CORE=1");
  });
});

describe("workspaces-2xig (4t07 review F3): a `link/..` location is judged where the OS lands, not where `..` collapses lexically", () => {
  /** <root>/acct is the account's home; <root>/y/lnk -> <acct>/.local/state/sub. Lexically `<root>/y/lnk/..` is <root>/y; the OS follows
   *  the link first and lands in the account's state dir, where hc would bind. */
  const layout = () => {
    const root = mkTemp(join(tmpdir(), "2xig-dotdot-"));
    const acct = join(root, "acct");
    mkdirSync(join(acct, ".local", "state", "sub"), { recursive: true });
    mkdirSync(join(root, "y"));
    symlinkSync(join(acct, ".local", "state", "sub"), join(root, "y", "lnk"));
    return { root, acct, dotdot: `${join(root, "y", "lnk")}/..` };
  };

  it("resolveHcSocket still names exactly what it named before: the spelling, normalized as path.join did", () => {
    const envs: NodeJS.ProcessEnv[] = [
      { XDG_RUNTIME_DIR: "/run/user/1000" }, { XDG_RUNTIME_DIR: "/run/user/1000/" }, { XDG_RUNTIME_DIR: "/tmp/x/lnk/..", HC_SESSION: "s1" },
      { XDG_RUNTIME_DIR: "rel/run" }, { XDG_STATE_HOME: "/tmp/st/./a/../b" }, { HOME: "/home/acct" }, { HOME: "/home/acct/", HC_SESSION: "s.2" },
      { HC_SOCKET: "/x/../y/default.sock" },
    ];
    for (const env of envs) {
      const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
      const session = nonEmpty(env["HC_SESSION"]) ?? "default";
      const before = nonEmpty(env["HC_SOCKET"]) ?? (env["XDG_RUNTIME_DIR"] ? join(env["XDG_RUNTIME_DIR"], "herdr-core", `${session}.sock`)
        : join(nonEmpty(env["XDG_STATE_HOME"]) ?? join(env["HOME"] ?? "", ".local", "state"), "herdr-core", session, `${session}.sock`));
      expect(resolveHcSocket(env), JSON.stringify(env)).toBe(before);
    }
    expect(hcSocketSpelling({ XDG_RUNTIME_DIR: "/tmp/x/lnk/.." })).toBe("/tmp/x/lnk/../herdr-core/default.sock");
  });

  it("XDG_STATE_HOME=<link>/.. into the account's state dir is refused", () => {
    const { acct, dotdot } = layout();
    const refusal = privateInstanceOnAccountCoreRefusal({ XDG_STATE_HOME: dotdot }, privateInstance, { uid: 1000, home: acct }, osResolvedPath);
    expect(refusal).toContain(`is in the account's state dir (${join(acct, ".local", "state")})`);
  });

  it("HC_SOCKET spelled <link>/../herdr-core/... into the account's state dir is refused", () => {
    const { acct, dotdot } = layout();
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", HC_SOCKET: `${dotdot}/herdr-core/default/default.sock` }, privateInstance,
      { uid: 1000, home: acct }, osResolvedPath);
    expect(refusal).toContain(`is in the account's state dir (${join(acct, ".local", "state")})`);
  });

  it("HOME spelled <link>/.. with no XDG_* into the account's home is refused (workspaces-39r49 L412)", () => {
    const root = mkTemp(join(tmpdir(), "2xig-home-dotdot-"));
    const acct = join(root, "acct");
    mkdirSync(join(acct, ".local", "state"), { recursive: true });
    mkdirSync(join(acct, "sub"), { recursive: true });
    mkdirSync(join(root, "y"));
    symlinkSync(join(acct, "sub"), join(root, "y", "lnk"));
    const homeDotDot = `${join(root, "y", "lnk")}/..`;
    expect(hcSocketSpelling({ HOME: homeDotDot })).toBe(`${homeDotDot}/.local/state/herdr-core/default/default.sock`);
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: homeDotDot }, privateInstance, { uid: 1000, home: acct }, osResolvedPath);
    expect(refusal).toContain(`is in the account's state dir (${join(acct, ".local", "state")})`);
  });

  it("the same <link>/.. spelling that lands outside the account's dirs still starts (control)", () => {
    const { root, acct } = layout();
    mkdirSync(join(root, "elsewhere", "sub"), { recursive: true });
    symlinkSync(join(root, "elsewhere", "sub"), join(root, "y", "away"));
    expect(privateInstanceOnAccountCoreRefusal({ XDG_STATE_HOME: `${join(root, "y", "away")}/..` }, privateInstance, { uid: 1000, home: acct }, osResolvedPath))
      .toBeNull();
  });

  // The account's runtime dir is /run/user/<uid> by name, so this row needs the real one, with a folder in it to link to (read only).
  const uid = process.getuid?.() ?? -1;
  const runtimeSub = (() => {
    try { return readdirSync(`/run/user/${String(uid)}`, { withFileTypes: true }).find((e) => e.isDirectory() && !e.isSymbolicLink())?.name ?? null; } catch { return null; }
  })();
  it.skipIf(runtimeSub === null)("XDG_RUNTIME_DIR=<link>/.. into /run/user/<uid> is refused (NOT RUN where /run/user/<uid> has no folder to link to, e.g. macOS)", () => {
    const root = mkTemp(join(tmpdir(), "2xig-run-"));
    symlinkSync(`/run/user/${String(uid)}/${runtimeSub ?? ""}`, join(root, "lnk"));
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", XDG_RUNTIME_DIR: `${join(root, "lnk")}/..` }, privateInstance,
      { uid, home: "/home/acct-2xig" }, osResolvedPath);
    expect(refusal).toContain(`is in the account's runtime dir (/run/user/${String(uid)})`);
  });
});

describe("workspaces-4t07 review N1: the start path's default-home judgement (accountCoreRefusalAtStart)", () => {
  it("a symlink to the account's ~/.openrig is the default home and starts; a private home with the same env is refused", () => {
    const root = mkTemp(join(tmpdir(), "4t07-home-"));
    const home = join(root, "acct");
    mkdirSync(join(home, ".openrig"), { recursive: true });
    symlinkSync(join(home, ".openrig"), join(root, "openrig-link"));
    const env = { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" };
    expect(accountCoreRefusalAtStart(env, join(root, "openrig-link"), { uid: 1000, home })).toBeNull();
    expect(accountCoreRefusalAtStart(env, join(home, ".openrig"), { uid: 1000, home })).toBeNull();
    expect(accountCoreRefusalAtStart(env, join(root, "private-openrig"), { uid: 1000, home })).toContain("is in the account's runtime dir (/run/user/1000)");
  });

  it("the start path resolves the socket as the OS does: a HOME symlinked to the account's home is refused for a private home", () => {
    const root = mkTemp(join(tmpdir(), "4t07-start-alias-"));
    const home = join(root, "acct");
    mkdirSync(join(home, ".local", "state"), { recursive: true });
    symlinkSync(home, join(root, "alias"));
    expect(accountCoreRefusalAtStart({ HOME: join(root, "alias") }, join(root, "private-openrig"), { uid: 1000, home }))
      .toContain("is in the account's state dir");
  });

  it("no readable account: nothing to protect, no refusal", () => {
    expect(accountCoreRefusalAtStart({ ...accountEnv }, "/tmp/private-openrig", null)).toBeNull();
  });
});

describe("workspaces-4t07: the daemon's start path refuses before it writes", () => {
  const file = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const startServer = source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "startServer");
  const statements = startServer?.body?.statements ?? ts.factory.createNodeArray<ts.Statement>();
  const indexOf = (predicate: (text: string) => boolean): number => statements.findIndex((s) => predicate(s.getText(source)));

  it("startServer computes the refusal for its own env, home and account, throws on it, and does so before instance setup and assembly", () => {
    expect(statements.length, "positive control: startServer was parsed").toBeGreaterThan(10);
    const computed = indexOf((t) => t === "const accountCoreRefusal = accountCoreRefusalAtStart(process.env, OPENRIG_HOME, currentAccount());");
    expect(computed).toBeGreaterThanOrEqual(0);
    expect(must(statements[computed + 1]).getText(source)).toBe("if (accountCoreRefusal) throw new Error(accountCoreRefusal);");
    for (const later of ["resolveDaemonDbPath(", "ensureOpenRigInstance(", "installProcessStartClock(", "claimDaemonDatabase(", "createDaemon("]) {
      const at = indexOf((t) => t.includes(later));
      expect(at, later).toBeGreaterThan(computed + 1);
    }
  });
});
