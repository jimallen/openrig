/** Ephemeral proof that a direct send claimed a pump-owned message before any other claim. */
export class DeliveryAttributionLedger {
  private readonly firstDirectClaims = new Set<string>();

  recordFirstDirectClaim(id: string): void { this.firstDirectClaims.add(id); }
  hasFirstDirectClaim(id: string): boolean { return this.firstDirectClaims.has(id); }
  invalidate(id: string): void { this.firstDirectClaims.delete(id); }
}
