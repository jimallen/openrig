// workspaces-pocg.3 step 4: the node implementation of the gateway's DialConnector (domain/gateway/connector-socket.ts): a unix-socket connection, utf8 text.
import { createConnection } from "node:net";
import type { ConnectorSocket, DialConnector } from "../domain/gateway/connector-socket.js";

export const dialConnectorSocket: DialConnector = (socketPath): ConnectorSocket => {
  const socket = createConnection(socketPath);
  socket.setEncoding("utf8");
  return {
    write: (text) => { socket.write(text); },
    onText: (listener) => { socket.on("data", listener); },
    onError: (listener) => { socket.on("error", listener); },
    onClose: (listener) => { socket.on("close", listener); },
    close: () => { try { socket.end(); socket.destroy(); } catch { /* best-effort */ } },
  };
};
