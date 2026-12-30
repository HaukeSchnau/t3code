import { assert, describe, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { WorldThreadHooks } from "../src/world/WorldThreadHooks.ts";
import * as MemoryGateFixtures from "../testkit/MemoryGateFixtures.ts";
import * as ReleaseLeaseFixtures from "../testkit/ReleaseLeaseFixtures.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";
import { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  // regression: #63041 the scheduled retry was refused because the dropped turn had ended
  it.effect(
    "starts a continuation again after its provider turn failed with a dropped prompt",
    () => {
      const t1 = Thread.ref("restart-dropped-prompt");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "The provider timed out.",
            class: "transport_error",
            retryable: null,
            promptDropped: true,
          }),
        ),
        Story.runs(t1, ["cancelled", "failed"]),

        Story.advance("61 seconds"),
        Story.turnStarts(t1),
        Story.runs(t1, ["cancelled", "failed", "running"]),
      );
    },
  );

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, then runs the queued follow-up",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST. Fork (patches/restart-queue-resume.md):
        // the continuation releases the restart hold, so the user's queued follow-up runs after it.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "queued follow-up"),

        Story.projection(t1, (p) => {
          assert.isUndefined(p.runs.find((r) => r.status === "queued"));
          assert.isUndefined(p.runs.find((r) => r.queueHeld === true));
        }),
      );
    },
  );

  it.effect.each([
    { sentBy: "the user", options: {} },
    { sentBy: "a client on return", options: { idleCompaction: "onReturn" as const } },
  ])(
    "[#30206] finishes a restarted /compact from $sentBy before draining its queue in order",
    ({ options }) => {
      const thread = Thread.ref("restart-compact");
      const compaction = [
        Story.call(Provider.compactThread, { threadId: thread, text: "/compact" }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(thread)),
      ];
      return autoContinueStory(
        Story.runningTurn(thread, "hello"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "/compact", options)),
        compaction,
        Story.when(Thread.queue(thread, "first")),
        Story.when(Thread.queue(thread, "second")),
        Story.reconcile("startup"),
        compaction,
        Story.advance("1 second"),
        Story.reconcile("startup"),
        compaction,
        // Fork: the retried /compact releases the queue as it starts, like any restart continuation
        // (patches/restart-queue-resume.md); upstream holds it until the compaction completes.
        Story.projection(thread, (p) => {
          assert.deepEqual(
            p.runs.filter((run) => run.status === "queued").map((run) => run.queueHeld),
            [false, false],
          );
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "first"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "second"),
      );
    },
  );

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stops auto-continuing after 3 consecutive process losses even across 22+ minutes",
    () => {
      const t1 = Thread.ref("restart-process-loss-cap");
      return autoContinueStory(
        Story.runningTurn(t1, "long running job"),

        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // The 4th process loss exceeds the continuation cap even outside the 5m loop window.
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "cancelled", "cancelled"]),
      );
    },
  );
});

describe("Spec: Provider Runtime Recovery", () => {
  const story = Story.make({
    name: "runtime-recovery",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels in-flight runs, expires live runtime requests, and stops persisted sessions idempotently on process loss",
    () => {
      const t1 = Thread.ref("recovery-live-request");
      let eventsAfterFirstReconcile = 0;
      return story(
        Story.runningTurn(t1, "run migration"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval-lost" })),
        Story.emit(Provider.userInputRequest(t1, { id: "question-lost" })),

        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          eventsAfterFirstReconcile = events.length;
        }),
        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          assert.equal(events.length, eventsAfterFirstReconcile);
        }),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, (typeof p.runtimeRequests)[number]>(
            p.runtimeRequests.map((req) => [req.id, req]),
          );
          assert.equal(byId.get("approval-lost")?.status, "expired");
          assert.equal(byId.get("approval-lost")?.responseCapability.type, "not_resumable");
          assert.equal(byId.get("question-lost")?.status, "expired");
          assert.equal(byId.get("question-lost")?.responseCapability.type, "not_resumable");
          assert.isTrue(p.providerSessions.every((session) => session.status === "stopped"));
        }),
      );
    },
  );

  it.effect("shows a background approval where it was asked and closes it on restart", () => {
    const t1 = Thread.ref("recovery-background-approval");
    return story(
      Story.runningTurn(t1, "clean up in the background"),
      Story.when(Thread.queue(t1, "next")),
      Story.when(Thread.queue(t1, "last")),
      Story.emit(Provider.approvalRequest(t1, { id: "background", background: true })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "next"),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "pending");
        // Clients drop a new item that sorts before the history they loaded, and a queued run's
        // place is still to come.
        const order = p.turnItems.flatMap((item) =>
          item.type === "user_message" || item.type === "approval_request" ? [item.type] : [],
        );
        assert.deepEqual(order, ["user_message", "approval_request", "user_message"]);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "last"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const card = p.turnItems.find((item) => item.type === "approval_request");
        assert.equal(p.runtimeRequests[0]?.status, "expired");
        assert.equal(card?.status, "cancelled");
        assert.equal(p.nodes.find((node) => node.id === card?.nodeId)?.status, "cancelled");
      }),
    );
  });

  it.effect("preserves async message-backed questions across startup and shutdown recovery", () => {
    const t1 = Thread.ref("recovery-async-question");
    return story(
      Story.runningTurn(t1, "ask async question"),
      Story.emit(Provider.userInputRequest(t1, { id: "async-q-1", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),

      // Both shutdown and startup recovery keep async message-backed questions pending.
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const question = p.runtimeRequests.find((req) => req.id === "async-q-1");
        assert.isDefined(question);
        assert.equal(question.status, "pending");
        assert.equal(question.responseCapability.type, "message");
      }),
    );
  });

  it.effect(
    "terminalizes stale running background commands on settled runs during recovery",
    () => {
      const t1 = Thread.ref("recovery-stale-bg");
      return story(
        Story.runningTurn(t1, "start background watcher"),
        Story.emit(
          Provider.commandItem(t1, {
            id: "bg-cmd-stale",
            command: "npm run watch",
            status: "running",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.reconcile("startup"),
        Story.projection(t1, (p) => {
          const cmd = p.turnItems.find((item) => item.id === "bg-cmd-stale");
          assert.isDefined(cmd);
          assert.notEqual(cmd.status, "running");
        }),
      );
    },
  );

  it.effect(
    "leaves delegated tasks on a settled parent to their own child threads after process loss",
    () => {
      const parent = Thread.ref("recovery-deleg-parent");
      const child = Thread.ref("recovery-deleg-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        // Startup recovery cancels the child's run, which settles the child and wakes the parent.
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["cancelled"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.status, "completed");
          assert.notEqual(p.subagents[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("holds queued messages across process loss until explicitly resumed", () => {
    const t1 = Thread.ref("recovery-queued-hold");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued-after-crash")),

      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "queued-after-crash"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
    );
  });

  it.effect("settles a native subagent's child thread when its provider process is gone", () => {
    const parent = Thread.ref("recovery-native-subagent-parent");
    const child = Thread.ref("recovery-native-subagent-child");
    return story(
      Story.runningTurn(parent, "audit adapters in background"),
      Story.emit(
        Provider.nativeChild(parent, {
          child,
          status: "running",
        }),
      ),
      Story.emit(Provider.turnCompleted(parent, { childTurnsContinue: true })),

      Story.reconcile("startup"),
      Story.projection(parent, (p) => {
        const subagent = p.subagents[0];
        assert.isDefined(subagent);
        assert.notEqual(subagent.status, "running");
      }),
      Story.projection(child, (p) => {
        assert.isTrue(p.nodes.every((node) => node.status !== "running"));
        assert.isTrue(p.turnItems.every((item) => item.status !== "running"));
      }),
    );
  });
});

describe("Regressions: Restart Continuation", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-regressions",
    continueThreadsAfterServerUpdate: true,
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );
});

describe("Fork: Restart Under the Release Lease", () => {
  type WorldHooks = ReturnType<typeof WorldThreadHooks.defaultValue>;

  it.effect.each([
    ["holds", undefined],
    ["sends again", "idle"],
  ] as const)(
    "%s a user's message a restart cut before the provider accepted it, as the release lease planned the restart or not",
    ([, restartMarked]) => {
      const story = Story.make({
        name: `lease-cut-message-${restartMarked ?? "unplanned"}`,
        continueThreadsAfterServerUpdate: true,
        services: ReleaseLeaseFixtures.layer(restartMarked === undefined ? {} : { restartMarked }),
      });
      const t1 = Thread.ref(`lease-cut-message-${restartMarked ?? "unplanned"}`);
      return story(
        Story.runningTurn(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.send(t1, "follow-up")),
        Story.call(Provider.startTurn, { threadId: t1, text: "follow-up" }),

        // The process dies before the provider accepts the prompt. A restart the lease planned
        // sends it again; any other restart holds it for the user to review.
        Story.reconcile("startup", { abortInFlightCalls: true }),
        ...(restartMarked === undefined
          ? [Story.runs(t1, ["completed", "queued:held"])]
          : [
              Story.turnStarts(t1, "follow-up"),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["completed", "completed"]),
            ]),
      );
    },
  );

  it.effect.each([
    ["forced", "startup", true],
    ["idle", "startup", false],
    ["forced", "shutdown", false],
  ] as const)(
    "a %s release restart's %s pass stops the worlds worldfs waits on: %s",
    ([restartMarked, trigger, stops]) => {
      const t1 = Thread.ref(`worldfs-release-${restartMarked}-${trigger}`);
      let asked = 0;
      const worlds = Layer.succeed(WorldThreadHooks, {
        ...WorldThreadHooks.defaultValue(),
        followRelease: Effect.fn("WorldThreadHooks.followRelease")(function* (
          record: Parameters<WorldHooks["followRelease"]>[0],
        ) {
          asked += 1;
          yield* record(t1, [
            {
              kind: "process",
              unit: "agent-command-1.scope",
              command: "pnpm dev",
              cwd: "/home/agent/World/Repos/t3code",
              ports: [5173],
              thread: t1,
            },
            { kind: "service", name: "preview", url: "https://preview.example.dev" },
          ]);
        }),
      });
      const story = Story.make({
        name: `worldfs-release-${restartMarked}-${trigger}`,
        services: Layer.merge(
          ReleaseLeaseFixtures.layer({ heldAfter: "1 minute", restartMarked }),
          worlds,
        ),
      });
      return story(
        Story.runningTurn(t1, "start the dev server"),
        Story.emit(Provider.turnCompleted(t1)),
        // A prompt the lease held from starting is the newest run; the note goes on the last
        // run that started.
        Story.advance("1 minute"),
        Story.when(Thread.send(t1, "held by the lease")),

        Story.reconcile(trigger),
        Story.projection(t1, (p) => {
          assert.equal(asked, stops ? 1 : 0);
          // Shells wake no one: the agent reads them on its next turn, as it does a dev server's.
          assert.deepEqual(
            p.runs[0]?.restartCancelledBackgroundWork?.map(({ kind, label }) => ({ kind, label })),
            stops
              ? [
                  {
                    kind: "shell",
                    label: "`pnpm dev` in /home/agent/World/Repos/t3code (port 5173)",
                  },
                  { kind: "shell", label: "service `preview` (was https://preview.example.dev)" },
                ]
              : undefined,
          );
        }),
      );
    },
  );
});

describe("Fork: Placement Waits Across Restarts", () => {
  const story = Story.make({ name: "placement-wait-restart" });

  /** A thread placement put here while its machine had no room, as a placed launch makes it. */
  const createWaitingForRoom = (threadId: ReturnType<typeof Thread.ref>) => {
    const environment = { environmentId: EnvironmentId.make("environment:here"), label: "here" };
    return {
      _tag: "CommandBuilder" as const,
      label: "thread.create waiting for room",
      threadId,
      build: (
        ctx: Parameters<ReturnType<typeof Thread.create>["build"]>[0],
        tid: typeof threadId,
      ) =>
        Effect.succeed({
          type: "thread.create" as const,
          commandId: ctx.nextCommandId("create"),
          threadId: tid,
          projectId: ctx.defaultProjectId,
          title: tid,
          modelSelection: ctx.defaultModel,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: null,
          worktreePath: null,
          createdBy: "user" as const,
          creationSource: "web" as const,
          placement: {
            decidedBy: environment,
            ...environment,
            reason: "most free memory",
            candidates: [],
            decidedAt: "2026-11-24T12:00:00.000Z",
            waitingSince: "2026-11-24T12:00:00.000Z",
          },
          initialMessage: {
            messageId: MessageId.make(`${tid}:first`),
            text: "placed work",
            attachments: [],
            workspaceStrategy: { type: "worktree" as const, baseRef: "main" },
          },
        }),
    };
  };

  it.effect("a run waiting for room on its machine waits again after a restart", () => {
    const t1 = Thread.ref("placement-wait-restart");
    return story(
      Story.when(createWaitingForRoom(t1)),
      Story.runs(t1, ["preparing"]),

      // It has started nothing, so recovery leaves it to wait for room instead of cancelling it.
      Story.reconcile("startup"),
      Story.runs(t1, ["preparing"]),
    );
  });
});

describe("Fork: Starts Waiting for Memory Across Restarts", () => {
  type ThreadRef = ReturnType<typeof Thread.ref>;

  const gatedStory = (name: string) => {
    const gate = MemoryGateFixtures.make();
    const admitted = (threadId: ThreadRef) => [
      Story.projection(threadId, (p) => {
        for (const run of p.runs) if (run.status === "starting") gate.admit(run.id);
      }),
      Story.advance("3 seconds"),
    ];
    return {
      story: Story.make({
        name,
        continueThreadsAfterServerUpdate: true,
        services: gate.layer,
      }),
      admitted,
      startsOnceAdmitted: (threadId: ThreadRef, text?: string | RegExp) => [
        ...admitted(threadId),
        ...Story.turnStarts(threadId, text),
      ],
    };
  };
  const restart = [
    Story.reconcile("shutdown"),
    Story.advance("1 second"),
    Story.reconcile("startup"),
  ];
  const wake = (threadId: ThreadRef, text: string, creationSource: "server" | "provider") =>
    Thread.queue(threadId, text, {
      createdBy: "agent",
      creationSource,
      notification: { source: { kind: "monitor" }, outcome: "updated", summary: text },
    });

  /** The wakes the transcript shows; one still waits, or was dropped, when it is not among them. */
  const showsWakes = (threadId: ThreadRef, expected: ReadonlyArray<string>) =>
    Story.projection(threadId, (p) => {
      assert.deepEqual(
        p.visibleTurnItems.flatMap(({ item }) =>
          item.type === "notification"
            ? [item.summary]
            : item.type === "user_message" && item.createdBy === "agent"
              ? [item.text]
              : [],
        ),
        expected,
      );
    });

  /** What `DelegatedTaskQuestionReactor` sends a parent while its child waits for an answer. */
  const questionWake = (parent: ThreadRef, requestId: string): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `question wake (${requestId})`,
    threadId: parent,
    build: Effect.fn("questionWake")(function* (ctx, threadId) {
      const { subagents } = yield* ctx.orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.orDie);
      return {
        type: "message.dispatch",
        commandId: ctx.nextCommandId("question"),
        threadId,
        messageId: MessageId.make(`message:delegated-task-question:${threadId}:${requestId}`),
        text: "Your delegated task asks which one",
        notification: {
          source: { kind: "delegated_task", taskIds: subagents.map((task) => task.id) },
          outcome: "updated",
          summary: "Delegated task has a question",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      };
    }),
  });

  it.effect("starts a watch's wake after the restart, then the queue behind it", () => {
    const { story, startsOnceAdmitted } = gatedStory("wake-memory-restart");
    const t1 = Thread.ref("wake-memory-restart");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "open two pull requests")),
      startsOnceAdmitted(t1, "open two pull requests"),
      Story.emit(Provider.commandItem(t1, { id: "build", command: "make", status: "running" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(wake(t1, "#1 merged", "server")),
      Story.when(wake(t1, "#2 checks failed", "server")),
      Story.when(Thread.queue(t1, "then write the summary")),
      Story.runs(t1, ["completed", "starting", "queued", "queued"]),

      restart,
      Story.runs(t1, ["completed", "starting", "queued", "queued"]),
      // It also tells the agent of the background work the restart cut.
      startsOnceAdmitted(t1, /T3 server restarted[^]*make[^]*#1 merged/),
      Story.emit(Provider.turnCompleted(t1)),
      startsOnceAdmitted(t1, "#2 checks failed"),
      Story.emit(Provider.turnCompleted(t1)),
      startsOnceAdmitted(t1, "then write the summary"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed", "completed"]),
    );
  });

  it.effect.each([
    ["a wake in a snoozed thread", "server", true],
    ["a workflow step's prompt", "system", false],
    ["a workflow step's prompt in a snoozed thread", "system", true],
    ["another agent's message in a snoozed thread", "mcp", true],
  ] as const)("starts %s after the restart", ([kind, sender, snoozed]) => {
    const name = kind.replaceAll(/[^a-z]+/g, "-");
    const { story, startsOnceAdmitted } = gatedStory(name);
    const t1 = Thread.ref(name);
    return story(
      Story.when(Thread.create(t1)),
      Story.when(
        sender === "server"
          ? wake(t1, "go on", "server")
          : Thread.send(
              t1,
              "go on",
              sender === "mcp"
                ? { createdBy: "agent", creationSource: "mcp" }
                : { createdBy: "system", creationSource: "server" },
            ),
      ),
      ...(snoozed ? [Story.when(Thread.snooze(t1))] : []),
      Story.advance("1 second"),
      Story.when(wake(t1, "#1 merged", "server")),
      restart,
      startsOnceAdmitted(t1, /go on/),
      Story.emit(Provider.turnCompleted(t1)),
      startsOnceAdmitted(t1, "#1 merged"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  it.effect.each(["kept across a restart", "that waits"] as const)(
    "a wake %s leaves with its moving thread",
    (kind) => {
      const name = `move-${kind.replaceAll(" ", "-")}`;
      const { story } = gatedStory(name);
      const t1 = Thread.ref(name);
      const restarted = kind === "kept across a restart";
      return story(
        Story.when(Thread.create(t1)),
        Story.when(wake(t1, "#1 merged", "server")),
        Story.when(wake(t1, "#2 checks failed", "server")),
        Story.when(Thread.move(t1, "moving")),
        ...(restarted ? restart : []),
        Story.runs(t1, [restarted ? "queued" : "starting", "queued"]),
        Story.when(Thread.move(t1, "moved")),
        Story.runs(t1, ["queued", "queued"]),
        showsWakes(t1, []),
      );
    },
  );

  it.effect("tells a parent once of a delegate that finished before the restart", () => {
    const { story, startsOnceAdmitted } = gatedStory("delegate-memory-restart");
    const parent = Thread.ref("delegate-memory-parent");
    const child = Thread.ref("delegate-memory-child");
    return story(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "delegate a review")),
      startsOnceAdmitted(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "child job", { as: child })),
      startsOnceAdmitted(child, /child job/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(Thread.queue(parent, "then write the summary")),
      Story.runs(parent, ["completed", "starting", "queued"]),

      restart,
      startsOnceAdmitted(parent, /^Delegated task/),
      Story.emit(Provider.turnCompleted(parent)),
      startsOnceAdmitted(parent, "then write the summary"),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed", "completed"]),
    );
  });

  it.effect("starts a wake though an earlier turn's background agent waits for an approval", () => {
    const { story, startsOnceAdmitted } = gatedStory("approval-memory-restart");
    const t1 = Thread.ref("approval-memory-restart");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "clean up in the background")),
      startsOnceAdmitted(t1, "clean up in the background"),
      Story.emit(Provider.approvalRequest(t1, { id: "background", background: true })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(wake(t1, "#1 merged", "server")),
      Story.runs(t1, ["completed", "starting"]),

      restart,
      startsOnceAdmitted(t1, /#1 merged/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  // Alone, it is worth its cost only until the prompt cache expires. A queued turn reads the whole
  // context anyway. A follower that ends with the restart is no reason to compact.
  it.effect.each(["nothing", "a wake", "output that died with its process", "stale news"] as const)(
    "compacts a thread after the restart only for a turn that follows: %s",
    (follower) => {
      const name = `compaction-${follower.replaceAll(" ", "-")}`;
      const { story, startsOnceAdmitted, admitted } = gatedStory(name);
      const t1 = Thread.ref(name);
      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        startsOnceAdmitted(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.watchPr(t1, 7)),
        Story.when(Thread.send(t1, "/compact", { createdBy: "agent", creationSource: "server" })),
        Story.advance("1 second"),
        follower === "nothing"
          ? []
          : follower === "stale news"
            ? [
                Story.when(Thread.watchRead(t1, 7, { headSha: "aaaaaaaaaa", failed: "#7 failed" })),
                Story.when(Thread.unwatchPr(t1, 7)),
              ]
            : [Story.when(wake(t1, "#1 merged", follower === "a wake" ? "server" : "provider"))],
        // A clean shutdown would have ended the provider's output already.
        follower === "output that died with its process" ? Story.reconcile("startup") : restart,
        ...(follower === "a wake"
          ? [
              admitted(t1),
              Story.call(Provider.compactThread, { threadId: t1, text: "/compact" }),
              Story.succeed(Provider.compactThread),
              Story.emit(Provider.turnRunning(t1)),
              Story.emit(Provider.turnCompleted(t1)),
              startsOnceAdmitted(t1, "#1 merged"),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["completed", "completed", "completed"]),
            ]
          : [
              Story.runs(t1, [
                "completed",
                "cancelled",
                ...(follower === "nothing" ? [] : (["cancelled"] as const)),
              ]),
            ]),
      );
    },
  );

  it.effect("replaces a wake whose output died with its process by a restart continuation", () => {
    const { story, startsOnceAdmitted } = gatedStory("buffered-memory-restart");
    const t1 = Thread.ref("buffered-memory-restart");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "run the build")),
      startsOnceAdmitted(t1, "run the build"),
      Story.emit(Provider.commandItem(t1, { id: "build", command: "make", status: "running" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(wake(t1, "build finished", "provider")),
      Story.runs(t1, ["completed", "starting"]),

      Story.reconcile("startup"),
      startsOnceAdmitted(t1, /make/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "cancelled", "completed"]),
    );
  });

  it.effect.each(["acknowledged", "disposed", "one of two acknowledged"] as const)(
    "starts no wake for a delegate's result the parent is done with: %s",
    (kind) => {
      const name = `result-${kind.replaceAll(" ", "-")}`;
      const { story, startsOnceAdmitted } = gatedStory(name);
      const parent = Thread.ref(`${name}-parent`);
      const seen = Thread.ref(`${name}-seen`);
      const open = Thread.ref(`${name}-open`);
      const partial = kind === "one of two acknowledged";
      const children = partial ? [seen, open] : [seen];
      return story(
        Story.when(Thread.create(parent)),
        Story.when(Thread.send(parent, "delegate")),
        startsOnceAdmitted(parent, "delegate"),
        ...children.flatMap((child, index) => [
          Story.when(Thread.delegate(parent, `job ${index}`, { as: child })),
          ...startsOnceAdmitted(child, /job/),
        ]),
        Story.emit(Provider.turnCompleted(parent)),
        // Results that arrive behind another turn share one wake.
        Story.when(wake(parent, "#1 merged", "server")),
        ...children.flatMap((child, index) => [
          Story.emit(Provider.assistantMessage(child, `RESULT_${index}`)),
          Story.emit(Provider.turnCompleted(child)),
        ]),
        startsOnceAdmitted(parent, "#1 merged"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.queue(parent, "then write the summary")),
        Story.runs(parent, ["completed", "completed", "starting", "queued"]),
        Story.when(
          kind === "disposed"
            ? Thread.disposeDelegated(parent, seen)
            : Thread.acknowledgeDelegated(parent, seen),
        ),

        restart,
        ...(partial
          ? [
              ...startsOnceAdmitted(parent, /^(?![^]*RESULT_0)[^]*RESULT_1/),
              Story.emit(Provider.turnCompleted(parent)),
            ]
          : []),
        startsOnceAdmitted(parent, "then write the summary"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, [
          "completed",
          "completed",
          partial ? "completed" : "cancelled",
          "completed",
        ]),
      );
    },
  );

  it.effect.each(["unwatched", "pushed to", "answered"] as const)(
    "drops a wake whose news is over, and starts the queue behind it: %s",
    (kind) => {
      const name = `over-${kind.replaceAll(" ", "-")}`;
      const { story, startsOnceAdmitted } = gatedStory(name);
      const t1 = Thread.ref(name);
      const child = Thread.ref(`${name}-child`);
      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        startsOnceAdmitted(t1, "first"),
        ...(kind === "answered"
          ? [
              Story.when(Thread.delegate(t1, "child job", { as: child })),
              startsOnceAdmitted(child, /child job/),
              Story.emit(Provider.turnCompleted(t1)),
              Story.emit(Provider.userInputRequest(child, { id: "which-one" })),
              // The restart cancels the question with the child's turn.
              Story.when(questionWake(t1, "which-one")),
            ]
          : [
              Story.when(Thread.watchPr(t1, 7)),
              Story.emit(Provider.turnCompleted(t1)),
              Story.when(
                Thread.watchRead(t1, 7, { headSha: "aaaaaaaaaa", failed: "#7 failed on aaaa" }),
              ),
            ]),
        Story.when(Thread.queue(t1, "then write the summary")),
        Story.runs(t1, ["completed", "starting", "queued"]),
        ...(kind === "unwatched"
          ? [Story.when(Thread.unwatchPr(t1, 7))]
          : kind === "pushed to"
            ? [Story.when(Thread.watchRead(t1, 7, { headSha: "bbbbbbbbbb" }))]
            : []),

        restart,
        startsOnceAdmitted(t1, "then write the summary"),
        Story.projection(t1, (p) => assert.equal(p.runs[1]?.status, "cancelled")),
        showsWakes(t1, []),
      );
    },
  );

  it.effect("keeps a wake queued through restarts until its provider's usage limit clears", () => {
    const { story, startsOnceAdmitted } = gatedStory("limit-memory-restart");
    const t1 = Thread.ref("limit-memory-restart");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      startsOnceAdmitted(t1, "first"),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "Usage limit reached",
          class: "usage_limit",
          code: "usage_limit",
          resetInMs: 60 * 60_000,
        }),
      ),
      Story.when(wake(t1, "#1 merged", "server")),
      Story.advance("1 second"),
      Story.when(Thread.queue(t1, "then write the summary")),
      Story.runs(t1, ["failed", "starting", "queued"]),

      showsWakes(t1, ["#1 merged"]),

      restart,
      Story.runs(t1, ["failed", "queued", "queued"]),
      showsWakes(t1, []),
      restart,
      Story.runs(t1, ["failed", "queued", "queued"]),

      Story.advance("61 minutes"),
      restart,
      startsOnceAdmitted(t1, "#1 merged"),
      showsWakes(t1, ["#1 merged"]),
      Story.emit(Provider.turnCompleted(t1)),
      startsOnceAdmitted(t1, "then write the summary"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed", "completed"]),
    );
  });

  // Only the user, or the limit worker, continues the turn it was written for.
  it.effect("starts no follow-up of a limited turn after the reset", () => {
    const { story, startsOnceAdmitted } = gatedStory("limit-follow-up");
    const t1 = Thread.ref("limit-follow-up");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "fix the bug")),
      startsOnceAdmitted(t1, "fix the bug"),
      Story.when(Thread.queue(t1, "commit and push")),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "Usage limit reached",
          class: "usage_limit",
          code: "usage_limit",
          resetInMs: 60 * 60_000,
        }),
      ),
      Story.advance("61 minutes"),
      restart,
      Story.runs(t1, ["failed", "queued"]),
    );
  });

  it.effect("starts a wake again though a limit without a reset time ended the turn before", () => {
    const { story, startsOnceAdmitted } = gatedStory("limit-unknown-reset");
    const t1 = Thread.ref("limit-unknown-reset");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      startsOnceAdmitted(t1, "first"),
      Story.emit(
        Provider.turnFailed(t1, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),
      Story.when(wake(t1, "#1 merged", "server")),
      restart,
      startsOnceAdmitted(t1, "#1 merged"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
    );
  });

  it.effect("starts the queue behind a wake whose output died with its process", () => {
    const { story, startsOnceAdmitted } = gatedStory("buffered-queue-restart");
    const t1 = Thread.ref("buffered-queue-restart");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      startsOnceAdmitted(t1, "first"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(wake(t1, "build finished", "provider")),
      Story.when(wake(t1, "#1 merged", "server")),
      Story.when(Thread.queue(t1, "then write the summary")),

      restart,
      startsOnceAdmitted(t1, "#1 merged"),
      Story.emit(Provider.turnCompleted(t1)),
      startsOnceAdmitted(t1, "then write the summary"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "cancelled", "completed", "completed"]),
    );
  });

  it.effect.each(["a watch's wake", "a delegate's result"] as const)(
    "stops starting %s that crashes the server every time",
    (kind) => {
      const name = `crash-loop-${kind.replaceAll(/[^a-z]+/g, "-")}`;
      const { story, startsOnceAdmitted } = gatedStory(name);
      const t1 = Thread.ref(name);
      const child = Thread.ref(`${name}-child`);
      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        startsOnceAdmitted(t1, "first"),
        ...(kind === "a watch's wake"
          ? [Story.emit(Provider.turnCompleted(t1)), Story.when(wake(t1, "RESULT", "server"))]
          : [
              Story.when(Thread.delegate(t1, "child job", { as: child })),
              ...startsOnceAdmitted(child, /child job/),
              Story.emit(Provider.turnCompleted(t1)),
              Story.emit(Provider.assistantMessage(child, "RESULT")),
              Story.emit(Provider.turnCompleted(child)),
            ]),
        Story.advance("1 second"),
        Story.when(Thread.queue(t1, "then write the summary")),
        ...[1, 2, 3, 4].flatMap(() => [
          ...startsOnceAdmitted(t1, /RESULT/).slice(0, 3),
          Story.advance("1 second"),
          Story.reconcile("startup", { abortInFlightCalls: true }),
        ]),
        startsOnceAdmitted(t1, "then write the summary"),
        Story.emit(Provider.turnCompleted(t1)),
        // Cancelling the result would only reserve a new wake for it.
        Story.runs(t1, [
          "completed",
          kind === "a watch's wake" ? "cancelled" : "queued:held",
          "completed",
        ]),
      );
    },
  );
});
