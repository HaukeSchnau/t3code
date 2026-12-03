import { assert, it } from "@effect/vitest";

import { isFullAccessLink } from "./CapsuleHttp.ts";

const link = { sessionId: "s1", label: "tower", access: "full-access", linked: true } as const;

it("takes a capsule only from a peer link with full access", () => {
  assert.isTrue(isFullAccessLink(link));
  assert.isFalse(isFullAccessLink(undefined));
  assert.isFalse(isFullAccessLink({ ...link, linked: false }));
  assert.isFalse(isFullAccessLink({ ...link, access: "read-only" }));
  // A link that asked for less on this request gets less.
  assert.isFalse(
    isFullAccessLink({
      ...link,
      narrowedTo: { runtimeMode: "approval-required", interactionMode: "default" },
    }),
  );
});
