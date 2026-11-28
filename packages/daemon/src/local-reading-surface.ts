export { readAllowedFile } from "./domain/files/file-read.js";
// No opt-out constant here: a consumer of this surface passes the instance's real protected paths (workspaces-lxf5 R5).
export { PathSafety, FilePathSafetyError, type ProtectedPaths } from "./domain/files/path-safety.js";
export { instanceCredentialPaths } from "./domain/instance-credential-paths.js";
export { createNodeFileIo } from "./adapters/node-file-io.js";
