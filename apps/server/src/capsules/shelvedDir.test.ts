// oxlint-disable effecttsgo/node-builtin-import -- worlds and shelves are host directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";

import {
  asideWorldRoot,
  recoverShelving,
  shelvedCopyRoot,
  shelvingAsideDir,
  taskWorldHeld,
  taskWorldShelfDirFor,
} from "./shelvedDir.ts";

const setup = () => {
  const base = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-shelving-")),
  );
  const root = NodePath.join(base, "worlds", "fix-login");
  const write = (dir: string, content: string) => {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, "work.txt"), content);
  };
  const read = (dir: string) => NodeFS.readFileSync(NodePath.join(dir, "work.txt"), "utf8");
  const shelf = taskWorldShelfDirFor(base, "fix-login", root);
  return { base, root, aside: shelvingAsideDir(root), shelf, write, read };
};

it("puts a world back that a crash left aside before its capsule was published", () => {
  const { base, root, aside, shelf, write, read } = setup();
  expect(recoverShelving(base, root)).toBeUndefined();
  write(aside, "the world");
  expect(taskWorldHeld(base, root)).toBe(aside);
  NodeFS.mkdirSync(`${shelf}.packing`, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(`${shelf}.packing`, "capsule.json"), "{}");
  expect(asideWorldRoot(aside)).toBe(root);
  expect(recoverShelving(base, root)).toBeUndefined();
  expect(read(root)).toBe("the world");
  expect(NodeFS.existsSync(aside)).toBe(false);
});

it("keeps what appeared at the world's path beside the world", () => {
  const { base, root, aside, write, read } = setup();
  write(aside, "the world");
  write(root, "written meanwhile");
  const stray = recoverShelving(base, root);
  expect(read(root)).toBe("the world");
  expect(read(stray!)).toBe("written meanwhile");
});

it("never puts a copy back once its capsule is on the shelf, also after a turn emptied the shelf", () => {
  const { base, root, aside, shelf, write, read } = setup();
  write(aside, "the shelved copy");
  NodeFS.mkdirSync(shelf, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(shelf, "capsule.json"), "{}");
  expect(recoverShelving(base, root)).toBeUndefined();
  const [copy] = NodeFS.readdirSync(NodePath.dirname(root));
  expect(shelvedCopyRoot(NodePath.join(NodePath.dirname(root), copy!))).toBe(root);
  expect(read(NodePath.join(NodePath.dirname(root), copy!))).toBe("the shelved copy");
  expect(taskWorldHeld(base, root)).toBe(NodePath.join(shelf, "capsule.json"));
  // The turn unpacks the world, clears the shelf and works on.
  NodeFS.rmSync(shelf, { recursive: true });
  expect(taskWorldHeld(base, root)).toBeUndefined();
  write(root, "newer work");
  expect(recoverShelving(base, root)).toBeUndefined();
  expect(read(root)).toBe("newer work");
});
