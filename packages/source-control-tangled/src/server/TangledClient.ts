import { requireSettingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { parseUrl } from "@t3tools/shared/url";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { definition, settings as settingsSchema } from "../shared/definition.ts";

const REQUEST_TIMEOUT = "20 seconds";
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** A knot takes 20 requests of one address at once, then 10 a second. */
const CONCURRENCY = 6;
const SIGN_IN = "com.atproto.server.createSession";
/** Every service token lives for a minute. */
const READ_TOKEN_TTL = "40 seconds";

/** For a host that keeps the app password outside Settings, where a saved one still wins. */
const PasswordFile = Config.String("T3CODE_TANGLED_APP_PASSWORD_FILE").pipe(Config.option);

type Service = "PDS" | "knot" | "index" | "CI";

export class TangledError extends Schema.TaggedError<TangledError>()("TangledError", {
  /** The XRPC method, or what T3 did instead of one. */
  operation: Schema.String,
  service: Schema.Literals(["PDS", "knot", "index", "CI", "settings"]),
  reason: Schema.Literals([
    "not-configured",
    "unauthenticated",
    "forbidden",
    "not-found",
    "rate-limited",
    "refused",
    "unreachable",
    "invalid-response",
    "unsupported",
  ]),
  /** The name the method's lexicon gives the refusal, such as `InvalidSwap`. */
  refusal: Schema.optional(Schema.String),
  /** Product text for a failure the reason alone does not explain. */
  explanation: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  get detail(): string {
    if (this.explanation !== undefined) return this.explanation;
    switch (this.reason) {
      case "not-configured":
        return "Tangled isn't connected. Add your server's addresses, handle and app password in Settings → Source control & issues.";
      case "unauthenticated":
        return "Tangled rejected the handle or app password in Settings → Source control & issues.";
      case "forbidden":
        return "Your Tangled account can't do this in this repository.";
      case "not-found":
        return "Tangled has no such repository, branch or pull request, or your account can't see it.";
      case "rate-limited":
        return `The Tangled ${this.service} is taking no more requests right now. Try again in a minute.`;
      case "unreachable":
        return `The Tangled ${this.service} did not answer.`;
      case "invalid-response":
        return `The Tangled ${this.service} returned an answer T3 Code can't read.`;
      case "refused":
      case "unsupported":
        return `The Tangled ${this.service} refused the request${this.refusal === undefined ? "" : ` (${this.refusal})`}.`;
    }
  }

  override get message(): string {
    return `${this.operation}: ${this.detail}`;
  }
}

interface TangledConfig {
  readonly web: URL;
  readonly knot: string;
  readonly index: string;
  readonly pds: string;
  readonly handle: string;
  readonly password: string;
}

interface TangledAccount {
  readonly did: string;
  readonly handle: string;
}

/** A repository's own account, and the origin of the knot that holds it. */
export interface TangledRepository {
  readonly did: string;
  readonly knot: string;
}

type Params = Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>>;
type Body = Readonly<Record<string, unknown>>;

/** `did:web:host` for the service at `origin`, and back. A port's colon is escaped in the DID. */
const serviceDid = (origin: string) => `did:web:${encodeURIComponent(new URL(origin).host)}`;
const serviceOrigin = (did: string): string | null => {
  const host = /^did:web:([^:/]+)$/u.exec(did)?.[1];
  const url = host === undefined ? null : parseUrl(`https://${decodeURIComponent(host)}`);
  return url?.origin ?? null;
};

const originOf = (value: string): string | null => {
  const url = parseUrl(value);
  return url !== null &&
    (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost"))
    ? url.origin
    : null;
};

const Refusal = Schema.Struct({ error: Schema.String });
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal));

function reasonOf(status: number, refusal: string | undefined): TangledError["reason"] {
  if (status === 429 || status === 503) return "rate-limited";
  if (status >= 500) return "unreachable";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  // A knot answers 400 for a repository the caller can't see.
  if (status === 404 || refusal?.endsWith("NotFound") === true) return "not-found";
  return "refused";
}

const Session = Schema.Struct({
  accessJwt: Schema.String,
  did: Schema.String,
  handle: Schema.String,
});
const Minted = Schema.Struct({ token: Schema.String });

class SignIn extends Data.Class<{
  readonly pds: string;
  readonly handle: string;
  readonly password: string;
}> {}

class ReadScope extends Data.Class<{
  readonly handle: string;
  readonly audience: string;
  readonly method: string;
}> {}

const isLastingRefusal = (exit: Exit.Exit<unknown, TangledError>) =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some(
    (reason) => reason._tag === "Fail" && reason.error.reason !== "unreachable",
  );

/**
 * XRPC to the servers in the settings, as the account in the settings. The account's PDS gets the
 * app password and mints everything else a token for one method and one audience.
 */
export class TangledClient extends Context.Service<
  TangledClient,
  {
    /** Read fresh, so a change in Settings applies to the next request. */
    readonly config: Effect.Effect<TangledConfig, TangledError>;
    readonly account: Effect.Effect<TangledAccount, TangledError>;
    /** Reads a repository from its knot, which is authoritative and shows private ones to members. */
    readonly read: <A>(
      repository: TangledRepository,
      method: string,
      params: Params,
      schema: Schema.Decoder<A>,
    ) => Effect.Effect<A, TangledError>;
    readonly write: <A>(
      repository: TangledRepository,
      method: string,
      body: Body,
      schema: Schema.Decoder<A>,
    ) => Effect.Effect<A, TangledError>;
    /** Asks the configured knot itself rather than about one repository. */
    readonly readKnot: <A>(
      method: string,
      params: Params,
      schema: Schema.Decoder<A>,
    ) => Effect.Effect<A, TangledError>;
    readonly readIndex: <A>(
      method: string,
      params: Params,
      schema: Schema.Decoder<A>,
    ) => Effect.Effect<A, TangledError>;
    readonly readIndexText: (
      method: string,
      params: Params,
    ) => Effect.Effect<{ readonly text: string; readonly truncated: boolean }, TangledError>;
    /** Asks the CI a repository names. A private one's answers only a token its knot minted. */
    readonly readSpindle: <A>(
      repository: TangledRepository & { readonly isPrivate: boolean },
      spindle: string,
      method: string,
      params: Params,
      schema: Schema.Decoder<A>,
    ) => Effect.Effect<A, TangledError>;
  }
>()("@t3tools/source-control-tangled/server/TangledClient") {}

const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const slots = yield* Semaphore.make(CONCURRENCY);
  const fileSystem = yield* FileSystem.FileSystem;
  // Read again now and then, so a rotated password needs no restart.
  const passwordFromFile = yield* Option.match(yield* PasswordFile, {
    onNone: () => Effect.succeed(""),
    onSome: (path) =>
      fileSystem.readFileString(path).pipe(
        Effect.map((content) => content.trim()),
        Effect.mapError(
          (cause) =>
            new TangledError({
              operation: "settings",
              service: "settings",
              reason: "not-configured",
              explanation:
                "T3 Code can't read the Tangled app password from the file in T3CODE_TANGLED_APP_PASSWORD_FILE.",
              cause,
            }),
        ),
      ),
  }).pipe(Effect.cachedWithTTL("1 minute"));

  const config = host.settings.getWithSecrets(definition.kind).pipe(
    // Logged by name only: a settings decode error can quote a hand-edited password.
    Effect.tapError(({ operation }) =>
      Effect.logWarning("failed to read the Tangled account from settings", { operation }),
    ),
    Effect.mapError(
      () =>
        new TangledError({ operation: "settings", service: "settings", reason: "not-configured" }),
    ),
    Effect.flatMap((settings) => {
      const saved = readSourceControlHostSettings(
        settingsSchema,
        settings.sourceControlHosts[definition.kind],
      );
      return requireSettingsSecretLiteral(saved.appPassword, settings.secretProviders).pipe(
        Effect.mapError(
          (cause) =>
            new TangledError({
              operation: "settings",
              service: "settings",
              reason: "not-configured",
              explanation: cause.message,
              cause,
            }),
        ),
        Effect.filterOrElse(
          (password) => password !== "",
          () => passwordFromFile,
        ),
        Effect.flatMap((password) => {
          const web = originOf(saved.webUrl);
          const knot = originOf(saved.knotUrl);
          const index = originOf(saved.indexUrl);
          const pds = originOf(saved.pdsUrl);
          return web && knot && index && pds && saved.handle && password
            ? Effect.succeed({
                web: new URL(web),
                knot,
                index,
                pds,
                handle: saved.handle,
                password,
              })
            : Effect.fail(
                new TangledError({
                  operation: "settings",
                  service: "settings",
                  reason: "not-configured",
                }),
              );
        }),
      );
    }),
  );

  const send = Effect.fn("TangledClient.send")(
    function* (
      service: Service,
      origin: string,
      method: string,
      input: { readonly params?: Params; readonly body?: Body; readonly token?: string },
    ) {
      yield* Effect.annotateCurrentSpan({ service, method });
      const url = `${origin}/xrpc/${method}`;
      const request =
        input.body === undefined
          ? HttpClientRequest.get(url, { urlParams: input.params })
          : HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(input.body));
      const unreachable = (cause: unknown) =>
        new TangledError({ operation: method, service, reason: "unreachable", cause });
      const response = yield* http
        .execute(
          input.token === undefined
            ? request
            : request.pipe(HttpClientRequest.bearerToken(input.token)),
        )
        .pipe(
          // A redirect would carry the app password or a token to a server the settings don't name.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.mapError(unreachable),
        );
      const body = yield* readText(response).pipe(Effect.mapError(unreachable));
      if (response.status >= 200 && response.status < 300) return body;
      const refusal = decodeRefusal(body.text);
      const name = refusal._tag === "Some" ? refusal.value.error : undefined;
      return yield* new TangledError({
        operation: method,
        service,
        reason: reasonOf(response.status, name),
        ...(name === undefined ? {} : { refusal: name }),
      });
    },
    (effect, service, _origin, method) =>
      slots
        .withPermit(
          effect.pipe(
            Effect.scoped,
            Effect.timeout(REQUEST_TIMEOUT),
            Effect.catchTags({
              TimeoutError: (cause) =>
                Effect.fail(
                  new TangledError({ operation: method, service, reason: "unreachable", cause }),
                ),
            }),
          ),
        )
        // A server too busy to take a request did nothing with it, so writes are safe to repeat too.
        .pipe(
          Effect.retry({
            // A PDS counts sign-ins by the minute, so asking again only uses up the next one's.
            while: (error) => error.reason === "rate-limited" && method !== SIGN_IN,
            times: 4,
            schedule: Schedule.exponential("500 millis"),
          }),
        ),
  );

  const call = <A>(
    service: Service,
    origin: string,
    method: string,
    input: { readonly params?: Params; readonly body?: Body; readonly token?: string },
    schema: Schema.Decoder<A>,
  ) =>
    send(service, origin, method, input).pipe(
      Effect.flatMap(({ text }) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError(
            (cause) =>
              new TangledError({ operation: method, service, reason: "invalid-response", cause }),
          ),
        ),
      ),
    );

  // Keyed by the whole sign-in, so new settings start a new session. The PDS allows ten sign-ins a
  // minute, so a refused one is remembered for that long.
  const sessions = yield* Cache.makeWith(
    ({ pds, handle, password }: SignIn) =>
      call("PDS", pds, SIGN_IN, { body: { identifier: handle, password } }, Session),
    {
      capacity: 2,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? "90 minutes" : isLastingRefusal(exit) ? "1 minute" : "5 seconds",
    },
  );
  const signInOf = ({ pds, handle, password }: TangledConfig) =>
    new SignIn({ pds, handle, password });

  const mint = Effect.fn("TangledClient.mint")(function* (
    current: TangledConfig,
    audience: string,
    method: string,
  ) {
    const key = signInOf(current);
    const attempt = Cache.get(sessions, key).pipe(
      Effect.flatMap(({ accessJwt }) =>
        call(
          "PDS",
          current.pds,
          "com.atproto.server.getServiceAuth",
          { params: { aud: audience, lxm: method }, token: accessJwt },
          Minted,
        ).pipe(
          // An expired session is refused as 400 or 401. The next attempt signs in again.
          Effect.tapError((error) =>
            error.reason === "refused" || error.reason === "unauthenticated"
              ? Cache.invalidate(sessions, key)
              : Effect.void,
          ),
        ),
      ),
    );
    const { token } = yield* attempt.pipe(
      Effect.retry({
        times: 1,
        while: (error) => error.operation === "com.atproto.server.getServiceAuth",
      }),
    );
    return token;
  });

  // A knot takes one token for any number of reads, and once for a write.
  const readTokens = yield* Cache.makeWith(
    ({ audience, method }: ReadScope) =>
      Effect.flatMap(config, (current) => mint(current, audience, method)),
    { capacity: 512, timeToLive: (exit) => (Exit.isSuccess(exit) ? READ_TOKEN_TTL : 0) },
  );
  const readToken = Effect.fnUntraced(function* (audience: string, method: string) {
    const { handle } = yield* config;
    return yield* Cache.get(readTokens, new ReadScope({ handle, audience, method }));
  });

  const indexToken = (current: TangledConfig, method: string) =>
    mint(current, `${serviceDid(current.index)}#tangled_bobbin`, method);

  return TangledClient.of({
    config,
    account: Effect.flatMap(config, (current) => Cache.get(sessions, signInOf(current))).pipe(
      Effect.map(({ did, handle }) => ({ did, handle })),
    ),
    read: Effect.fn("TangledClient.read")((repository, method, params, schema) =>
      Effect.flatMap(readToken(repository.did, method), (token) =>
        call("knot", repository.knot, method, { params, token }, schema),
      ),
    ),
    write: Effect.fn("TangledClient.write")((repository, method, body, schema) =>
      Effect.gen(function* () {
        const token = yield* mint(yield* config, repository.did, method);
        return yield* call(
          "knot",
          repository.knot,
          method,
          { body: { repo: repository.did, ...body }, token },
          schema,
        );
      }),
    ),
    readKnot: Effect.fn("TangledClient.readKnot")((method, params, schema) =>
      Effect.gen(function* () {
        const { knot } = yield* config;
        const token = yield* readToken(serviceDid(knot), method);
        return yield* call("knot", knot, method, { params, token }, schema);
      }),
    ),
    readIndex: Effect.fn("TangledClient.readIndex")((method, params, schema) =>
      Effect.gen(function* () {
        const current = yield* config;
        const token = yield* indexToken(current, method);
        return yield* call("index", current.index, method, { params, token }, schema);
      }),
    ),
    readIndexText: Effect.fn("TangledClient.readIndexText")((method, params) =>
      Effect.gen(function* () {
        const current = yield* config;
        const token = yield* indexToken(current, method);
        return yield* send("index", current.index, method, { params, token });
      }),
    ),
    readSpindle: Effect.fn("TangledClient.readSpindle")(
      (repository, spindle, method, params, schema) =>
        Effect.gen(function* () {
          const origin = serviceOrigin(spindle);
          if (origin === null) {
            return yield* new TangledError({
              operation: method,
              service: "CI",
              reason: "unsupported",
              explanation: "The repository names a CI server T3 Code can't address.",
            });
          }
          if (!repository.isPrivate) return yield* call("CI", origin, method, { params }, schema);
          const mintMethod = "org.tangled.repo.mintToken";
          const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
          const { token } = yield* call(
            "knot",
            repository.knot,
            mintMethod,
            {
              body: {
                repo: repository.did,
                aud: spindle,
                lxm: method,
                exp: Math.floor(now / 1000) + 55,
              },
              token: yield* mint(yield* config, repository.did, mintMethod),
            },
            Minted,
          );
          return yield* call("CI", origin, method, { params, token }, schema);
        }),
    ),
  });
});

const readText = (response: HttpClientResponse.HttpClientResponse) =>
  collectUint8StreamText({ stream: response.stream, maxBytes: MAX_RESPONSE_BYTES }).pipe(
    Effect.map(({ text, truncated }) => ({ text, truncated })),
  );

export const layer = Layer.effect(TangledClient, make);
