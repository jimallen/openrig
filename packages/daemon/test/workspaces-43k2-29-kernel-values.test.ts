import { describe, expect, expectTypeOf, it } from "vitest";
import type { LogicalId as KernelLogicalId, NodeId as KernelNodeId, RigId as KernelRigId, SessionName as KernelSessionName, Instant as KernelInstant, TimeText as KernelTimeText } from "../src/domain/types.js";
import type { LogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import type { SessionName } from "../src/domain/session-name.js";
import type { Instant, TimeText } from "../src/domain/time-values.js";
import { CLAUDE_MANAGED_BLOCK_FILES, AGENTS_MANAGED_BLOCK_DESTINATIONS } from "../src/domain/managed-blocks.js";
import { PROVIDER_REJECTED_REASON } from "../src/domain/model-error-loop-rule.js";
import { WORKSPACE_KINDS } from "../src/domain/workspace/workspace-spec-types.js";

describe("shared kernel values remain the owners' values", () => {
  it("preserves the nominal identities of the public ID and time types", () => {
    expectTypeOf<KernelLogicalId>().toEqualTypeOf<LogicalId>();
    expectTypeOf<KernelNodeId>().toEqualTypeOf<NodeId>();
    expectTypeOf<KernelRigId>().toEqualTypeOf<RigId>();
    expectTypeOf<KernelSessionName>().toEqualTypeOf<SessionName>();
    expectTypeOf<KernelInstant>().toEqualTypeOf<Instant>();
    expectTypeOf<KernelTimeText>().toEqualTypeOf<TimeText>();
    expectTypeOf<KernelLogicalId>().not.toEqualTypeOf<string>();
    expectTypeOf<KernelNodeId>().not.toEqualTypeOf<string>();
    expectTypeOf<KernelRigId>().not.toEqualTypeOf<string>();
    expectTypeOf<KernelSessionName>().not.toEqualTypeOf<string>();
    expectTypeOf<KernelInstant>().not.toEqualTypeOf<string>();
    expectTypeOf<KernelTimeText>().not.toEqualTypeOf<string>();
    expectTypeOf<KernelNodeId>().not.toEqualTypeOf<KernelRigId>();
    expectTypeOf<KernelInstant>().not.toEqualTypeOf<KernelTimeText>();
  });

  it("preserves values in their owning contexts", () => {
    expect(CLAUDE_MANAGED_BLOCK_FILES).toEqual(["CLAUDE.md", "CLAUDE.local.md"]);
    expect(AGENTS_MANAGED_BLOCK_DESTINATIONS).toEqual(["AGENTS.md", "seat_home"]);
    expect(PROVIDER_REJECTED_REASON).toBe("provider-rejected");
    expect(WORKSPACE_KINDS).toEqual(["user", "project", "knowledge", "lab", "delivery"]);
  });
});
