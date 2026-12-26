// oxlint-disable effecttsgo/node-builtin-import -- reads, truncates and lists the log files the logger wrote, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import {
  type EventNdjsonLogStoreOptions,
  type EventNdjsonStream,
  makeEventNdjsonLogStore,
} from "./EventNdjsonLogger.ts";

const makeLogger = (
  filePath: string,
  stream: EventNdjsonStream,
  options: EventNdjsonLogStoreOptions = {},
) =>
  Effect.map(makeEventNdjsonLogStore(filePath, options), (store) => ({
    ...store.logger(stream),
    close: store.close,
  }));

function parsePayload(line: string): Record<string, unknown> {
  const match = /^\[[^\]]+\] [A-Z]+: (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match?.[1]) throw new Error(`invalid provider log line: ${line}`);
  return JSON.parse(match[1]) as Record<string, unknown>;
}

function readLines(filePath: string): ReadonlyArray<string> {
  return NodeFS.readFileSync(filePath, "utf8").trim().split("\n").filter(Boolean);
}

function readEventIds(filePath: string): ReadonlyArray<string | undefined> {
  return readLines(filePath).map((line) => (parsePayload(line).event as { id?: string }).id);
}

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("writes metadata-only records to the exact global stream path", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "native.log");
      const secret = "secret-provider-output";

      try {
        const logger = yield* makeLogger(filePath, "native");

        yield* logger.write(
          {
            observedAt: "2026-07-13T00:00:00.000Z",
            event: {
              id: "evt-1",
              method: "process/stderr",
              provider: "codex",
              payload: { output: secret },
            },
          },
          ThreadId.make("thread-1"),
        );
        yield* logger.close();

        assert.isTrue(NodeFS.existsSync(filePath));
        assert.isFalse(NodeFS.existsSync(NodePath.join(tempDir, "thread-1.log")));
        const contents = NodeFS.readFileSync(filePath, "utf8");
        assert.notInclude(contents, secret);
        const payload = parsePayload(contents.trim());
        assert.equal(payload.stream, "native");
        assert.equal(payload.threadId, "thread-1");
        assert.deepInclude(payload, {
          event: { name: "process/stderr", id: "evt-1", provider: "codex" },
          body: { valueType: "object", fieldCount: 1 },
        });
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds giant and circular payload metadata", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "canonical.log");
      const secret = "secret-circular-value";
      const circular: Record<string, unknown> = { secret, delta: "x".repeat(2_000_000) };
      circular.self = circular;

      try {
        const logger = yield* makeLogger(filePath, "canonical");
        yield* logger.write(
          { type: "item.completed", eventId: "evt-giant", payload: circular },
          ThreadId.make("thread-giant"),
        );
        yield* logger.close();

        const contents = NodeFS.readFileSync(filePath, "utf8");
        assert.notInclude(contents, secret);
        assert.notInclude(contents, "x".repeat(100));
        assert.isBelow(Buffer.byteLength(contents), 1_200);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("samples 9,200 high-frequency native events deterministically", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "native.log");

      try {
        const logger = yield* makeLogger(filePath, "native", { batchWindowMs: 0 });
        for (let index = 0; index < 9_200; index += 1) {
          yield* logger.write(
            { event: { type: "message.updated", payload: { text: `chunk-${index}` } } },
            ThreadId.make("thread-stress"),
          );
        }
        yield* logger.close();

        const lines = readLines(filePath);
        assert.equal(lines.length, 43);
        const last = parsePayload(lines.at(-1) ?? "");
        assert.deepInclude(last, {
          sampling: { occurrence: 9_216 - 256, suppressedSincePrevious: 255 },
        });
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("drops transient provider events before sampling", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "events.log");
      const threadId = ThreadId.make("thread-transient");

      try {
        const store = yield* makeEventNdjsonLogStore(filePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        yield* canonical.write({ type: "content.delta", eventId: "canonical-delta" }, threadId);
        yield* native.write({ event: { id: "raw-frame", stage: "raw", payload: {} } }, threadId);
        yield* native.write(
          {
            event: {
              id: "acp-chunk",
              method: "session/update",
              payload: { update: { sessionUpdate: "agent_message_chunk" } },
            },
          },
          threadId,
        );
        yield* canonical.write({ type: "turn.completed", eventId: "completed" }, threadId);
        yield* store.close();

        assert.deepEqual(readEventIds(filePath), ["completed"]);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds oversized records while retaining failure details", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "native.log");
      // JSON escapes each control character to six bytes.
      const escaped = "\u0000".repeat(128);

      try {
        const logger = yield* makeLogger(filePath, "native", { batchWindowMs: 0 });
        yield* logger.write(
          {
            event: {
              method: "error",
              id: escaped,
              itemId: escaped,
              provider: "codex",
              turnId: "native-turn",
              payload: { error: { message: "The provider is unavailable." }, output: "x" },
            },
          },
          ThreadId.make("large-error"),
        );
        yield* logger.close();

        const contents = NodeFS.readFileSync(filePath, "utf8");
        assert.isBelow(Buffer.byteLength(contents), 1_200);
        const record = parsePayload(contents.trim());
        assert.equal(record.threadId, "large-error");
        assert.equal(record.metadataTruncated, true);
        assert.deepInclude(record.event as Record<string, unknown>, {
          name: "error",
          provider: "codex",
          turnId: "native-turn",
        });
        assert.deepEqual(record.body, { valueType: "object", fieldCount: 2 });
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("omits running OpenCode tool snapshots but keeps lifecycle states", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "native.log");
      const threadId = ThreadId.make("thread-tool-lifecycle");

      try {
        const logger = yield* makeLogger(filePath, "native", { batchWindowMs: 0 });
        for (const state of ["pending", "running", "completed", "error", "unknown"] as const) {
          yield* logger.write(
            {
              event: {
                id: `tool-${state}`,
                type: "message.part.updated",
                payload: {
                  properties: {
                    part: { type: "tool", state: { status: state, output: `output-${state}` } },
                  },
                },
              },
            },
            threadId,
          );
        }
        yield* logger.close();

        assert.deepEqual(
          readLines(filePath).map((line) => {
            const event = parsePayload(line).event as { readonly id?: string };
            return event.id;
          }),
          ["tool-pending", "tool-completed", "tool-error", "tool-unknown"],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("does not sample lifecycle events", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "canonical.log");
      try {
        const logger = yield* makeLogger(filePath, "canonical", { batchWindowMs: 0 });
        for (let index = 0; index < 300; index += 1) {
          yield* logger.write(
            { type: "turn.completed", eventId: `completed-${index}`, payload: {} },
            ThreadId.make("thread-lifecycle"),
          );
        }
        yield* logger.close();
        assert.equal(readLines(filePath).length, 300);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps native and canonical rotation files distinct and bounded", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const nativePath = NodePath.join(tempDir, "native.log");
      const canonicalPath = NodePath.join(tempDir, "canonical.log");
      try {
        const native = yield* makeLogger(nativePath, "native", {
          maxBytes: 500,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        const canonical = yield* makeLogger(canonicalPath, "canonical", {
          maxBytes: 500,
          maxFiles: 2,
          batchWindowMs: 0,
        });

        for (let index = 0; index < 50; index += 1) {
          yield* native.write(
            { method: "turn/completed", id: `native-${index}`, payload: {} },
            ThreadId.make("thread-rotate"),
          );
          yield* canonical.write(
            { type: "turn.completed", eventId: `canonical-${index}`, payload: {} },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* native.close();
        yield* canonical.close();

        const entries = NodeFS.readdirSync(tempDir);
        const nativeFiles = entries.filter((entry) => entry.startsWith("native.log"));
        const canonicalFiles = entries.filter((entry) => entry.startsWith("canonical.log"));
        assert.isAtMost(nativeFiles.length, 3);
        assert.isAtMost(canonicalFiles.length, 3);
        assert.isTrue(nativeFiles.length > 1);
        assert.isTrue(canonicalFiles.length > 1);
        assert.isFalse(entries.some((entry) => entry.startsWith("thread-rotate")));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
      );
      const filePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(filePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared-close");

        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* canonical.write({ type: "item.completed", eventId: "after-close" }, threadId);
        yield* store.close();

        assert.deepEqual(
          readLines(filePath).map((line) => {
            const payload = parsePayload(line);
            return { stream: payload.stream, id: (payload.event as { id?: string }).id };
          }),
          [
            { stream: "native", id: "before-close" },
            { stream: "canonical", id: "after-close" },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps accepting a bounded burst in order while a threshold append is stalled", () => {
    const warnings: Array<unknown> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const entered = yield* Latch.make();
      const resume = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            entered.open.pipe(
              Effect.andThen(resume.await),
              Effect.andThen(fs.writeFile(path, data, options)),
            ),
        }),
      );
      yield* Effect.addFinalizer(() => resume.open.pipe(Effect.andThen(store.close())));
      const native = store.logger("native");
      const canonical = store.logger("canonical");
      const thread = ThreadId.make("shared");
      const other = ThreadId.make("other");
      const fork = Effect.forkChild({ startImmediately: true });

      // Metadata records stay small, so the 512th record triggers the flush. Later ones fill the
      // waiting batch.
      for (let id = 0; id < 511; id++) yield* native.write({ id: `${id}` }, thread);
      const trigger = yield* native.write({ id: "511" }, thread).pipe(fork);
      yield* entered.await;
      const concurrent = yield* canonical.write({ id: "0" }, other).pipe(fork);
      assert.isDefined(concurrent.pollUnsafe(), "another thread waited for the blocked append");
      assert.isDefined(trigger.pollUnsafe(), "the threshold write waited for its own append");

      const expectedIds = Array.from({ length: 512 + 1024 - 1 }, (_, id) => `${id}`);
      for (let id = 512; id < expectedIds.length + 8; id++) {
        yield* canonical.write({ id: `${id}` }, thread);
      }
      const closing = yield* store.close().pipe(fork);
      assert.isUndefined(closing.pollUnsafe());
      yield* native.write({ id: "after-close" }, thread);
      yield* resume.open;
      yield* Fiber.join(closing);

      const ids = (threadId: ThreadId) =>
        readLines(basePath)
          .map(parsePayload)
          .filter((payload) => payload.threadId === threadId)
          .map((payload) => (payload.event as { id?: string }).id);
      assert.deepEqual(warnings, [["provider event log buffer full", { droppedRecords: 8 }]]);
      assert.deepEqual(ids(other), ["0"]);
      assert.deepEqual(ids(thread), expectedIds);
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => warnings.push(message))])));
  });

  it.effect("flushes a small batch on the default timer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const appended = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            fs.writeFile(path, data, options).pipe(Effect.tap(() => appended.open)),
        }),
      );
      yield* Effect.addFinalizer(() => store.close());
      yield* store.logger("native").write({ id: "1" }, ThreadId.make("timer"));
      yield* TestClock.adjust("1 second");
      yield* appended.await;
      assert.deepEqual(readEventIds(basePath), ["1"]);
    }),
  );
});
