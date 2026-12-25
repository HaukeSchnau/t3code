// oxlint-disable effecttsgo/node-builtin-import -- verifies native task caching in isolated subprocesses.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { readRunSummary } from "./cached-tests.ts";

describe("cachedTestTasks", () => {
  const root = NodePath.resolve(import.meta.dirname, "../..");
  let directory = "";
  let runId = 0;
  const run = async (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) => {
    runId += 1;
    const requestFile = NodePath.join(directory, "request.json");
    await NodeFSP.writeFile(
      requestFile,
      JSON.stringify({ run: String(runId), files, groupSize: 1, uncached }),
    );
    return new Promise<number | null>((resolve, reject) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
        {
          cwd: directory,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            VP_REMOTE_CACHE: "off",
            T3_CACHED_TESTS_FILE: requestFile,
            VITE_CACHE_PATH: NodePath.join(directory, "cache"),
            PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
          },
          stdio: "ignore",
        },
      );
      child.once("error", reject);
      child.once("close", resolve);
    });
  };
  const cacheHits = () =>
    readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
      (task) => task.result.CacheHit,
    ).length;
  const write = (file: string, contents: string) =>
    NodeFSP.writeFile(NodePath.join(directory, file), contents);

  // Every run starts Vite+ and up to two Vitest processes, so the tests share one filled cache.
  beforeAll(async () => {
    directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
    await NodeFSP.symlink(
      NodePath.join(root, "node_modules/vite-plus"),
      NodePath.join(directory, "node_modules/vite-plus"),
      "dir",
    );
    await write("package.json", '{"type":"module"}');
    await write(
      "vite.config.ts",
      `import {cachedTestInclude, cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS_FILE, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};`,
    );
    await write(
      "a.test.ts",
      'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
    );
    await write(
      "b.test.ts",
      'import {test,expect} from "vite-plus/test"; test("independent",()=>expect(1).toBe(1));',
    );
    await write("fixture.txt", "hello");
    await NodeFSP.mkdir(NodePath.join(directory, "other"));
    expect(await run()).toBe(0);
  });
  afterAll(() => NodeFSP.rm(directory, { recursive: true, force: true }));

  it("reuses individual results across unrelated files and other selections", async () => {
    await write("other/unrelated.ts", "export {};");
    expect(await run()).toBe(0);
    expect(cacheHits()).toBe(2);
    expect(await run(["b.test.ts"])).toBe(0);
    expect(cacheHits()).toBe(1);
    expect(await run()).toBe(0);
    expect(cacheHits()).toBe(2);
  });

  it("reruns a test whose file on disk changed, and never caches a failure", async () => {
    await write("fixture.txt", "hello changed");
    expect(await run()).toBe(0);
    expect(cacheHits()).toBe(1);
    await write("fixture.txt", "broken");
    expect(await run()).toBe(1);
    expect(await run()).toBe(1);
    expect(cacheHits()).toBe(1);
  });

  it("always runs a test named uncached, in a list longer than one environment string", async () => {
    const uncached = [
      "b.test.ts",
      ...Array.from({ length: 2_000 }, (_, index) => `${"long/".repeat(16)}${index}.test.ts`),
    ];
    await write("fixture.txt", "hello again");
    await write(
      "b.test.ts",
      'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
    );
    expect(await run(undefined, uncached)).toBe(0);
    await NodeFSP.unlink(NodePath.join(directory, "report.json"));
    expect(await run(undefined, uncached)).toBe(0);
    expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
  });
});
