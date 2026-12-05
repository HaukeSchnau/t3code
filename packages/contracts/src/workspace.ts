import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A new workspace whose backend the server chooses for the project: a jj workspace, or
 * upstream's Git worktree or task folder otherwise. Older clients and saved launches may carry
 * `isolated` and `profile`; decoding drops them.
 */
export const ManagedWorkspaceLaunchStrategy = Schema.Struct({
  type: Schema.Literal("workspace"),
  baseRef: Schema.optional(TrimmedNonEmptyString),
  startFromOrigin: Schema.optional(Schema.Boolean),
});
export type ManagedWorkspaceLaunchStrategy = typeof ManagedWorkspaceLaunchStrategy.Type;

/** Present when the server creates workspaces for jj projects too. */
export const ManagedWorkspacesCapability = Schema.Struct({
  /**
   * Always false: the server no longer creates isolated workspaces. Clients built before that
   * require the field; drop it once none of them connect.
   */
  isolated: Schema.Boolean,
});
export type ManagedWorkspacesCapability = typeof ManagedWorkspacesCapability.Type;
