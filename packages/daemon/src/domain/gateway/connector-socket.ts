// workspaces-pocg.3 step 4, hexagonal burn-down: the connector's socket as the gateway's domain sees it: text frames out, text chunks in, an error and a close to hear of.
// The node adapter (src/adapters/node-connector-socket.ts) dials the unix socket; the gateway domain (transport.ts, gateway-process.ts) frames, decodes and dispatches.
// This component is retired in place (see gateway-subsystem.ts): the port only keeps it compiling without a node import in the domain.

export interface ConnectorSocket {
  write(text: string): void;
  /** Each chunk of text the connector sent (utf8). */
  onText(listener: (chunk: string) => void): void;
  /** A socket-level error (connector down or dropped). A listener is ALWAYS attached by the dialler's caller, so it never goes unhandled. */
  onError(listener: (error: Error) => void): void;
  onClose(listener: () => void): void;
  /** Ends and destroys the socket; never throws. */
  close(): void;
}

/** Out-dials the connector at `socketPath`. */
export type DialConnector = (socketPath: string) => ConnectorSocket;
