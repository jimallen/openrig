import type { Migration } from "../migrate.js";

/** NULL/0 means no Chrome opt-in; existing seats keep their previous launch behavior. */
export const nodeChromeSchema: Migration = {
  name: "151_node_chrome.sql",
  sql: "ALTER TABLE nodes ADD COLUMN chrome INTEGER;",
};
