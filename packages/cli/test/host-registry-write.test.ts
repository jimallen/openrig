import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { addHostEntry, loadHostRegistry, SECRET_SHAPED_FIELDS, validateHostRegistry } from "../src/host-registry.js";

// OPR.0.4.4.13 FR-1 — the registry write path: ONE validation source (the
// loader's rules, verbatim), atomic write, duplicate refusal, and the
// qa1-guard ROUND-TRIP proof (add → loader reads back the identical entry).
describe("addHostEntry (rig host add write path)", () => {
  let dir: string;
  let regPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostreg-"));
    regPath = path.join(dir, "hosts.yaml");
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("round-trip: add on a MISSING file creates it and the loader reads back the identical entry", () => {
    const res = addHostEntry({ id: "vps-1", transport: "ssh", target: "vps-1.tailnet", user: "openrig" }, regPath);
    expect(res.ok).toBe(true);
    const loaded = loadHostRegistry(regPath);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.registry.hosts).toEqual([{ id: "vps-1", transport: "ssh", target: "vps-1.tailnet", user: "openrig" }]);
    }
  });

  it("round-trip: http entry by its URL survives identically", () => {
    const res = addHostEntry({ id: "h1", transport: "http", url: "http://100.1.2.3:7433", notes: "factory" }, regPath);
    expect(res.ok).toBe(true);
    const loaded = loadHostRegistry(regPath);
    expect(loaded.ok && loaded.registry.hosts[0]).toEqual({ id: "h1", transport: "http", url: "http://100.1.2.3:7433", notes: "factory" });
  });

  it("validation parity: add-time errors ARE the loader's errors (same fixture, same message)", () => {
    const badEntry = { id: "h1", transport: "http", url: "" };
    const addRes = addHostEntry(badEntry, regPath);
    const loadRes = validateHostRegistry({ hosts: [badEntry] }, regPath);
    expect(addRes.ok).toBe(false);
    expect(loadRes.ok).toBe(false);
    if (!addRes.ok && !loadRes.ok) expect(addRes.error).toBe(loadRes.error);
  });

  it("refuses duplicate host ids with the loader's own duplicate error", () => {
    expect(addHostEntry({ id: "dup", transport: "ssh", target: "a" }, regPath).ok).toBe(true);
    const res = addHostEntry({ id: "dup", transport: "ssh", target: "b" }, regPath);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("duplicate host id 'dup'");
  });

  it("refuses to modify a present-but-invalid registry (never clobbers operator state)", () => {
    fs.writeFileSync(regPath, "hosts: {not-an-array: true}\n");
    const res = addHostEntry({ id: "h1", transport: "ssh", target: "a" }, regPath);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("refusing to modify an invalid registry");
    expect(fs.readFileSync(regPath, "utf-8")).toContain("not-an-array");
  });

  it("appends to an existing valid registry, preserving prior entries", () => {
    addHostEntry({ id: "a", transport: "ssh", target: "a.host" }, regPath);
    addHostEntry({ id: "b", transport: "http", url: "http://b" }, regPath);
    const loaded = loadHostRegistry(regPath);
    expect(loaded.ok && loaded.registry.hosts.map((h) => h.id)).toEqual(["a", "b"]);
  });

  it("transport-appropriate field validation fires at add-time (ssh without target)", () => {
    const res = addHostEntry({ id: "x", transport: "ssh" }, regPath);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("target: required");
  });

  it("P2 (workspaces-43k2.90 F233): rejects every secret-shaped field, case variant, and nested secret without writing", () => {
    const sentinel = "CLI-SECRET-SENTINEL-5521";
    for (const field of SECRET_SHAPED_FIELDS) {
      const res = addHostEntry({ id: "h1", transport: "http", url: "http://h1:7433", [field]: sentinel }, regPath);
      expect(res.ok, field).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("no_secret_values");
        expect(res.error).toContain(`field '${field}'`);
        expect(res.error).not.toContain(sentinel);
      }
    }
    const mixed = addHostEntry({ id: "h1", transport: "http", url: "http://h1:7433", Secret: sentinel }, regPath);
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) {
      expect(mixed.code).toBe("no_secret_values");
      expect(mixed.error).not.toContain(sentinel);
    }
    const nested = addHostEntry({ id: "h1", transport: "http", url: "http://h1:7433", auth: { password: sentinel } }, regPath);
    expect(nested.ok).toBe(false);
    if (!nested.ok) {
      expect(nested.code).toBe("no_secret_values");
      expect(nested.error).not.toContain(sentinel);
    }
    expect(fs.existsSync(regPath)).toBe(false);
  });

  it("R214 N1 (workspaces-43k2.90): refuses padded secret key (' token ') as no_secret_values and legacy case variant ('Bearer_Env') without writing", () => {
    const sentinel = "CLI-PADDED-SECRET-SENTINEL-8832";
    const padded = addHostEntry({ id: "h1", transport: "http", url: "http://h1:7433", " token ": sentinel }, regPath);
    expect(padded.ok).toBe(false);
    if (!padded.ok) {
      expect(padded.code).toBe("no_secret_values");
      expect(padded.error).toContain("field 'token'");
      expect(padded.error).not.toContain(sentinel);
    }
    const legacyCase = addHostEntry({ id: "h1", transport: "http", url: "http://h1:7433", Bearer_Env: "X" }, regPath);
    expect(legacyCase.ok).toBe(false);
    if (!legacyCase.ok) {
      expect(legacyCase.code).toBeUndefined();
      expect(legacyCase.error).toContain("'Bearer_Env' is no longer a host field");
    }
    expect(fs.existsSync(regPath)).toBe(false);
  });
});
