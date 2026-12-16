// oxlint-disable effecttsgo/node-builtin-import -- filesystem boundary integration fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  assertSeparateProjectDriver,
  executionLauncherForCwd,
  projectScratchDirectory,
  resolveSeparateProjectProvider,
  separateProjectPolicy,
} from "./ProjectExecution.ts";
import {
  isSeparateProject,
  projectHostPath,
  assertSeparateProjectRootUnchanged,
  rootsWithPrivateState,
} from "./SeparateProjectRegistry.ts";

const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Number,
      root: Schema.String,
      home: Schema.optional(Schema.String),
      network: Schema.optional(Schema.Struct({ address: Schema.String })),
      projectId: Schema.optional(Schema.String),
      workspace: Schema.optional(Schema.Struct({ visibleRoot: Schema.String })),
    }),
  ),
);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true });
});

it.effect(
  "recognizes project descendants, rejects symlink escapes, and refuses an implicit move",
  () =>
    Effect.gen(function* () {
      const base = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-project-registry-")),
      );
      roots.push(base);
      const root = NodePath.join(base, "project");
      const state = NodePath.join(base, "state");
      const sibling = NodePath.join(base, "sibling");
      for (const directory of [
        root,
        sibling,
        NodePath.join(state, "projects"),
        NodePath.join(root, "src"),
      ])
        NodeFS.mkdirSync(directory, { recursive: true });
      NodeFS.symlinkSync(sibling, NodePath.join(root, "escape"));
      const id = NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);
      NodeFS.writeFileSync(
        NodePath.join(state, "projects", `${id}.json`),
        yield* encodeRegistration({
          version: 1,
          root,
          home: "/home/agent",
          projectId: "project-1",
        }),
      );
      const attachments = "/home/agent/custom/userdata/attachments";
      const translate = (file: string) =>
        Effect.promise(() => projectHostPath(root, file, state, attachments));
      expect(yield* translate(attachments + "/a.txt")).toBe(attachments + "/a.txt");
      expect(yield* translate(attachments + "-other/a.txt")).toBe(
        NodePath.join(state, "environments", id, "home/custom/userdata/attachments-other/a.txt"),
      );
      expect(
        yield* Effect.promise(() => isSeparateProject(NodePath.join(root, "src"), state)),
      ).toBe(true);
      expect(
        yield* Effect.promise(() => isSeparateProject(NodePath.join(root, "escape"), state)),
      ).toBe(false);
      yield* Effect.promise(() =>
        expect(assertSeparateProjectRootUnchanged("project-1", sibling, state)).rejects.toThrow(
          "cannot be moved",
        ),
      );
      yield* Effect.promise(() => assertSeparateProjectRootUnchanged("project-1", root, state));
      const missingLauncher = yield* Effect.result(
        executionLauncherForCwd(root, { AGENT_EXEC_STATE: state }),
      );
      expect(missingLauncher._tag).toBe("Failure");
      expect(
        yield* executionLauncherForCwd(root, {
          AGENT_EXEC_STATE: state,
          T3CODE_EXECUTION_LAUNCHER: "/bin/agent-exec",
        }),
      ).toBe("/bin/agent-exec");
    }),
);

it.effect("launches registered providers on the host while they address the agent's view", () =>
  Effect.gen(function* () {
    const base = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-project-provider-")),
    );
    roots.push(base);
    const root = NodePath.join(base, "project");
    const state = NodePath.join(base, "state");
    const cwd = NodePath.join(root, "src");
    for (const directory of [cwd, NodePath.join(state, "projects")])
      NodeFS.mkdirSync(directory, { recursive: true });
    const id = NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);
    NodeFS.writeFileSync(
      NodePath.join(state, "projects", `${id}.json`),
      yield* encodeRegistration({
        version: 1,
        root,
        workspace: { visibleRoot: "/home/agent/project" },
      }),
    );
    const environment = { AGENT_EXEC_STATE: state, T3CODE_EXECUTION_LAUNCHER: "/bin/agent-exec" };

    const project = yield* resolveSeparateProjectProvider(cwd, environment);
    expect(project).toMatchObject({
      launcher: "/bin/agent-exec",
      hostCwd: cwd,
      cwd: "/home/agent/project/src",
    });
    expect(project?.endpoint("http://127.0.0.1:4000/mcp")).toBe("http://10.0.2.2:4000/mcp");
    const policy = { runtimeMode: "full-access", cwd };
    expect(separateProjectPolicy(project, policy)).toEqual({
      ...policy,
      cwd: "/home/agent/project/src",
    });
    const unrelated = { cwd: base };
    expect(separateProjectPolicy(project, unrelated)).toBe(unrelated);
    // A helper run's working directory is in the environment's /tmp, which it sees at this path.
    const scratch = NodePath.join(state, "environments", id, "tmp");
    const helperDirectory = yield* projectScratchDirectory(cwd, environment, "t3-helper-").pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
    expect(NodePath.dirname(helperDirectory.cwd)).toBe(scratch);
    expect(helperDirectory.project?.hostCwd).toBe(cwd);
    const registration = NodePath.join(state, "projects", `${id}.json`);
    NodeFS.writeFileSync(
      registration,
      yield* encodeRegistration({
        version: 1,
        root,
        workspace: { visibleRoot: "/home/agent/project" },
        network: { address: "127.64.1.2" },
      }),
    );
    expect(yield* Effect.promise(() => project!.listenerAddress())).toBe("127.64.1.2");
    expect(project?.scratch).toBe(scratch);
    expect(yield* resolveSeparateProjectProvider(base, environment)).toBeUndefined();
    expect(yield* resolveSeparateProjectProvider(null, environment)).toBeUndefined();
    const missingLauncher = yield* Effect.result(
      resolveSeparateProjectProvider(cwd, { AGENT_EXEC_STATE: state }),
    );
    expect(missingLauncher._tag).toBe("Failure");

    yield* assertSeparateProjectDriver("codex", cwd, environment);
    yield* assertSeparateProjectDriver("claudeAgent", cwd, environment);
    yield* assertSeparateProjectDriver("antigravity", cwd, environment);
    yield* assertSeparateProjectDriver("opencode", base, environment);
    const rejected = yield* Effect.flip(assertSeparateProjectDriver("opencode", cwd, environment));
    expect(rejected.reason.description).toContain("only supports Codex, Claude and Antigravity");
    NodeFS.unlinkSync(registration);
    expect(yield* Effect.promise(() => project!.listenerAddress())).toBeUndefined();
    expect(helperDirectory.project?.launcher).toBe("/bin/agent-exec");
  }),
);

it("finds the roots agent-exec keeps private state for, a failed removal's included", () => {
  const base = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-project-state-")),
  );
  roots.push(base);
  const id = (root: string) =>
    NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);
  const world = NodePath.join(base, "worlds", "w");
  const kept = NodePath.join(world, "kept");
  const removing = NodePath.join(world, "removing");
  const gone = NodePath.join(world, "gone");
  NodeFS.mkdirSync(world, { recursive: true });
  const environments = NodePath.join(base, "state", "environments");
  NodeFS.mkdirSync(NodePath.join(environments, id(kept)), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(environments, `.removed-${id(removing)}-0a1b2c3d`));

  expect(rootsWithPrivateState([kept, removing, gone], NodePath.join(base, "state"))).toEqual(
    new Set([kept, removing]),
  );
  expect(rootsWithPrivateState([kept], NodePath.join(base, "missing"))).toEqual(new Set());
});
