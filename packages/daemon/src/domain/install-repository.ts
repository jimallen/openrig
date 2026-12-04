import type { TimeText } from "./time-values.js";

export interface Install {
  id: string;
  packageId: string;
  targetRoot: string;
  scope: string;
  status: string;
  riskTier: string | null;
  createdAt: TimeText;
  appliedAt: TimeText | null;
  rolledBackAt: TimeText | null;
}

export interface InstallSummary extends Install {
  appliedCount: number;
  deferredCount: null; // Deferred items not persisted in journal — to be added in future phase
}

export interface JournalEntry {
  id: string;
  installId: string;
  seq: number;
  action: string;
  exportType: string;
  classification: string;
  targetPath: string;
  backupPath: string | null;
  beforeHash: string | null;
  afterHash: string | null;
  status: string;
  createdAt: TimeText;
}

export interface InstallRepository {
  sharesConnectionWith(handle: object): boolean;
  isConnectionSharedBy(other: { sharesConnectionWith(handle: object): boolean }): boolean;
  createInstall(packageId: string, targetRoot: string, scope: string, bootstrapId?: string): Install;
  updateInstallStatus(installId: string, status: string): void;
  getInstall(installId: string): Install | null;
  listInstallSummaries(packageId: string): InstallSummary[];
  listInstalls(packageId?: string): Install[];
  createJournalEntry(opts: {
    installId: string; action: string; exportType: string; classification: string; targetPath: string;
    backupPath?: string; beforeHash?: string; afterHash?: string; status?: string;
  }): JournalEntry;
  getJournalEntries(installId: string): JournalEntry[];
}
