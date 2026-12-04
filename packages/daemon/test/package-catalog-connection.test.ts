import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqlitePackageRepository } from "../src/adapters/sqlite-package-repository.js";
import { SqliteInstallRepository as InstallRepository } from "../src/adapters/sqlite-install-repository.js";
import { InstallEngine } from "../src/domain/install-engine.js";
import { InstallVerifier } from "../src/domain/install-verifier.js";
import type { PackageRepository } from "../src/domain/package-repository.js";
import { PackageInstallService } from "../src/domain/package-install-service.js";

it("retains the package install service's same-connection refusal", () => {
  const one = createDb();
  const two = createDb();
  try {
    const installRepo = new InstallRepository(one);
    const packageRepo = new SqlitePackageRepository(two);
    const installEngine = new InstallEngine(installRepo, { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {}, deleteFile: () => {} });
    const installVerifier = new InstallVerifier(installRepo, packageRepo, { readFile: () => "", exists: () => false });
    expect(() => new PackageInstallService({ packageRepo, installRepo, installEngine, installVerifier })).toThrow("PackageInstallService: installRepo must share the same db handle");
    const same = new SqlitePackageRepository(one);
    const port: PackageRepository = {
      sharesConnectionWith: (handle) => same.sharesConnectionWith(handle),
      createPackage: (input) => same.createPackage(input),
      getPackage: (id) => same.getPackage(id),
      findByNameVersion: (name, version) => same.findByNameVersion(name, version),
      listPackages: () => same.listPackages(),
      listPackageSummaries: () => same.listPackageSummaries(),
    };
    expect(() => new PackageInstallService({ packageRepo: port, installRepo, installEngine, installVerifier })).not.toThrow();
  } finally { one.close(); two.close(); }
});
