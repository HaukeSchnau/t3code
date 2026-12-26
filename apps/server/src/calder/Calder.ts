import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

/**
 * The part of a Calder change T3 reads to tell which project it concerns. Calder's own schemas
 * (`packages/api/src/Domain.ts` in schnau/calder) describe the rest, which T3 passes through.
 */
const CalderChange = Schema.Struct({
  run: Schema.optional(Schema.Struct({ project: Schema.String })),
  step: Schema.optional(Schema.Struct({ runId: Schema.String })),
});

/** Two RPCs of the group Calder's web UI speaks (`packages/api/src/UiRpc.ts`). */
class CalderRpcs extends RpcGroup.make(
  Rpc.make("changes", { success: CalderChange, stream: true }),
  Rpc.make("runs", {
    payload: {
      project: Schema.optional(Schema.String),
      pullRequest: Schema.optional(Schema.Number),
      limit: Schema.optional(Schema.Number),
    },
    success: Schema.Struct({ seq: Schema.Number, runs: Schema.Array(Schema.Unknown) }),
  }),
) {}

class CalderError extends Schema.TaggedError<CalderError>()("CalderError", {
  reason: Schema.Literals(["not-configured", "unreachable"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  /** Calder may answer a later attempt; a server without its address never does. */
  get transient(): boolean {
    return this.reason === "unreachable";
  }

  override get message(): string {
    return this.reason === "not-configured"
      ? "This T3 server has no Calder address (T3CODE_CALDER_URL)."
      : "Calder did not answer.";
  }
}

interface CalderRunsInput {
  readonly project: string;
  readonly pullRequest?: number | undefined;
  readonly limit?: number | undefined;
}

export class Calder extends Context.Service<
  Calder,
  {
    /** The runs now, then again whenever Calder reports a change to one of the project's runs. */
    readonly followRuns: (
      input: CalderRunsInput,
    ) => Stream.Stream<{ readonly runs: ReadonlyArray<unknown> }, CalderError>;
  }
>()("t3/calder/Calder") {}

// Run ids are `<project>-<number>`, so a step names its project through its run.
const concerns = (project: string, change: typeof CalderChange.Type) =>
  change.run?.project === project || change.step?.runId.startsWith(`${project}-`) === true;

const failed = (cause: unknown) => new CalderError({ reason: "unreachable", cause });

/** The controller's private address, where its RPC needs no sign-in, as for the calder CLI. */
const calderUrl = Config.String("T3CODE_CALDER_URL").pipe(Config.option);

const make = (url: Option.Option<string>) =>
  Calder.of({
    followRuns: (input) =>
      Option.match(url, {
        onNone: () => Stream.fail(new CalderError({ reason: "not-configured" })),
        onSome: (base) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const client = yield* RpcClient.make(CalderRpcs);
              const runs = client
                .runs({
                  project: input.project,
                  ...(input.pullRequest === undefined ? {} : { pullRequest: input.pullRequest }),
                  ...(input.limit === undefined ? {} : { limit: input.limit }),
                })
                .pipe(Effect.map(({ runs }) => ({ runs })));
              const changes = client
                .changes()
                .pipe(Stream.filter((change) => concerns(input.project, change)));
              // Calder's change feed has no replay and can't say when it is up, so a minute's read
              // also catches a change that landed before it was, or while it reconnected.
              return Stream.merge(Stream.tick(Duration.minutes(1)), changes).pipe(
                // A burst of step changes reads once, and reads come at most once a second.
                Stream.buffer({ capacity: 1, strategy: "sliding" }),
                Stream.flatMap(() =>
                  Stream.fromEffect(runs).pipe(
                    Stream.concat(Stream.fromEffectDrain(Effect.sleep(Duration.seconds(1)))),
                  ),
                ),
              );
            }),
          ).pipe(
            Stream.provide(
              RpcClient.layerProtocolSocket().pipe(
                Layer.provide(
                  NodeSocket.layerWebSocket(
                    `${base.replace(/^http/, "ws").replace(/\/$/, "")}/rpc`,
                  ),
                ),
                Layer.provide(RpcSerialization.layerJson),
              ),
            ),
            Stream.mapError(failed),
          ),
      }),
  });

export const layer = Layer.effect(
  Calder,
  calderUrl.pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(make),
  ),
);
