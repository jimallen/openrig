/** A home credential was withheld because ownership of the connected peer could not be proved. */
export class PeerUidUnverifiedError extends Error {
  readonly code = "peer_uid_unverified";
  constructor(origin: string, afterRedirect: boolean) {
    super(`Could not verify that the daemon at ${origin} runs as this user, so the token and request were not sent on this connection.${afterRedirect ? " An earlier redirect request reached a server; check its outcome before repeating the command." : ""} Check the daemon's ownership and the local socket inspection permissions.`);
    this.name = "PeerUidUnverifiedError";
  }
}
