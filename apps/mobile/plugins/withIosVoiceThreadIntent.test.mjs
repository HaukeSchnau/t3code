import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } = NodeFS;
const { createRequire } = NodeModule;
const { tmpdir } = NodeOS;
const { join } = NodePath;
const require = createRequire(import.meta.url);
const {
  addIntentSources,
  copySources,
  injectControlWidgetIntoIndex,
} = require("./withIosVoiceThreadIntent.cjs");
const expo = createRequire(require.resolve("expo/config-plugins"));
const xcode = createRequire(expo.resolve("@expo/config-plugins"))("xcode");

const index = `@main
struct ExportWidgets0: WidgetBundle {
  var body: some Widget {
    SubscriptionUsage()
    WidgetLiveActivity()
  }
}`;

it("fails visibly when expo-widgets changes the bundle template", () => {
  expect(() => injectControlWidgetIntoIndex(index.replace("ExportWidgets0", "Other"))).toThrow(
    /ExportWidgets0.body/,
  );
});

it.each([true, false])("wires each source once with widgets enabled = %s", (widgets) => {
  const root = mkdtempSync(join(tmpdir(), "voice-intent-"));
  try {
    const project = xcode.project(join(root, "project.pbxproj"));
    const targets = widgets ? ["T3Code", "ExpoWidgetsTarget"] : ["T3Code"];
    const objects = {
      PBXProject: { root: { targets: [{ value: "T3Code" }] }, root_comment: "Project object" },
      PBXNativeTarget: {},
      PBXGroup: {},
      PBXFileReference: {},
      PBXBuildFile: {},
      PBXSourcesBuildPhase: {},
    };
    project.hash = { project: { objects } };
    for (const name of targets) {
      mkdirSync(join(root, name));
      objects.PBXNativeTarget[name] = { name, buildPhases: [] };
      project.addPbxGroup([], name, name === "T3Code" ? undefined : name);
      project.addBuildPhase([], "PBXSourcesBuildPhase", "Sources", name);
    }
    const widgetIndex = join(root, "ExpoWidgetsTarget/index.swift");
    if (widgets) writeFileSync(widgetIndex, index);
    for (let pass = 0; pass < 2; pass++) {
      copySources({ platformProjectRoot: root, projectName: "T3Code" });
      addIntentSources(project, "T3Code");
    }
    for (const target of targets) {
      const expected = ["T3VoiceIntentCatalog.swift", "T3VoiceThreadIntents.swift"];
      if (target === "ExpoWidgetsTarget") expected.push("T3VoiceThreadControl.swift");
      expect(
        readdirSync(join(root, target))
          .filter((file) => file.startsWith("T3"))
          .sort(),
      ).toEqual(expected.toSorted());
      const files = project
        .pbxSourcesBuildPhaseObj(target)
        .files.map(({ value }) => objects.PBXBuildFile[value].fileRef);
      expect(project.pbxGroupByName(target).children.map(({ value }) => value)).toEqual(files);
      expect(files.map((ref) => objects.PBXFileReference[ref].path.replaceAll('"', ""))).toEqual(
        expected.map((file) => target + "/" + file),
      );
      for (const ref of files) expect(objects.PBXFileReference[ref].sourceTree).toBe("SOURCE_ROOT");
    }
    if (widgets) {
      const result = readFileSync(widgetIndex, "utf8");
      expect(result.match(/NewVoiceThreadControl\(\)/g)).toHaveLength(1);
      expect(result).toContain("SubscriptionUsage()");
      expect(result).toContain("WidgetLiveActivity()");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
