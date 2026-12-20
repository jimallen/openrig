import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify as stringifyYaml } from "yaml";
import {
  validateHumanFragment,
  addHumanFragment,
  registerSingleHuman,
  projectHumans,
  writeProjection,
  loadHumanRegistry,
  humansDir,
  projectionPath,
  type HumanFragment,
} from "../src/domain/gateway/human-registry.js";
import { must } from "./helpers/must.js";
import * as surface from "../src/gateway-human-registry-surface.js";

// M1 A3 — human fragments + generated registry projection. Schema b2a2594b
// (prefs per-ENTITY, role per-BINDING). Proof-5: two fragments -> projection;
// a fragment edit re-projects; the projection hand-edit refuses.

function fragment(over: Partial<HumanFragment> = {}): Record<string, unknown> {
  const entityId = over.entityId ?? "mike";
  return {
    entityId,
    class: "human",
    displayName: "Mike",
    address: `${entityId}@external`, // the registered convention; override to test the pin
    connectorBindings: [
      { kind: "slack", connectorRef: "slack-main", secretsRef: "vault://slack/mike", role: "primary" },
    ],
    prefs: { deliveryClass: "B" },
    ...over,
  };
}

describe("single-human registration domain boundary", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "single-human-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("runs registration for an empty registry or the existing human", async () => {
    let calls = 0;
    const register = () => { calls++; return Promise.resolve("registered"); };
    expect(await registerSingleHuman("mike", home, nodeHumanRegistryFiles, register)).toEqual({ ok: true, value: "registered" });
    expect(addHumanFragment(fragment(), home, nodeHumanRegistryFiles).ok).toBe(true);
    expect(await registerSingleHuman("mike", home, nodeHumanRegistryFiles, register)).toEqual({ ok: true, value: "registered" });
    expect(calls).toBe(2);
  });

  it("refuses a second human before running the registration", async () => {
    expect(addHumanFragment(fragment(), home, nodeHumanRegistryFiles).ok).toBe(true);
    let ran = false;
    const result = await registerSingleHuman("alex", home, nodeHumanRegistryFiles, () => { ran = true; return Promise.resolve(); });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("a human is already configured (mike)");
    expect(ran).toBe(false);
    expect(existsSync(join(humansDir(home), "alex.yaml"))).toBe(false);
  });

  it("the exported addHumanFragment refuses a second distinct human itself (43k2.97 F241)", () => {
    expect(surface.addHumanFragment(fragment(), home).ok).toBe(true);
    const projectionBefore = readFileSync(projectionPath(home), "utf8");
    const second = surface.addHumanFragment(fragment({ entityId: "alex", displayName: "Alex" }), home);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toContain("a human is already configured (mike)");
    expect(existsSync(join(humansDir(home), "alex.yaml"))).toBe(false);
    expect(readFileSync(projectionPath(home), "utf8")).toBe(projectionBefore);
  });

  it("the domain writer keeps replace of the configured human and refuses a newcomer beside hand-authored humans", () => {
    expect(addHumanFragment(fragment(), home, nodeHumanRegistryFiles).ok).toBe(true);
    writeFileSync(join(humansDir(home), "founder.yaml"), stringifyYaml(fragment({ entityId: "founder", displayName: "Founder" })));
    expect(addHumanFragment(fragment({ displayName: "Mike Renamed" }), home, nodeHumanRegistryFiles, { replace: true }).ok).toBe(true);
    const third = addHumanFragment(fragment({ entityId: "alex", displayName: "Alex" }), home, nodeHumanRegistryFiles);
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.error).toContain("a human is already configured (founder, mike)");
    expect(existsSync(join(humansDir(home), "alex.yaml"))).toBe(false);
  });

  it("fails closed on an unreadable registry before running the registration", async () => {
    expect(addHumanFragment(fragment(), home, nodeHumanRegistryFiles).ok).toBe(true);
    writeFileSync(join(humansDir(home), "mike.yaml"), "not: [valid");
    let ran = false;
    const result = await registerSingleHuman("alex", home, nodeHumanRegistryFiles, () => { ran = true; return Promise.resolve(); });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("cannot verify the single-human boundary");
    expect(ran).toBe(false);
    expect(existsSync(join(humansDir(home), "alex.yaml"))).toBe(false);
  });
});

describe("A3 human-fragment validation (add-time == load-time)", () => {
  it("accepts a well-formed fragment", () => {
    const r = validateHumanFragment(fragment());
    expect(r.ok).toBe(true);
  });

  it("rejects an unknown class (closed enum)", () => {
    const r = validateHumanFragment(fragment({ class: "agent" as HumanFragment["class"] }));
    expect(r.ok).toBe(false);
  });

  it("rejects an unknown connector kind (closed enum)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "telegram", connectorRef: "x", secretsRef: "v", role: "primary" }] });
    expect(r.ok).toBe(false);
  });

  it("rejects zero connectorBindings (>=1)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [] });
    expect(r.ok).toBe(false);
  });

  it("rejects an entity with NO primary binding (exactly-one-primary)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "slack", connectorRef: "x", secretsRef: "v", role: "secondary" }] });
    expect(r.ok).toBe(false);
  });

  it("rejects an entity with TWO primary bindings (exactly-one-primary)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [
      { kind: "slack", connectorRef: "a", secretsRef: "v1", role: "primary" },
      { kind: "slack", connectorRef: "b", secretsRef: "v2", role: "primary" },
    ] });
    expect(r.ok).toBe(false);
  });

  it("accepts multiple bindings with exactly one primary (per-binding routing)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [
      { kind: "slack", connectorRef: "a", secretsRef: "v1", role: "primary" },
      { kind: "slack", connectorRef: "b", secretsRef: "v2", role: "secondary" },
    ] });
    expect(r.ok).toBe(true);
  });

  it("rejects a bad deliveryClass (A-D closed set)", () => {
    const r = validateHumanFragment({ ...fragment(), prefs: { deliveryClass: "E" } });
    expect(r.ok).toBe(false);
  });

  it("rejects an empty secretsRef (pointer required, never the secret)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "slack", connectorRef: "x", secretsRef: "", role: "primary" }] });
    expect(r.ok).toBe(false);
  });

  it("rejects a non-slug entityId", () => {
    expect(validateHumanFragment(fragment({ entityId: "Mike Jones" })).ok).toBe(false);
    expect(validateHumanFragment(fragment({ entityId: "../evil" })).ok).toBe(false);
  });

  it("a historical session reference is not a registry entity id", () => {
    expect(validateHumanFragment(fragment({ entityId: "human-operator@kernel" })).ok).toBe(false);
  });
});

describe("A3 proof-5 — fragments -> generated projection; re-project; hand-edit refuses", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "a3-humans-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("nobody registered (no fragments, no projection): still refused, saying so and naming rig gateway human add", () => {
    const loaded = loadHumanRegistry(home, nodeHumanRegistryFiles);
    expect(loaded).toEqual({
      ok: false,
      error: "no human configured yet — register one: rig gateway human add <entityId> --display-name … --binding … --delivery-class …",
      noHumans: true,
    });
    expect(existsSync(projectionPath(home))).toBe(false); // a load never creates the projection
  });

  it("fragments present but the projection missing keeps the projection repair message", () => {
    expect(addHumanFragment(fragment({ entityId: "mike" }), home, nodeHumanRegistryFiles).ok).toBe(true);
    rmSync(projectionPath(home));
    expect(loadHumanRegistry(home, nodeHumanRegistryFiles)).toEqual({ ok: false, error: `registry projection missing at ${projectionPath(home)} — re-project from the fragments` });
  });

  it("two fragments (founder + one) -> projection lists BOTH, sorted, DO-NOT-EDIT header", () => {
    expect(addHumanFragment(fragment({ entityId: "mike", address: "mike@external" }), home, nodeHumanRegistryFiles).ok).toBe(true);
    // A second human is hand-authored (the writer refuses a newcomer, 43k2.97); re-projecting lists both.
    writeFileSync(join(humansDir(home), "founder.yaml"), stringifyYaml(fragment({ entityId: "founder", displayName: "Founder", address: "founder@external" })));
    expect(writeProjection(home, nodeHumanRegistryFiles).ok).toBe(true);

    // both fragment files exist
    expect(existsSync(join(humansDir(home), "mike.yaml"))).toBe(true);
    expect(existsSync(join(humansDir(home), "founder.yaml"))).toBe(true);

    const proj = readFileSync(projectionPath(home), "utf8");
    expect(proj).toContain("GENERATED FILE — DO NOT EDIT");

    const loaded = loadHumanRegistry(home, nodeHumanRegistryFiles);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.entities.map((e) => e.entityId)).toEqual(["founder", "mike"]); // sorted
    }
  });

  it("L21: human fragment and generated projection files are created with mode 0600", () => {
    expect(addHumanFragment(fragment({ entityId: "mike" }), home, nodeHumanRegistryFiles).ok).toBe(true);
    expect(statSync(join(humansDir(home), "mike.yaml")).mode & 0o777).toBe(0o600);
    expect(statSync(projectionPath(home)).mode & 0o777).toBe(0o600);
  });

  it("a fragment EDIT re-projects (projection tracks the fragment = truth)", () => {
    addHumanFragment(fragment({ entityId: "mike", prefs: { deliveryClass: "B" } }), home, nodeHumanRegistryFiles);
    const before = readFileSync(projectionPath(home), "utf8");
    // edit the fragment via the EXPLICIT replace path (deliveryClass B -> D) + re-project
    expect(addHumanFragment(fragment({ entityId: "mike", prefs: { deliveryClass: "D" } }), home, nodeHumanRegistryFiles, { replace: true }).ok).toBe(true);
    const after = readFileSync(projectionPath(home), "utf8");
    expect(after).not.toBe(before);
    expect(after).toContain("deliveryClass: D");
    expect(loadHumanRegistry(home, nodeHumanRegistryFiles).ok).toBe(true);
  });

  it("a HAND-EDIT of the projection is REFUSED at load (fragment is truth)", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home, nodeHumanRegistryFiles);
    expect(loadHumanRegistry(home, nodeHumanRegistryFiles).ok).toBe(true); // clean
    // hand-edit the generated projection
    const p = projectionPath(home);
    writeFileSync(p, readFileSync(p, "utf8") + "\n# sneaky hand edit\n");
    const loaded = loadHumanRegistry(home, nodeHumanRegistryFiles);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toMatch(/HAND-EDITED|DRIFT/i);
  });

  it("a canonically serialized legacy semantic hand-edit is REFUSED at load", () => {
    const original = fragment({ entityId: "founder", displayName: "Founder", address: "founder@external" });
    addHumanFragment(original, home, nodeHumanRegistryFiles);
    const path = projectionPath(home);
    const legacy = readFileSync(path, "utf8").replace(
      /# Projection format: v2 content-addressed\n# projection-body-sha256: [a-f0-9]{64}\n/,
      "",
    );
    const originalBody = stringifyYaml({ entities: [original] });
    expect(legacy.endsWith(originalBody)).toBe(true);
    const handEdited = legacy.slice(0, -originalBody.length) + stringifyYaml({
      entities: [fragment({ entityId: "founder", displayName: "Hand Edited Founder", address: "founder@external" })],
    });
    writeFileSync(path, handEdited);

    const loaded = loadHumanRegistry(home, nodeHumanRegistryFiles);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toMatch(/HAND-EDITED|DRIFT/i);
    expect(readFileSync(path, "utf8")).toBe(handEdited);
  });

  it("passive reads validate a compatible legacy projection without rewriting it", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home, nodeHumanRegistryFiles);
    const path = projectionPath(home);
    const legacy = readFileSync(path, "utf8").replace(
      /# Projection format: v2 content-addressed\n# projection-body-sha256: [a-f0-9]{64}\n/, "",
    );
    writeFileSync(path, legacy);
    expect(loadHumanRegistry(home, nodeHumanRegistryFiles, { readOnly: true }).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(legacy);
  });

  it("accepts a canonical legacy projection once and rewrites it to the content-addressed format", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home, nodeHumanRegistryFiles);
    const path = projectionPath(home);
    const legacy = readFileSync(path, "utf8").replace(
      /# Projection format: v2 content-addressed\n# projection-body-sha256: [a-f0-9]{64}\n/,
      "",
    );
    writeFileSync(path, legacy);

    expect(loadHumanRegistry(home, nodeHumanRegistryFiles).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toMatch(/Projection format: v2 content-addressed/);
  });

  it("an INVALID fragment on disk fails projection LOUD (load-time == add-time)", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home, nodeHumanRegistryFiles);
    // plant a structurally-invalid fragment beside the valid one
    writeFileSync(join(humansDir(home), "bad.yaml"), "entityId: bad\nclass: human\n"); // missing bindings/prefs
    const proj = projectHumans(home, nodeHumanRegistryFiles);
    expect(proj.ok).toBe(false);
  });

  it("a filename != <entityId>.yaml is refused (collision-free key)", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home, nodeHumanRegistryFiles); // creates humansDir + mike.yaml
    // a valid-content fragment under the WRONG filename (entityId "mike" in wrongname.yaml)
    writeFileSync(join(humansDir(home), "wrongname.yaml"), stringifyYaml(fragment({ entityId: "mike" })));
    const proj = projectHumans(home, nodeHumanRegistryFiles);
    expect(proj.ok).toBe(false);
  });

  // pt2 r1 MUST — no silent clobber (managed-config data-safety; mirror addHostEntry).
  it("addHumanFragment REFUSES an existing entityId (no silent overwrite)", () => {
    expect(addHumanFragment(fragment({ entityId: "founder", displayName: "Founder" }), home, nodeHumanRegistryFiles).ok).toBe(true);
    const dup = addHumanFragment(fragment({ entityId: "founder", displayName: "Impostor" }), home, nodeHumanRegistryFiles);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toMatch(/exists|already/i);
    // the on-disk fragment is UNCHANGED (no clobber)
    const loaded = loadHumanRegistry(home, nodeHumanRegistryFiles);
    expect(loaded.ok && must(loaded.entities[0]).displayName).toBe("Founder");
  });

  it("addHumanFragment { replace: true } is the EXPLICIT update path", () => {
    addHumanFragment(fragment({ entityId: "founder", displayName: "Founder" }), home, nodeHumanRegistryFiles);
    const r = addHumanFragment(fragment({ entityId: "founder", displayName: "Founder Renamed" }), home, nodeHumanRegistryFiles, { replace: true });
    expect(r.ok).toBe(true);
    const loaded = loadHumanRegistry(home, nodeHumanRegistryFiles);
    expect(loaded.ok && must(loaded.entities[0]).displayName).toBe("Founder Renamed");
  });
});

describe("A3 pt2 — hardening (r1 pooled notes)", () => {
  it("rejects UNKNOWN top-level keys (a typo must not silently degrade)", () => {
    expect(validateHumanFragment({ ...fragment(), bogus: 1 }).ok).toBe(false);
  });
  it("rejects an unknown key inside prefs (awya: typo)", () => {
    expect(validateHumanFragment({ ...fragment(), prefs: { deliveryClass: "B", awya: true } }).ok).toBe(false);
  });
  it("rejects an unknown key inside a connectorBinding", () => {
    expect(validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "slack", connectorRef: "x", secretsRef: "v", role: "primary", bogus: 1 }] }).ok).toBe(false);
  });
  it("pins address to <entityId>@external (mike@externalx is NOT a registered ref)", () => {
    expect(validateHumanFragment(fragment({ entityId: "mike", address: "mike@externalx" })).ok).toBe(false);
    expect(validateHumanFragment(fragment({ entityId: "mike", address: "mike@external" })).ok).toBe(true);
    expect(validateHumanFragment(fragment({ entityId: "mike", address: "other@external" })).ok).toBe(false); // must match entityId
  });
});

// (the `rig gateway human add` VERB integration tests moved to cli/test/
// gateway-human-registry-verb.test.ts — the verb lives in the cli package and
// lazy-imports this module via the @openrig/daemon/gateway-human-registry subpath.)
