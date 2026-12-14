import type { Migration } from "../migrate.js";

/** Durable EDG graphs, observed node executions and substitution certificates. */
export const edgGraphsAndCertificatesSchema: Migration = {
  name: "154_edg_graphs_and_certificates.sql",
  sql: `
    CREATE TABLE edg_graphs (
      graph_id TEXT PRIMARY KEY, graph_hash TEXT NOT NULL, scope TEXT NOT NULL,
      rig_id TEXT, owner_session TEXT, workflow_instance_id TEXT, root_qitem_id TEXT,
      spec_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE edg_node_executions (
      execution_id TEXT PRIMARY KEY, graph_id TEXT NOT NULL REFERENCES edg_graphs(graph_id),
      node_id TEXT NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL, exit_code INTEGER,
      stdout_tail TEXT, stderr_tail TEXT, spill_path TEXT, receipt_hash TEXT NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE TABLE edg_substitution_certificates (
      cert_id TEXT PRIMARY KEY, graph_id TEXT NOT NULL REFERENCES edg_graphs(graph_id),
      graph_hash TEXT NOT NULL, node_id TEXT NOT NULL, pred_receipt_hashes_json TEXT NOT NULL,
      exact_args_hash TEXT NOT NULL, receipt_hash TEXT NOT NULL, bypassed_boundary TEXT NOT NULL,
      selector_kind TEXT NOT NULL, selector_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
  `,
};
