/**
 * The routes a linked source calls on the host a thread moves to (patches/capsules.md). They
 * admit a request as `/mcp` does, so a link reaches them with its own credential, and take only
 * a full-access link.
 */
import {
  CapsuleMoveRequest,
  CapsuleOfferRequest,
  CapsuleStepResult,
  CapsuleUnpackRequest,
} from "@t3tools/contracts/capsules";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { CapsuleRecord } from "./CapsuleRecord.ts";
import {
  CAPSULE_ACTIVATE_PATH,
  CAPSULE_DISCARD_PATH,
  CAPSULE_OFFER_PATH,
  CAPSULE_UNPACK_PATH,
  CAPSULE_UPLOAD_PATH,
  CapsuleAttachment,
  ThreadMoves,
} from "./ThreadMoves.ts";

const noStore = { "cache-control": "no-store" };
const badRequest = HttpServerResponse.jsonUnsafe(
  { error: "invalid_request" },
  { status: 400, headers: noStore },
);
const forbidden = HttpServerResponse.jsonUnsafe(
  { error: "Only a link with full access may move a thread here." },
  { status: 403, headers: noStore },
);
const encodeStep = Schema.encodeSync(CapsuleStepResult);

// A capsule writes a thread world and its rows here, which only a full-access link may ask for:
// the link's effective modes, after an administrator's ceiling and the request's own limit.
export const isFullAccessLink = (client: McpInvocationContext.McpClientCaller | undefined) => {
  const modes = McpInvocationContext.clientModeCeiling(client);
  return (
    client?.linked === true &&
    modes.runtimeMode === "full-access" &&
    modes.interactionMode === "default"
  );
};

const decodeOffer = Schema.decodeUnknownEffect(CapsuleOfferRequest);
const decodeUnpack = Schema.decodeUnknownEffect(CapsuleUnpackRequest);
const decodeMove = Schema.decodeUnknownEffect(CapsuleMoveRequest);
const decodeActivate = Schema.decodeUnknownEffect(
  Schema.Struct({
    moveId: CapsuleMoveRequest.fields.moveId,
    record: CapsuleRecord,
    records: Schema.optional(Schema.Array(CapsuleRecord)),
    closedTerminals: Schema.optional(Schema.Number),
    marksMoveHolds: Schema.optional(Schema.Boolean),
    attachments: Schema.optional(Schema.Array(CapsuleAttachment)),
  }),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const authenticate = yield* McpHttpServer.makeRequestAuthenticator;
    const moves = yield* ThreadMoves;

    const json = <A, I>(
      path: `/${string}`,
      decode: (input: unknown) => Effect.Effect<A, unknown>,
      handle: (input: A) => Effect.Effect<I>,
    ) =>
      HttpRouter.add(
        "POST",
        path,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const admitted = yield* authenticate(request);
          if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
          if (!isFullAccessLink(admitted.client)) return forbidden;
          const input = yield* request.json.pipe(Effect.flatMap(decode), Effect.option);
          if (Option.isNone(input)) return badRequest;
          return HttpServerResponse.jsonUnsafe(yield* handle(input.value), { headers: noStore });
        }).pipe(Effect.orDie),
      );

    const upload = HttpRouter.add(
      "POST",
      CAPSULE_UPLOAD_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const admitted = yield* authenticate(request);
        if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
        if (!isFullAccessLink(admitted.client)) return forbidden;
        const moveId = new URL(request.url, "http://capsule").searchParams.get("moveId");
        if (moveId === null || moveId === "") return badRequest;
        // Keep the request stream in the route scope until the capsule is stored.
        const bodyPull = yield* Stream.toPull(request.stream);
        const stored = yield* moves
          .receive(moveId, Stream.fromPull(Effect.succeed(bodyPull)))
          .pipe(Effect.result);
        return stored._tag === "Failure"
          ? HttpServerResponse.text(stored.failure.message, { status: 409, headers: noStore })
          : HttpServerResponse.jsonUnsafe(stored.success, { headers: noStore });
      }).pipe(Effect.orDie),
    );

    return Layer.mergeAll(
      json(CAPSULE_OFFER_PATH, decodeOffer, moves.offer),
      upload,
      json(CAPSULE_UNPACK_PATH, decodeUnpack, (input) =>
        moves.unpack(input).pipe(Effect.map(encodeStep)),
      ),
      json(CAPSULE_ACTIVATE_PATH, decodeActivate, (input) =>
        moves.activate(input).pipe(Effect.map(encodeStep)),
      ),
      json(CAPSULE_DISCARD_PATH, decodeMove, (input) =>
        moves.discard(input.moveId).pipe(Effect.map(encodeStep)),
      ),
    );
  }),
);
