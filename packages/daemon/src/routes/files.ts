// UI Enhancement Pack v0 + Operator Surface Reconciliation v0 — file browser routes.
//
// Endpoints (item 3 + item 4):
//   GET  /api/files/roots                          allowlist root list
//   GET  /api/files/list?root=<name>&path=<rel>    directory entries
//   GET  /api/files/read?root=<name>&path=<rel>    file content + metadata
//   GET  /api/files/asset?root=<name>&path=<rel>   raw bytes for embedded images
//   POST /api/files/write                          atomic write (item 4)
//
// Operator Surface Reconciliation v0 item 5: GET /read caps returned
// content at FILE_READ_TRUNCATION_BYTES (1 MB; PRD § Item 5;
// dashboard precedent). Response includes `truncated`, `truncatedAtBytes`,
// `totalBytes` so the UI can render a truncation marker. The hash is
// still computed over the FULL file content so atomic-write conflict
// detection stays honest even when the read was truncated.
//
// Route-order discipline (per Phase A R1 SSE lesson): all routes are
// literal — no `/:param` catchalls — so order doesn't matter for
// shadowing. Kept sequential for readability.

import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { enforcesSeatCredential, requireActingIdentity, resolveActorWithDeferral } from "./require-sender-identity.js";
import {
  PathSafety,
  FilePathSafetyError,
  isProtectedPathsInput,
  type AllowlistRoot,
  type ProtectedPathsInput,
} from "../domain/files/path-safety.js";
import { isFileIo, type FileIo } from "../domain/files/files-ports.js";
import {
  WriteConflictError,
  FileWriteError,
  type FileWriteService,
} from "../domain/files/file-write-service.js";

export interface FilesRoutesDeps {
  /** Allowlist resolved at startup; empty array = no roots configured. */
  allowlist: AllowlistRoot[];
  /** Atomic-write service; absent → POST /write returns 503 unconfigured. */
  writeService: FileWriteService | null;
  /** The file system the routes read through (workspaces-egy6.1 S2a). */
  fileIo: FileIo;
  /** workspaces-lxf5 R5: the instance's credential files, refused under every root. */
  protectedPaths: ProtectedPathsInput;
}

/** Operator Surface Reconciliation v0 item 5: file-read truncation
 *  cap. PRD § Item 5 picks 1 MB. The dashboard
 *  precedent was 200 KB; the v0 ceiling is 1 MB so the operator can
 *  read most workspace canon files in full. */
export { FILE_READ_TRUNCATION_BYTES } from "../domain/files/file-read.js";
import { readAllowedFile } from "../domain/files/file-read.js";

export function filesRoutes(): Hono {
  const app = createRouteApp();

  function getDeps(c: { get: (key: string) => unknown }): FilesRoutesDeps | null {
    const allowlist = c.get("filesAllowlist") as AllowlistRoot[] | undefined;
    const writeService = c.get("fileWriteService") as FileWriteService | null | undefined;
    const fileIo = c.get("fileIo");
    const protectedPaths = c.get("protectedPaths");
    if (!allowlist || !isFileIo(fileIo) || !isProtectedPathsInput(protectedPaths)) return null;
    return { allowlist, writeService: writeService ?? null, fileIo, protectedPaths };
  }

  function pathSafetyErrorResponse(c: { json: (body: unknown, status?: number) => Response }, err: FilePathSafetyError): Response {
    const code: string = err.code;
    const status =
      code === "root_unknown" ? 400
      : code === "path_invalid" || code === "path_escape" ? 400
      : code === "path_protected" ? 403
      : code === "stat_failed" ? 404
      : code === "not_a_file" || code === "not_a_directory" ? 400
      : 500;
    return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status);
  }

  app.get("/roots", (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    if (deps.allowlist.length === 0) {
      return c.json({
        roots: [],
        hint: "No allowlist roots configured. Set OPENRIG_FILES_ALLOWLIST=name1:/abs/path,name2:/abs/path and have the operator restart the daemon.",
      });
    }
    return c.json({
      roots: deps.allowlist.map((r) => ({ name: r.name, path: r.canonicalPath })),
    });
  });

  app.get("/list", (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    const rootName = c.req.query("root") ?? "";
    const relativePath = c.req.query("path") ?? "";
    if (!rootName) return c.json({ error: "root_required" }, 400);
    try {
      const resolved = new PathSafety(deps.allowlist, deps.fileIo.reader, deps.protectedPaths).resolveDirectory(rootName, relativePath);
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      return c.json({
        root: rootName,
        path: relativePath,
        entries: entries
          .map((entry) => {
            // Skip dotfiles by default unless they're inside an
            // allowlisted root that's a dot-directory itself (e.g.,
            // operator allowlists ~/.openrig — the operator clearly
            // wants to inspect dotfiles in that case). Implementation:
            // include dotfiles always at v0; the operator has already
            // expressed inspection intent by allowlisting the root.
            const fullPath = path.join(resolved, entry.name);
            let stat: fs.Stats | null = null;
            try { stat = fs.statSync(fullPath); } catch { /* skip stat-failed */ }
            return {
              name: entry.name,
              type: entry.isDirectory() ? "dir" as const : entry.isFile() ? "file" as const : "other" as const,
              size: stat?.isFile() ? stat.size : null,
              mtime: stat ? stat.mtime.toISOString() : null,
            };
          })
          .sort((a, b) => {
            if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
            return a.name.localeCompare(b.name);
          }),
      });
    } catch (err) {
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "list_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/read", (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    const rootName = c.req.query("root") ?? "";
    const relativePath = c.req.query("path") ?? "";
    if (!rootName || !relativePath) return c.json({ error: "root_and_path_required" }, 400);
    try {
      return c.json(readAllowedFile(new PathSafety(deps.allowlist, deps.fileIo.reader, deps.protectedPaths), deps.fileIo.reader, rootName, relativePath));
    } catch (err) {
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "read_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/asset", (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    const rootName = c.req.query("root") ?? "";
    const relativePath = c.req.query("path") ?? "";
    if (!rootName || !relativePath) return c.json({ error: "root_and_path_required" }, 400);
    try {
      const resolved = new PathSafety(deps.allowlist, deps.fileIo.reader, deps.protectedPaths).resolveFile(rootName, relativePath);
      const size = fs.statSync(resolved).size;
      let contentType = inferContentType(resolved);
      // OPR.0.4.4.20 FR-11: .html renders as text/html ONLY under the explicit
      // ?render=1 opt-in (text/plain stays the default for every other read).
      // Explicit HTML previews and direct SVG previews may run scripts in the
      // daemon origin; ordinary HTML reads stay text/plain.
      if (c.req.query("render") === "1" && path.extname(resolved).toLowerCase() === ".html") {
        contentType = "text/html; charset=utf-8";
      }

      // OPR.0.4.4.20 FR-5: byte-range support on THIS route only (iOS Safari
      // requires 206 + Accept-Ranges for media playback; 200-with-whole-file
      // is the documented iOS failure mode). Single-range form only.
      const rangeHeader = c.req.header("Range");
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        const start = m && m[1] !== "" ? Number(m[1]) : m && m[2] !== "" ? Math.max(0, size - Number(m[2])) : NaN;
        const end = m && m[1] !== "" && m[2] !== "" ? Number(m[2]) : size - 1;
        if (!m || Number.isNaN(start) || start < 0 || start >= size || end < start) {
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${String(size)}`, "Accept-Ranges": "bytes" },
          });
        }
        const boundedEnd = Math.min(end, size - 1);
        const length = boundedEnd - start + 1;
        const fd = fs.openSync(resolved, "r");
        try {
          const buf = Buffer.alloc(length);
          fs.readSync(fd, buf, 0, length, start);
          return new Response(new Uint8Array(buf), {
            status: 206,
            headers: {
              "Content-Type": contentType,
              "Content-Range": `bytes ${String(start)}-${String(boundedEnd)}/${String(size)}`,
              "Content-Length": String(length),
              "Accept-Ranges": "bytes",
              "Cache-Control": "public, max-age=300",
            },
          });
        } finally {
          fs.closeSync(fd);
        }
      }

      const data = fs.readFileSync(resolved);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "Cache-Control": "public, max-age=300",
        },
      });
    } catch (err) {
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      return c.json({ error: "asset_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/write", async (c) => {
    const deps = getDeps(c);
    if (!deps) return c.json({ error: "files_routes_unavailable" }, 503);
    if (!deps.writeService) {
      return c.json({
        error: "file_write_service_unavailable",
        hint: "OPENRIG_FILES_ALLOWLIST is empty or unset; configure at least one root and restart.",
      }, 503);
    }
    const body = await c.req.json<{
      root?: string;
      path?: string;
      content?: string;
      expectedMtime?: string;
      expectedContentHash?: string;
      actor?: string;
    }>().catch(() => ({
      root: undefined,
      path: undefined,
      content: undefined,
      expectedMtime: undefined,
      expectedContentHash: undefined,
      actor: undefined,
    }));
    if (!body.root) return c.json({ error: "root_required" }, 400);
    if (!body.path) return c.json({ error: "path_required" }, 400);
    if (typeof body.content !== "string") return c.json({ error: "content_required" }, 400);
    if (!body.expectedMtime) return c.json({ error: "expectedMtime_required" }, 400);
    if (!body.expectedContentHash) return c.json({ error: "expectedContentHash_required" }, 400);
    // Label mode preserves the founder-visible deferral; enforcement requires a proven seat or a body-named actor from a trusted peer.
    // Resolve before writing so both the content and audit record share the same acting identity.
    const identity = enforcesSeatCredential(c, "files.write")
      ? requireActingIdentity(c, { verb: "files write", route: "files.write", bodyClaim: body.actor })
      : resolveActorWithDeferral(c, { verb: "files write", bodyClaim: body.actor });
    if (!identity.ok) return identity.response;
    try {
      const result = deps.writeService.writeAtomic({
        rootName: body.root,
        path: body.path,
        content: body.content,
        expectedMtime: body.expectedMtime,
        expectedContentHash: body.expectedContentHash,
        actor: identity.session,
        identityProvenance: identity.provenance,
      });
      return c.json({
        root: body.root,
        path: body.path,
        absolutePath: result.absolutePath,
        newMtime: result.newMtime,
        newContentHash: result.newContentHash,
        byteCountDelta: result.byteCountDelta,
      });
    } catch (err) {
      if (err instanceof WriteConflictError) {
        return c.json({
          error: "write_conflict",
          message: err.message,
          currentMtime: err.currentMtime,
          currentContentHash: err.currentContentHash,
        }, 409);
      }
      if (err instanceof FilePathSafetyError) return pathSafetyErrorResponse(c, err);
      if (err instanceof FileWriteError) {
        return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, 500);
      }
      return c.json({ error: "write_failed", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  return app;
}

function inferContentType(absPath: string): string {
  const ext = path.extname(absPath).toLowerCase();
  switch (ext) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    case ".svg": return "image/svg+xml";
    case ".mp4": return "video/mp4";
    case ".webm": return "video/webm";
    case ".pdf": return "application/pdf";
    case ".md":
    case ".txt":
    case ".log": return "text/plain; charset=utf-8";
    case ".json": return "application/json; charset=utf-8";
    case ".yaml":
    case ".yml": return "text/yaml; charset=utf-8";
    case ".js":
    case ".ts":
    case ".tsx":
    case ".jsx":
    case ".css":
    case ".html": return "text/plain; charset=utf-8";
    default: return "application/octet-stream";
  }
}

// Re-export for the route-order discipline test in workflow-routes.
