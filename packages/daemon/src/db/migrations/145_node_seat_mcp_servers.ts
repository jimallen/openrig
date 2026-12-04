import type { Migration } from "../migrate.js";

// HarnessTax 3C (verify-sec 077q single-owner migration): rename nodes.codex_mcp_servers
// in place to runtime-neutral nodes.seat_mcp_servers so codex, claude-code, and pi share
// one authoritative seat-level MCP selection column with zero dual-read/write fallback.
export const nodeSeatMcpServersSchema: Migration = {
  name: "145_node_seat_mcp_servers.sql",
  sql: `
    ALTER TABLE nodes RENAME COLUMN codex_mcp_servers TO seat_mcp_servers;
  `,
};
