// oxlint-disable effecttsgo/node-builtin-import -- exercises the host namespace registry with real temporary files.
import { it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { projectHostPath, projectProviderView } from "./SeparateProjectRegistry.ts";

const publicationFixture = vi.hoisted(() => ({ root: "" }));

// The CI account cannot traverse the real publication directory. Keep realpath's
// symlink checks, but route the public mount to this test's temporary directory.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    realpath: (...args: Parameters<typeof actual.realpath>) => {
      const [path, options] = args;
      const prefix = "/srv/agent-share/";
      const target =
        publicationFixture.root && typeof path === "string" && `${path}/`.startsWith(prefix)
          ? `${publicationFixture.root}/${path.slice(prefix.length)}`
          : path;
      return actual.realpath(target, options);
    },
  };
});

it("resolves identical project and scratch paths by workspace, including legacy image paths", async () => {
  const temporary = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "isolated-paths-"));
  const base = await NodeFSP.realpath(temporary);
  const state = NodePath.join(base, "state");
  publicationFixture.root = NodePath.join(base, "published");
  try {
    await NodeFSP.mkdir(NodePath.join(state, "projects"), { recursive: true });
    const roots = [NodePath.join(base, "a"), NodePath.join(base, "b")];
    const visibleHome = "/home/setup-test-user";
    const visibleRoot = NodePath.join(visibleHome, "project");
    for (const [index, root] of roots.entries()) {
      await NodeFSP.mkdir(root);
      const id = NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 20);
      await NodeFSP.writeFile(
        NodePath.join(state, "projects", `${id}.json`),
        JSON.stringify({
          root,
          home: visibleHome,
          workspace: { visibleRoot },
        }),
      );
      // The host's share is every thread's, at the same path.
      const shared = NodePath.join(publicationFixture.root, "image.png");
      await NodeFSP.mkdir(publicationFixture.root, { recursive: true });
      await NodeFSP.writeFile(shared, "shared");
      NodeAssert.equal(await projectHostPath(root, "/srv/agent-share/image.png", state), shared);
      const scratch = NodePath.join(state, "environments", id, "tmp");
      await NodeFSP.mkdir(scratch, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, "image.png"), `project-${index}`);
      await NodeFSP.writeFile(NodePath.join(scratch, "image.png"), `scratch-${index}`);
      NodeAssert.equal(
        await NodeFSP.readFile(
          await projectHostPath(root, NodePath.join(visibleRoot, "image.png"), state),
          "utf8",
        ),
        `project-${index}`,
      );
      NodeAssert.equal(
        await NodeFSP.readFile(await projectHostPath(root, "/tmp/image.png", state), "utf8"),
        `scratch-${index}`,
      );
      NodeAssert.equal(
        (await projectProviderView(NodePath.join(root, "src"), state))?.cwd,
        NodePath.join(visibleRoot, "src"),
      );
      NodeAssert.equal(
        (await projectProviderView(root, state))?.endpoint("http://127.0.0.1:4000/mcp"),
        "http://10.0.2.2:4000/mcp",
      );
      const alias = NodePath.join(base, `alias-${index}`);
      await NodeFSP.symlink(root, alias);
      NodeAssert.equal((await projectProviderView(alias, state))?.cwd, visibleRoot);
      // A home file is the thread's own copy where it wrote one, and the host's otherwise.
      const ownHomeFile = NodePath.join(state, "environments", id, "home", ".cache", "probe");
      await NodeFSP.mkdir(NodePath.dirname(ownHomeFile), { recursive: true });
      await NodeFSP.writeFile(ownHomeFile, `home-${index}`);
      NodeAssert.equal(
        await NodeFSP.readFile(
          await projectHostPath(root, NodePath.join(visibleHome, ".cache", "probe"), state),
          "utf8",
        ),
        `home-${index}`,
      );
      NodeAssert.equal(
        await projectHostPath(root, NodePath.join(visibleHome, ".config", "host-only"), state),
        NodePath.join(visibleHome, ".config", "host-only"),
      );
      // A file the thread deleted is gone for it, though the host still has it.
      const whiteout = NodePath.join(state, "environments", id, "home", ".unionfs", ".config");
      await NodeFSP.mkdir(NodePath.join(whiteout, "gone_HIDDEN~"), { recursive: true });
      NodeAssert.equal(
        await projectHostPath(root, NodePath.join(visibleHome, ".config", "gone"), state),
        NodePath.join(state, "environments", id, "home", ".config", "gone"),
      );
      await NodeAssert.rejects(projectHostPath(root, "/etc/unmapped.png", state));
    }
    const first = roots[0]!;
    await NodeFSP.symlink(roots[1]!, NodePath.join(first, "sibling"));
    await NodeAssert.rejects(
      projectHostPath(first, NodePath.join(visibleRoot, "sibling/image.png"), state),
    );
    const legacyId = NodeCrypto.createHash("sha256").update(first).digest("hex").slice(0, 20);
    await NodeFSP.writeFile(
      NodePath.join(state, "projects", `${legacyId}.json`),
      JSON.stringify({ root: first }),
    );
    NodeAssert.equal(
      await NodeFSP.readFile(await projectHostPath(first, "/tmp/image.png", state), "utf8"),
      "scratch-0",
    );
    const legacy = await projectProviderView(first, state);
    NodeAssert.equal(legacy?.cwd, first);
    NodeAssert.equal(legacy?.endpoint("http://localhost:4000/mcp"), "http://localhost:4000/mcp");
    NodeAssert.equal(await projectProviderView(base, state), undefined);
    NodeAssert.equal(await projectHostPath(base, "/tmp/host.png", state), "/tmp/host.png");
  } finally {
    publicationFixture.root = "";
    await NodeFSP.rm(temporary, { recursive: true, force: true });
  }
});
