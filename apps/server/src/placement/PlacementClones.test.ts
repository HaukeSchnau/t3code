import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { evictClones, hideEarlierClones, makeCloneOffers } from "./PlacementClones.ts";

const DAY = 24 * 60 * 60 * 1000;
// Later than any clone the test makes, so their folders' own times are long past.
const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"));

interface Fixture {
  readonly projects: Ref.Ref<
    ReadonlyArray<{ id: string; workspaceRoot: string; archived: boolean }>
  >;
  /** Settled threads by project, each with the time it settled. */
  readonly threads: Ref.Ref<
    Record<string, ReadonlyArray<{ readonly at: number; readonly active?: boolean }>>
  >;
  readonly deleted: Ref.Ref<ReadonlyArray<string>>;
  readonly hidden: Ref.Ref<ReadonlyArray<string>>;
}

const shell = (project: { id: string; workspaceRoot: string; archived: boolean }) => ({
  id: ProjectId.make(project.id),
  workspaceRoot: project.workspaceRoot,
  archivedAt: project.archived ? "2026-11-01T00:00:00.000Z" : null,
  createdAt: "2026-11-01T00:00:00.000Z",
});

const layerFor = (fixture: Fixture) =>
  Layer.mergeAll(
    Layer.mock(ProjectService.ProjectService)({
      listShells: () =>
        Ref.get(fixture.projects).pipe(Effect.map((all) => all.map(shell) as never)),
      update: (input) =>
        Ref.update(fixture.hidden, (ids) => [...ids, input.projectId]).pipe(Effect.as({} as never)),
      delete: (input) =>
        Ref.get(fixture.threads).pipe(
          Effect.flatMap((threads) =>
            (threads[input.projectId] ?? []).length > 0
              ? Effect.fail(new ProjectService.ProjectNotEmptyError({ projectId: input.projectId }))
              : Ref.update(fixture.deleted, (ids) => [...ids, input.projectId]).pipe(
                  Effect.as({} as never),
                ),
          ),
        ),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getShellSnapshot: (options) =>
        Ref.get(fixture.threads).pipe(
          Effect.map(
            (threads) =>
              ({
                threads: (threads[options?.projectId ?? ""] ?? []).map((thread) => ({
                  archivedAt: null,
                  settledOverride: thread.active === true ? null : "settled",
                  activityRunStatus: null,
                  updatedAt: DateTime.makeUnsafe(thread.at),
                  settledAt: DateTime.makeUnsafe(thread.at),
                  latestRunCompletedAt: null,
                })),
                archivedThreads: [],
              }) as never,
          ),
        ),
    }),
    ProcessRunner.layer,
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-placement-clones-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const withClones = <A, E>(
  body: (fixture: Fixture) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) =>
  Effect.gen(function* () {
    const fixture: Fixture = {
      projects: yield* Ref.make<
        ReadonlyArray<{ id: string; workspaceRoot: string; archived: boolean }>
      >([]),
      threads: yield* Ref.make({}),
      deleted: yield* Ref.make<ReadonlyArray<string>>([]),
      hidden: yield* Ref.make<ReadonlyArray<string>>([]),
    };
    yield* TestClock.setTime(NOW);
    return yield* body(fixture).pipe(Effect.provide(layerFor(fixture)));
  });

const git = Effect.fn("test.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      command: "git",
      args: [
        "-C",
        cwd,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
    })
    .pipe(Effect.orDie);
  if (result.code !== 0) return yield* Effect.die(`git ${args[0]} failed: ${result.stderr}`);
});

/** A clone of a one-commit repository at `<placement>/repos/example.com/acme/<name>`. */
const makeClone = Effect.fn("test.makeClone")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const source = path.join(baseDir, "sources", name);
  yield* fs.makeDirectory(source, { recursive: true });
  yield* fs.writeFileString(path.join(source, ".gitignore"), "big.bin\n");
  yield* git(source, "init", "-q");
  yield* git(source, "add", ".gitignore");
  yield* git(source, "commit", "-qm", "init");
  const root = path.join(baseDir, "placement", "repos", "example.com", "acme", name);
  yield* fs.makeDirectory(path.dirname(root), { recursive: true });
  yield* git(path.dirname(root), "clone", "-q", source, name);
  return root;
});

/** Sets when the clone's folder last changed, which is when it counts as last used without threads. */
const lastChanged = (root: string, at: number) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => {
      const date = DateTime.toDateUtc(DateTime.makeUnsafe(at));
      return fs.utimes(root, date, date);
    }),
  );

const exists = (root: string) =>
  FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(root)));

it.effect("removes the least recently used hidden clones until the rest fit the budget", () =>
  withClones((fixture) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const oldest = yield* makeClone("oldest");
      const big = yield* makeClone("big");
      const newest = yield* makeClone("newest");
      // Ignored, so not work anyone could lose, but it takes the room.
      yield* fs.writeFile(path.join(big, "big.bin"), new Uint8Array(4 * 1024 * 1024));
      yield* lastChanged(oldest, NOW - 3 * DAY);
      yield* lastChanged(big, NOW - 2 * DAY);
      yield* lastChanged(newest, NOW - 1 * DAY);
      yield* Ref.set(fixture.projects, [
        { id: "oldest", workspaceRoot: oldest, archived: true },
        { id: "big", workspaceRoot: big, archived: true },
        { id: "newest", workspaceRoot: newest, archived: true },
      ]);
      yield* evictClones({
        budgetBytes: 2 * 1024 * 1024,
        exclusive: (effect) => effect,
        offers: yield* makeCloneOffers,
      });
      // The oldest goes first though it is small, then the big one, and then the rest fits.
      assert.isFalse(yield* exists(oldest));
      assert.isFalse(yield* exists(big));
      assert.isTrue(yield* exists(newest));
      assert.deepEqual(yield* Ref.get(fixture.deleted), ["oldest", "big"]);
    }),
  ),
);

it.effect("keeps clones a thread holds, that hold work no remote has, or that someone shows", () =>
  withClones((fixture) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const names = [
        "running",
        "recent",
        "committed",
        "changed",
        "flagged",
        "worktree",
        "shown",
        "offered",
        "idle",
      ];
      const roots = Object.fromEntries(
        yield* Effect.forEach(names, (name) =>
          makeClone(name).pipe(Effect.map((root) => [name, root] as const)),
        ),
      );
      yield* git(roots.committed!, "commit", "-q", "--allow-empty", "-m", "local");
      yield* fs.writeFileString(path.join(roots.changed!, "notes.md"), "draft");
      // Its own config hides untracked files from a plain git status.
      yield* git(roots.changed!, "config", "status.showUntrackedFiles", "no");
      // An edit git status skips.
      yield* fs.writeFileString(path.join(roots.flagged!, ".gitignore"), "edited\n");
      yield* git(roots.flagged!, "update-index", "--assume-unchanged", ".gitignore");
      yield* git(roots.worktree!, "worktree", "add", "-q", path.join(baseDir, "worktrees", "wt"));
      for (const root of Object.values(roots)) yield* lastChanged(root, NOW - 10 * DAY);
      yield* Ref.set(
        fixture.projects,
        names.map((name) => ({
          id: name,
          workspaceRoot: roots[name]!,
          archived: name !== "shown",
        })),
      );
      yield* Ref.set(fixture.threads, {
        running: [{ at: NOW - 2 * DAY, active: true }],
        recent: [{ at: NOW - 60 * 60 * 1000 }],
        idle: [{ at: NOW - 2 * DAY }],
      });
      const offers = yield* makeCloneOffers;
      // A peer was told this machine has the repository, and its launch is on the way.
      yield* offers.offer(roots.offered!);
      yield* evictClones({ budgetBytes: 0, exclusive: (effect) => effect, offers });
      for (const name of names) {
        assert.equal(yield* exists(roots[name]!), name !== "idle", name);
      }
      // Its threads stay readable, so its project stays for the next clone of it.
      assert.deepEqual(yield* Ref.get(fixture.deleted), []);
    }),
  ),
);

it.effect("hides the clones placement made before, once", () =>
  withClones((fixture) =>
    Effect.gen(function* () {
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const clone = path.join(baseDir, "placement", "repos", "example.com", "acme", "app");
      yield* Ref.set(fixture.projects, [
        { id: "clone", workspaceRoot: clone, archived: false },
        { id: "mine", workspaceRoot: "/home/u/app", archived: false },
      ]);
      yield* hideEarlierClones();
      assert.deepEqual(yield* Ref.get(fixture.hidden), ["clone"]);
      // Shown again by its user, it stays shown.
      yield* hideEarlierClones();
      assert.deepEqual(yield* Ref.get(fixture.hidden), ["clone"]);
    }),
  ),
);

it.effect(
  "offers no clone while the sweep removes it, and keeps an offered one for its launch",
  () =>
    Effect.gen(function* () {
      const offers = yield* makeCloneOffers;
      assert.deepEqual(yield* offers.unlessOffered(["/c"], offers.offer("/c")), Option.some(false));
      assert.isTrue(yield* offers.offer("/c"));
      assert.isTrue(Option.isNone(yield* offers.unlessOffered(["/c"], Effect.void)));
      yield* TestClock.adjust("1 hour");
      assert.isTrue(Option.isSome(yield* offers.unlessOffered(["/c"], Effect.void)));
    }),
);
