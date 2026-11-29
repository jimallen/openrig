import type { CredentialProtection } from "../../src/adapters/verified-credential-fetch.js";

/** In-memory test transport: callers use this only for fakes that never open a socket. */
export const fakeCredentialProtection: CredentialProtection = {
  ownership: { ownedByCurrentUser: () => true },
  protectFetch: (transport) => transport,
};
