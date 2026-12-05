import {
  ProviderMcpSignInError,
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * Signs an agent's MCP server in through the session that reported it needs
 * one, starting that session again when it has gone idle. Agents keep the
 * credential themselves, so the session's next turn uses it.
 */
export class McpSignIn extends Context.Service<
  McpSignIn,
  {
    readonly start: (
      input: ProviderMcpSignInStartInput,
    ) => Effect.Effect<ProviderMcpSignInStartResult, ProviderMcpSignInError>;
    readonly complete: (
      input: ProviderMcpSignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
  }
>()("t3/mcpApps/McpSignIn") {}

const isSignInError = Schema.is(ProviderMcpSignInError);

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const runtimePolicies = yield* RuntimePolicy.RuntimePolicyV2;

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });
  const stopped = (server: string) =>
    fail(server, "The agent session has ended. Send a message, then sign in again.");
  const expired = (server: string) =>
    fail(server, "This sign-in has expired. Close this and sign in again.");

  const resolve = Effect.fn("McpSignIn.resolve")(function* (
    input: ProviderMcpSignInStartInput,
    whenEnded: "reopen" | "fail",
  ) {
    const projection = yield* threadManagement.getThreadRecords(input.threadId, [
      "providerThreads",
      "providerSessions",
    ]);
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    const providerSessionId = providerThread?.providerSessionId;
    if (providerThread === undefined || providerSessionId == null) {
      return yield* stopped(input.server);
    }
    const live = Option.getOrUndefined(yield* providerSessions.get(providerSessionId));
    if (live === undefined && whenEnded === "fail") return yield* expired(input.server);
    // The thread's current selection opens the session, so it must still use this provider.
    if (
      live === undefined &&
      projection.thread.modelSelection.instanceId !== providerThread.providerInstanceId
    ) {
      return yield* stopped(input.server);
    }
    const resumeFromSession = projection.providerSessions.find(
      (session) => session.id === providerSessionId,
    );
    const runtime =
      live ??
      (yield* providerSessions.open({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: projection.thread.modelSelection,
        runtimePolicy: yield* runtimePolicies.resolve({
          thread: projection.thread,
          modelSelection: projection.thread.modelSelection,
        }),
        expectedDriver: providerThread.nativeThreadRef?.driver ?? providerThread.driver,
        ...(resumeFromSession === undefined ? {} : { resumeFromSession }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      }));
    if (runtime.mcpSignIn === undefined) {
      return yield* fail(input.server, "This agent can't sign MCP servers in from T3 Code.");
    }
    return { providerThread, mcpSignIn: runtime.mcpSignIn };
  });

  /** Adapter and lookup failures can echo URLs or tokens, so callers see only a generic line. */
  const toSignInError =
    (input: ProviderMcpSignInStartInput, detail: string, ended: ProviderMcpSignInError) =>
    (cause: unknown) =>
      isSignInError(cause)
        ? Effect.fail(cause)
        : Predicate.isTagged(cause, "ProviderAdapterSessionStoppedError")
          ? Effect.fail(ended)
          : Effect.logWarning("mcp-sign-in.failed", {
              threadId: input.threadId,
              server: input.server,
              cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
            }).pipe(Effect.andThen(Effect.fail(fail(input.server, detail))));

  const start = Effect.fn("McpSignIn.start")(
    function* (input: ProviderMcpSignInStartInput) {
      const { providerThread, mcpSignIn } = yield* resolve(input, "reopen");
      const { authorizationUrl } = yield* mcpSignIn.start({
        providerThread,
        server: input.server,
      });
      return {
        authorizationUrl,
        signedInAt: authorizationUrl === null ? DateTime.formatIso(yield* DateTime.now) : null,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(
          toSignInError(
            input,
            `Couldn't start the sign-in to ${input.server}.`,
            stopped(input.server),
          ),
        ),
      ),
  );

  const complete = Effect.fn("McpSignIn.complete")(
    function* (input: ProviderMcpSignInCompleteInput) {
      // A new session would not hold the started sign-in's state.
      const { providerThread, mcpSignIn } = yield* resolve(input, "fail");
      yield* mcpSignIn.complete({
        providerThread,
        server: input.server,
        callbackUrl: input.callbackUrl,
      });
      return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(
          toSignInError(
            input,
            `Couldn't finish the sign-in to ${input.server}.`,
            expired(input.server),
          ),
        ),
      ),
  );

  return McpSignIn.of({ start, complete });
});

export const layer = Layer.effect(McpSignIn, make);
