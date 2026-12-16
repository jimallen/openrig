// 39r49 L400: the start path refuses a private instance whose hc core socket the OS cannot resolve (a dangling link on the way), since
// that socket cannot be told apart from the account's own core. accountCoreRefusalAtStart must hand the refusal the OS resolver, which
// throws there, not a resolver that falls back to the lexical path (which would let the instance start).
import { mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { accountCoreRefusalAtStart } from "../src/index.js";
import { mkTemp } from "./helpers/temp-roots.js";

describe("accountCoreRefusalAtStart: an unresolvable core socket", () => {
  it("refuses a private instance whose HC_SOCKET runs through a dangling link", () => {
    const root = mkTemp(join(tmpdir(), "39r49-l400-"));
    const home = join(root, "acct-home");
    mkdirSync(home);
    symlinkSync(join(root, "missing"), join(root, "dangling"));
    const env = { HOME: join(root, "p-home"), HC_SOCKET: join(root, "dangling", "default.sock") };
    const refusal = accountCoreRefusalAtStart(env, join(root, "private-openrig"), { uid: 1000, home });
    expect(refusal).toContain("cannot be resolved by the operating system, so it cannot be told apart from the account's own core");
  });

  it("starts a private instance whose HC_SOCKET is resolvable and outside the account's dirs", () => {
    const root = mkTemp(join(tmpdir(), "39r49-l400-ok-"));
    const home = join(root, "acct-home");
    mkdirSync(home);
    const env = { HOME: join(root, "p-home"), HC_SOCKET: join(root, "run", "default.sock") };
    expect(accountCoreRefusalAtStart(env, join(root, "private-openrig"), { uid: 1000, home })).toBeNull();
  });
});
