// oxlint-disable effecttsgo/node-builtin-import -- the cgroup fixture lives in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  parseDarwinMemoryPressureLevel,
  parseMemoryPressure,
  parseSwap,
  readAgentSlice,
  readThreadSlices,
} from "./HostPressure.ts";

describe("parseMemoryPressure", () => {
  it("reads the some line's avg10 and avg60", () => {
    // srv-2 on 2026-11-16, while systemd-oomd killed agents.
    expect(
      parseMemoryPressure(
        "some avg10=91.62 avg60=78.04 avg300=55.10 total=912345678\n" +
          "full avg10=88.20 avg60=70.31 avg300=49.97 total=812345678\n",
      ),
    ).toEqual({ someAvg10: 91.62, someAvg60: 78.04 });
  });

  it("is absent without PSI", () => {
    expect(parseMemoryPressure("")).toBeUndefined();
    expect(parseMemoryPressure("full avg10=1.00 avg60=1.00 avg300=0.00 total=1\n")).toBeUndefined();
  });
});

describe("parseSwap", () => {
  it("reads swap in bytes, and keeps a swapless host's zero", () => {
    const meminfo = (total: number, free: number) =>
      `MemTotal:       32788240 kB\nMemAvailable:   11957064 kB\n` +
      `SwapTotal:      ${total} kB\nSwapFree:       ${free} kB\n`;
    expect(parseSwap(meminfo(16393724, 10471112))).toEqual({
      swapTotalBytes: 16393724 * 1024,
      swapFreeBytes: 10471112 * 1024,
    });
    expect(parseSwap(meminfo(0, 0))).toEqual({ swapTotalBytes: 0, swapFreeBytes: 0 });
    expect(parseSwap("MemTotal:       32788240 kB\n")).toEqual({});
  });
});

describe("parseDarwinMemoryPressureLevel", () => {
  it("maps the kernel's levels and nothing else", () => {
    expect(["1\n", "2\n", "4\n", "", "3"].map(parseDarwinMemoryPressureLevel)).toEqual([
      "normal",
      "warning",
      "critical",
      undefined,
      undefined,
    ]);
  });
});

describe("readAgentSlice", () => {
  const withSlice = (files: Record<string, string>, scopes: ReadonlyArray<string>) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-slice-"));
    for (const [file, content] of Object.entries(files)) {
      NodeFS.writeFileSync(NodePath.join(root, file), content);
    }
    for (const scope of scopes) NodeFS.mkdirSync(NodePath.join(root, scope), { recursive: true });
    return root;
  };

  it.effect("reads how long the agents wait for CPU, which CI in other slices barely adds to", () =>
    Effect.gen(function* () {
      // srv-2 on 4 Dec: load 28.7 on 12 CPUs from Calder CI, while agents waited 2.5% of the time.
      const root = withSlice(
        {
          "memory.current": "1073741824\n",
          "cpu.pressure":
            "some avg10=2.43 avg60=2.57 avg300=6.94 total=47483396632\n" +
            "full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
        },
        [],
      );
      expect((yield* readAgentSlice(root))?.cpuPressure).toEqual({
        someAvg10: 2.43,
        someAvg60: 2.57,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts agent scopes in the slice and its per-server slices", () =>
    Effect.gen(function* () {
      const limits = { "memory.max": "29280190464\n", "memory.swap.max": "max\n" };
      const root = withSlice({ "memory.current": "12530712576\n", ...limits }, [
        "t3code-claude-8236af65.scope",
        "app-t3code-agents-7726cddc2d66.slice/t3code-codex-5f367bdd.scope",
        "app-t3code-agents-7726cddc2d66.slice/t3code-claude-e396511f.scope",
        "app-t3code-agents-7726cddc2d66.slice/t3code-claude-e396511f-tool-4194304-r12345678.scope",
        "app-t3code-agents-7726cddc2d66.slice/t3code-terminal-0a1b2c3d.scope",
        "app-t3code-agents-cb94db26343b.slice/t3code-watch-0a1b2c3d.scope",
        "app-t3code-agents-cb94db26343b.slice/t3code-preview-browser-0a1b2c3d.scope",
        "app-t3code-agents-cb94db26343b.slice/t3code-codex-75242413.scope",
      ]);
      const holds = (scope: string, swapMax: string) => {
        NodeFS.writeFileSync(NodePath.join(root, scope, "memory.swap.max"), `${swapMax}\n`);
        NodeFS.writeFileSync(NodePath.join(root, scope, "memory.stat"), "anon 300\nfile 500\n");
      };
      holds("t3code-claude-8236af65.scope", "max");
      holds("app-t3code-agents-7726cddc2d66.slice/t3code-codex-5f367bdd.scope", "max");
      // A capped session may not swap.
      holds("app-t3code-agents-cb94db26343b.slice/t3code-codex-75242413.scope", "0");
      expect(yield* readAgentSlice(root)).toEqual({
        running: 4,
        memoryCurrentBytes: 12530712576,
        memoryMaxBytes: 29280190464,
        swappableBytes: 600,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads what each thread's own slice holds and held, and nothing else", () =>
    Effect.gen(function* () {
      const thread = `app-t3code-agents-t${"a".repeat(20)}.slice`;
      const server = "app-t3code-agents-7726cddc2d66.slice";
      const root = withSlice({ "memory.current": "1000\n" }, [thread, server]);
      for (const slice of [thread, server]) {
        NodeFS.writeFileSync(NodePath.join(root, slice, "memory.current"), "300\n");
        NodeFS.writeFileSync(NodePath.join(root, slice, "memory.peak"), "700\n");
      }
      expect(yield* readThreadSlices(root)).toEqual([
        { key: "a".repeat(20), currentBytes: 300, peakBytes: 700 },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a typical thread's peak from the threads' own slices", () =>
    Effect.gen(function* () {
      const threads = ["0", "1", "2", "3", "4"].map(
        (digit) => `app-t3code-agents-t${digit.repeat(20)}.slice`,
      );
      const root = withSlice({ "memory.current": "1000\n" }, [
        ...threads,
        `${threads[0]}/t3code-claude-8236af65.scope`,
      ]);
      // Peaks of 1 to 5 GiB; the server's own slice has a peak too, which is no thread's.
      threads.forEach((thread, index) =>
        NodeFS.writeFileSync(
          NodePath.join(root, thread, "memory.peak"),
          `${(index + 1) * 2 ** 30}\n`,
        ),
      );
      NodeFS.mkdirSync(NodePath.join(root, "app-t3code-agents-7726cddc2d66.slice"));
      NodeFS.writeFileSync(
        NodePath.join(root, "app-t3code-agents-7726cddc2d66.slice/memory.peak"),
        `${64 * 2 ** 30}\n`,
      );
      expect(yield* readAgentSlice(root)).toEqual({
        running: 1,
        memoryCurrentBytes: 1000,
        threadPeakBytes: 4 * 2 ** 30,
      });
      // With two threads, the heavier one sets the budget.
      for (const thread of threads.slice(1, 4))
        NodeFS.rmSync(NodePath.join(root, thread), { recursive: true });
      expect((yield* readAgentSlice(root))?.threadPeakBytes).toBe(5 * 2 ** 30);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports the budget above the slice that leaves agents the least room", () =>
    Effect.gen(function* () {
      const GiB = 1024 ** 3;
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-budget-"));
      const write = (dir: string, files: Record<string, string>) => {
        NodeFS.mkdirSync(NodePath.join(root, dir), { recursive: true });
        for (const [file, content] of Object.entries(files)) {
          NodeFS.writeFileSync(NodePath.join(root, dir, file), content);
        }
      };
      // fleet hosts budget everything their users run on user.slice; T3's own slice is unlimited.
      write("user.slice", {
        "memory.max": `${5 * GiB}\n`,
        "memory.current": `${4.75 * GiB}\n`,
        "memory.stat": `anon ${3 * GiB}\ninactive_file ${GiB / 4}\n`,
        "memory.swap.max": "max\n",
      });
      write("user.slice/user-1000.slice", {
        "memory.max": `${12 * GiB}\n`,
        "memory.current": `${4.75 * GiB}\n`,
        "memory.swap.max": "max\n",
      });
      write("user.slice/user-1000.slice/user@1000.service", { "memory.swap.max": "max\n" });
      const agents =
        "user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code-agents.slice";
      write(agents, {
        "memory.current": `${2 * GiB}\n`,
        "memory.max": "max\n",
        "memory.swap.max": "max\n",
      });
      // A slice above may limit what its scopes swap, as tower's app-t3code.slice does.
      write(`${agents}/t3code-claude-8236af65.scope`, {
        "memory.swap.max": "max\n",
        "memory.stat": `anon ${2 * GiB}\n`,
      });
      write("user.slice/user-1000.slice/user@1000.service/app.slice", {
        "memory.swap.max": `${1.25 * GiB}\n`,
        "memory.swap.current": `${GiB}\n`,
      });
      expect(yield* readAgentSlice(NodePath.join(root, agents), root)).toEqual({
        running: 1,
        memoryCurrentBytes: 2 * GiB,
        swappableBytes: 0.25 * GiB,
        budget: { usedBytes: 4.5 * GiB, limitBytes: 5 * GiB },
      });
      // A limit or use nobody can read is no room.
      for (const file of ["memory.swap.current", "memory.swap.max"]) {
        NodeFS.rmSync(NodePath.join(root, NodePath.dirname(agents), file));
        const slice = yield* readAgentSlice(NodePath.join(root, agents), root);
        expect(slice).not.toHaveProperty("swappableBytes");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves out an unlimited slice's max, and a slice it cannot read", () =>
    Effect.gen(function* () {
      const unlimited = withSlice({ "memory.current": "4096\n", "memory.max": "max\n" }, []);
      expect(yield* readAgentSlice(unlimited)).toEqual({ running: 0, memoryCurrentBytes: 4096 });
      expect(yield* readAgentSlice(NodePath.join(unlimited, "missing"))).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
