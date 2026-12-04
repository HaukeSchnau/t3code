import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * A placed launch found no room on its machine as it arrived. Its decider tries the next machine
 * (schnau/t3code#190, 2026-12-04): a thread waits only when no machine has room.
 */
export class PlacementNoRoom extends Schema.TaggedError<PlacementNoRoom>()("PlacementNoRoom", {
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Why, as placement words it for a candidate: "has 1.2 GiB free". */
  note: Schema.String,
}) {
  override get message() {
    return `${this.label} ${this.note}`;
  }
}
