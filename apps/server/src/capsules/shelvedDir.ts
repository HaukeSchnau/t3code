// oxlint-disable effecttsgo/node-builtin-import -- a shelved capsule is a host directory.
import * as NodePath from "node:path";

/** Where a shelved thread's capsule waits on this host until its next turn unpacks it. */
export function shelvedDirFor(baseDir: string, key: string): string {
  return NodePath.join(baseDir, "capsules", "shelved", key);
}
