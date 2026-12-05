import {
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpSignIn from "./McpSignIn.ts";

const threadId = ThreadId.make("thread-sign-in");
const providerThreadId = ProviderThreadId.make("provider-thread-sign-in");
const providerSessionId = ProviderSessionId.make("provider-session-sign-in");
const input = { threadId, providerThreadId, server: "projector" };
const authorizationUrl = "https://id.example/authorize";

function makeLayer(opened: Array<ProviderSessionId>) {
  const runtime = {
    mcpSignIn: {
      start: () => Effect.succeed({ authorizationUrl }),
      complete: () => Effect.void,
    },
  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  return McpSignIn.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { modelSelection: { instanceId: "claudeAgent" } },
              providerThreads: [
                {
                  id: providerThreadId,
                  providerSessionId,
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: "claudeAgent",
                  nativeThreadRef: null,
                } as unknown as OrchestrationV2ProviderThread,
              ],
              providerSessions: [],
            } as never),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () => Effect.succeedNone,
          open: (session) =>
            Effect.sync(() => {
              opened.push(session.providerSessionId);
              return runtime;
            }),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () => Effect.succeed({} as ProviderAdapter.ProviderAdapterV2RuntimePolicy),
        }),
      ),
    ),
  );
}

describe("McpSignIn", () => {
  it.effect("starts a sign-in on a session that went idle by opening it again", () => {
    const opened: Array<ProviderSessionId> = [];
    return Effect.gen(function* () {
      const signIn = yield* McpSignIn.McpSignIn;
      assert.deepEqual(yield* signIn.start(input), { authorizationUrl, signedInAt: null });
      assert.deepEqual(opened, [providerSessionId]);
    }).pipe(Effect.provide(makeLayer(opened)));
  });

  it.effect("asks to start again when the session that began the sign-in has ended", () => {
    const opened: Array<ProviderSessionId> = [];
    return Effect.gen(function* () {
      const signIn = yield* McpSignIn.McpSignIn;
      const error = yield* Effect.flip(
        signIn.complete({ ...input, callbackUrl: "http://localhost/callback" }),
      );
      assert.equal(error.detail, "This sign-in has expired. Close this and sign in again.");
      assert.deepEqual(opened, []);
    }).pipe(Effect.provide(makeLayer(opened)));
  });
});
