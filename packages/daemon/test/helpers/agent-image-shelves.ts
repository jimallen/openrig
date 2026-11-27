// workspaces-egy6.1 S3: the real node adapters for the agent-images context, for tests that exercise the library on a real directory.
import { createNodeAgentImageShelf, createNodeSpecLibrarySource } from "../../src/adapters/node-agent-image-shelf.js";

export const nodeImageShelf = createNodeAgentImageShelf();
export const nodeSpecLibrary = createNodeSpecLibrarySource();
