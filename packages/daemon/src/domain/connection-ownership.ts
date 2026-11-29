/** A connected client socket and the corresponding server-side tuple. */
export interface SocketEndpoint { address: string; port: number }
export interface ConnectedSocket { local: SocketEndpoint; peer: SocketEndpoint }
export interface ConnectionOwnership { ownedByCurrentUser(connection: ConnectedSocket): boolean }
/** Whether the connected peer belongs to this host; failure must not be treated as remote. */
export interface ConnectionLocality { isLocal(connection: ConnectedSocket): boolean }
export interface ObservedSocket { local: SocketEndpoint; remote: SocketEndpoint; uid: number }

/** A positive result requires one and only one established server-side match. */
export function serverOwnedByUser(connection: ConnectedSocket, rows: readonly ObservedSocket[], uid: number): boolean {
  const matches = rows.filter((row) => row.local.address === connection.peer.address && row.local.port === connection.peer.port
    && row.remote.address === connection.local.address && row.remote.port === connection.local.port);
  return matches.length === 1 && matches[0]?.uid === uid;
}
