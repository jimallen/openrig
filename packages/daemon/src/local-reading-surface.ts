export { readAllowedFile, type AllowedFileRead } from "./domain/files/file-read.js";
// No opt-out constant here: a consumer of this surface passes the instance's real protected paths (workspaces-lxf5 R5).
export { PathSafety, FilePathSafetyError, mergeProtectedPaths, type ProtectedPaths } from "./domain/files/path-safety.js";
export { instanceCredentialPaths, RelativeInstanceLocationError } from "./domain/instance-credential-paths.js";
// workspaces-70be Q003: the transcripts folder's name, so the CLI resolves the compatible path by the same name the daemon writes.
export { TRANSCRIPTS_FOLDER } from "./domain/instance-privacy.js";
export { createNodeFileIo } from "./adapters/node-file-io.js";

export { userLoginPaths } from "./domain/user-login-paths.js";
