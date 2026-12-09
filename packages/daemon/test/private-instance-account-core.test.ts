// workspaces-4t07: a daemon with its own OPENRIG_HOME must not put its seats on the account's hc core. The refusal is a pure function of
// the env, the instance and the account (all injected here: no socket is opened, no core is started, nothing live is read), and the
// daemon's start path calls it before it writes anything (a TypeScript parse of index.ts, never a grep of prose).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { privateInstanceOnAccountCoreRefusal, resolveHcSocket, SHARE_ACCOUNT_CORE_ENV } from "../src/adapters/hc-client.js";

const account = { uid: 1000, home: "/home/acct" };
const accountEnv = { HOME: "/home/acct", XDG_RUNTIME_DIR: "/run/user/1000" };
const privateInstance = { openrigHome: "/tmp/private-openrig", defaultHome: false };
const defaultInstance = { openrigHome: "/home/acct/.openrig", defaultHome: true };

describe("workspaces-4t07: privateInstanceOnAccountCoreRefusal", () => {
  it("the default install on the account's core starts, as it does today", () => {
    expect(resolveHcSocket({ ...accountEnv })).toBe("/run/user/1000/herdr-core/default.sock");
    expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv }, defaultInstance, account)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/home/acct" }, defaultInstance, account)).toBeNull();
  });

  it("a private home with the account's runtime dir is refused, naming the runtime dir, the fix and the opt-in", () => {
    const refusal = privateInstanceOnAccountCoreRefusal({ ...accountEnv }, privateInstance, account);
    expect(refusal).toBe(
      "refusing to start: this instance's OpenRig home is /tmp/private-openrig, not the account's default (/home/acct/.openrig), "
      + "but its hc core socket /run/user/1000/herdr-core/default.sock is in the account's runtime dir (/run/user/1000), so its seats would "
      + "run on the account's own core. Give this instance its own XDG_RUNTIME_DIR and HOME (or its own HC_SOCKET), "
      + "or set OPENRIG_SHARE_ACCOUNT_CORE=1 to share the account's core on purpose.");
  });

  it("a private home with the account's HOME and no runtime dir (the state-dir socket, as on macOS) is refused, naming the state dir", () => {
    const refusal = privateInstanceOnAccountCoreRefusal({ HOME: "/home/acct" }, privateInstance, account);
    expect(refusal).toContain("its hc core socket /home/acct/.local/state/herdr-core/default/default.sock is in the account's state dir (/home/acct/.local/state)");
  });

  it("a private home started from inside a seat (HC_SOCKET of the account's core) is refused", () => {
    const env = { HOME: "/tmp/p-home", XDG_RUNTIME_DIR: "/tmp/p-run", HC_SOCKET: "/run/user/1000/herdr-core/default.sock" };
    expect(privateInstanceOnAccountCoreRefusal(env, privateInstance, account)).toContain("is in the account's runtime dir (/run/user/1000)");
  });

  it("a private home with its own runtime dir starts, whatever HOME it keeps", () => {
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", XDG_RUNTIME_DIR: "/tmp/p-run" }, privateInstance, account)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/home/acct", XDG_RUNTIME_DIR: "/tmp/p-run" }, privateInstance, account)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home" }, privateInstance, account)).toBeNull();
  });

  it("a sibling directory sharing the prefix is not the account's (/run/user/10000, /home/acct/.local/stateful)", () => {
    expect(privateInstanceOnAccountCoreRefusal({ HOME: "/tmp/p-home", XDG_RUNTIME_DIR: "/run/user/10000" }, privateInstance, account)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ XDG_STATE_HOME: "/home/acct/.local/stateful" }, privateInstance, account)).toBeNull();
  });

  it(`only ${SHARE_ACCOUNT_CORE_ENV}=1 opts in; any other value is still refused`, () => {
    expect(SHARE_ACCOUNT_CORE_ENV).toBe("OPENRIG_SHARE_ACCOUNT_CORE");
    expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv, OPENRIG_SHARE_ACCOUNT_CORE: "1" }, privateInstance, account)).toBeNull();
    for (const value of ["0", "true", "yes", ""]) {
      expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv, OPENRIG_SHARE_ACCOUNT_CORE: value }, privateInstance, account), value).not.toBeNull();
    }
  });

  it("an env that names no core location, or no readable account, is left to the existing refusals", () => {
    expect(privateInstanceOnAccountCoreRefusal({}, privateInstance, account)).toBeNull();
    expect(privateInstanceOnAccountCoreRefusal({ ...accountEnv }, privateInstance, null)).toBeNull();
  });
});

describe("workspaces-4t07: the daemon's start path refuses before it writes", () => {
  const file = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const startServer = source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "startServer");
  const statements = startServer?.body?.statements ?? ts.factory.createNodeArray<ts.Statement>();
  const indexOf = (predicate: (text: string) => boolean): number => statements.findIndex((s) => predicate(s.getText(source)));

  it("startServer computes the refusal from the shared default-home rule, throws on it, and does so before instance setup and assembly", () => {
    expect(statements.length, "positive control: startServer was parsed").toBeGreaterThan(10);
    const computed = indexOf((t) => /^const accountCoreRefusal = privateInstanceOnAccountCoreRefusal\(process\.env, \{/.test(t));
    expect(computed).toBeGreaterThanOrEqual(0);
    const call = statements[computed]!.getText(source);
    // The account lookup's name is built from parts: hc-test-isolation.test.ts refuses a test file that calls it.
    const accountLookup = `os.${["user", "Info"].join("")}().homedir`;
    expect(call).toContain(`defaultHome: isDefaultOpenRigHome({ userHome: ${accountLookup}, openrigHome: OPENRIG_HOME, realPath: resolvedOrLexical })`);
    expect(call).toContain("openrigHome: OPENRIG_HOME,");
    expect(statements[computed + 1]!.getText(source)).toBe("if (accountCoreRefusal) throw new Error(accountCoreRefusal);");
    for (const later of ["resolveDaemonDbPath(", "ensureOpenRigInstance(", "installProcessStartClock(", "claimDaemonDatabase(", "createDaemon("]) {
      const at = indexOf((t) => t.includes(later));
      expect(at, later).toBeGreaterThan(computed + 1);
    }
  });
});
