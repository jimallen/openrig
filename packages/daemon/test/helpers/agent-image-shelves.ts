// workspaces-egy6.1 S3: the real node adapters for the agent-images context, for tests that exercise the library on a real directory.
import { createNodeAgentImageShelf, createNodeSpecLibrarySource } from "../../src/adapters/node-agent-image-shelf.js";
import type { AgentImageShelf, SpecLibrarySource } from "../../src/domain/agent-images/agent-image-ports.js";

export const nodeImageShelf: AgentImageShelf = createNodeAgentImageShelf();
export const nodeSpecLibrary: SpecLibrarySource = createNodeSpecLibrarySource();
