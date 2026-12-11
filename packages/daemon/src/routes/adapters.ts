import { createRouteApp } from "../middleware/json-body-error.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { Hono } from "hono";

export const adaptersRoutes: Hono = createRouteApp();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    tmuxAdapter: c.get("tmuxAdapter") as TmuxAdapter,
  };
}

// GET /api/adapters/tmux/sessions
adaptersRoutes.get("/tmux/sessions", async (c) => {
  const { tmuxAdapter } = getDeps(c);
  const sessions = await tmuxAdapter.listSessions();
  return c.json(sessions);
});
