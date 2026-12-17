"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { withAppDelegate, withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const widgetTarget = "ExpoWidgetsTarget";
const appFiles = ["T3VoiceIntentCatalog.swift", "T3VoiceThreadIntents.swift"];
const widgetFiles = [...appFiles, "T3VoiceThreadControl.swift"];

function injectControlWidgetIntoIndex(source) {
  const body = /struct ExportWidgets0:\s*WidgetBundle\s*\{\s*var body:\s*some Widget\s*\{/;
  if (!body.test(source))
    throw new Error("Could not find ExportWidgets0.body in ExpoWidgetsTarget/index.swift");
  if (source.includes("NewVoiceThreadControl()")) return source;
  return source.replace(body, "$&\n    if #available(iOS 18.0, *) { NewVoiceThreadControl() }");
}

function copySources({ platformProjectRoot, projectName }) {
  function copy(target, files) {
    for (const file of files) {
      fs.copyFileSync(
        path.join(__dirname, "../targets/intents", file),
        path.join(platformProjectRoot, target, file),
      );
    }
  }
  copy(projectName, appFiles);
  const index = path.join(platformProjectRoot, widgetTarget, "index.swift");
  if (!fs.existsSync(index)) return;
  copy(widgetTarget, widgetFiles);
  fs.writeFileSync(index, injectControlWidgetIntoIndex(fs.readFileSync(index, "utf8")));
}

function addIntentSources(project, projectName) {
  function add(target, folder, files) {
    const group =
      project.findPBXGroupKey({ name: folder }) ?? project.findPBXGroupKey({ path: folder });
    if (!group) throw new Error("Missing Xcode group for " + folder);
    for (const file of files) {
      // xcode deduplicates paths across all groups, even when both targets have a copy.
      project.addSourceFile(folder + "/" + file, { target, sourceTree: "SOURCE_ROOT" }, group);
    }
  }
  add(project.getFirstTarget().uuid, projectName, appFiles);
  const extension = project.findTargetKey(widgetTarget);
  if (extension) add(extension, widgetTarget, widgetFiles);
}

module.exports = function withIosVoiceThreadIntent(config) {
  config = withDangerousMod(config, [
    "ios",
    (cfg) => {
      copySources(cfg.modRequest);
      return cfg;
    },
  ]);
  config = withAppDelegate(config, (cfg) => {
    const install = "T3VoiceAppShortcuts.observeCatalog()";
    const launch = /return super\.application\(\w+, didFinishLaunchingWithOptions: \w+\)/;
    const source = cfg.modResults.contents;
    if (source.includes(install)) return cfg;
    if (!launch.test(source))
      throw new Error("Could not install voice shortcut updates in AppDelegate.swift");
    cfg.modResults.contents = source.replace(launch, install + "\n    $&");
    return cfg;
  });
  return withXcodeProject(config, (cfg) => {
    addIntentSources(cfg.modResults, cfg.modRequest.projectName);
    return cfg;
  });
};
module.exports.injectControlWidgetIntoIndex = injectControlWidgetIntoIndex;
module.exports.addIntentSources = addIntentSources;
module.exports.copySources = copySources;
