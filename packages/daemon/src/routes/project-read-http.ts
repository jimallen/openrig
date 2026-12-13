// workspaces-pocg.28 (HEX-002): HTTP route-edge adapter for workspace project reads.
// Reads request query parameters and Hono context wiring here and translates domain refusals
// into HTTP 409 JSON responses, keeping domain/workspace/project-read.ts free of Hono/HTTP shapes.
import type { SettingsStore } from "../domain/user-settings/settings-store.js";
import { isFileIo } from "../domain/files/files-ports.js";
import {
  listProjects,
  projectById,
  projectReadRefusal,
  selectedProject,
  type ProjectRead,
  type ProjectReadDeps,
} from "../domain/workspace/project-read.js";

export interface ProjectReadRouteContext {
  get: { (key: "fileIo"): unknown; (key: "settingsStore"): SettingsStore | undefined };
  req: { query: (key: string) => string | undefined };
}

export function projectReadDepsOf(c: Pick<ProjectReadRouteContext, "get">): ProjectReadDeps {
  const io = c.get("fileIo");
  return {
    reader: isFileIo(io) ? io.reader : undefined,
    settingsStore: c.get("settingsStore"),
  };
}

export function listProjectsFromContext(c: Pick<ProjectReadRouteContext, "get">): { catalogPath: string; projects: ProjectRead[] } {
  return listProjects(projectReadDepsOf(c));
}

export function projectByIdFromContext(c: Pick<ProjectReadRouteContext, "get">, id: string): ProjectRead {
  return projectById(projectReadDepsOf(c), id);
}

export function selectedProjectFromContext(c: ProjectReadRouteContext): ProjectRead | null {
  return selectedProject(projectReadDepsOf(c), {
    projectId: c.req.query("project"),
    expectedRoot: c.req.query("projectRoot"),
  });
}

export function projectReadResponse(err: unknown): Response {
  const refusal = projectReadRefusal(err);
  return Response.json({ error: refusal.code, message: refusal.message }, { status: 409 });
}
