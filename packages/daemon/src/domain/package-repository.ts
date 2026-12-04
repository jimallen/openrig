import type { TimeText } from "./time-values.js";

export interface Package {
  id: string;
  name: string;
  version: string;
  sourceKind: string;
  sourceRef: string;
  manifestHash: string;
  summary: string | null;
  createdAt: TimeText;
}

export interface PackageSummary extends Package {
  installCount: number;
  latestInstallStatus: string | null;
}

export interface PackageRepository {
  sharesConnectionWith(handle: unknown): boolean;
  createPackage(opts: { name: string; version: string; sourceKind: string; sourceRef: string; manifestHash: string; summary?: string }): Package;
  getPackage(id: string): Package | null;
  findByNameVersion(name: string, version: string): Package | null;
  listPackages(): Package[];
  listPackageSummaries(): PackageSummary[];
}
