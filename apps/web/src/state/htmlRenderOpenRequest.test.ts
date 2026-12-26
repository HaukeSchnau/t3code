import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import {
  registerHtmlRenderFrame,
  registerHtmlRenderOpener,
  requestHtmlRenderVersion,
} from "./htmlRenderOpenRequest";

const page = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  renderId: "render",
};

it("opens the frame registered when a waiting request runs", async () => {
  const version = { ...page, attachmentId: "render" };
  requestHtmlRenderVersion(version, true);
  const unmounted = vi.fn();
  const remounted = vi.fn();
  registerHtmlRenderOpener(version, unmounted)();
  const unregister = registerHtmlRenderOpener(version, remounted);
  await Promise.resolve();
  expect(unmounted).not.toHaveBeenCalled();
  expect(remounted).toHaveBeenCalledOnce();
  unregister();
});

it("opens the version a request names, never the one the frame showed", async () => {
  // S60: the frame shows v1; the ask's line opens v2, which its ask recorded.
  const show = vi.fn();
  const openV1 = vi.fn();
  const openV2 = vi.fn();
  const unregisterFrame = registerHtmlRenderFrame(page, show);
  const unregisterV1 = registerHtmlRenderOpener({ ...page, attachmentId: "v1" }, openV1);
  requestHtmlRenderVersion({ ...page, attachmentId: "v2" }, true);
  expect(show).toHaveBeenCalledWith("v2");
  expect(openV1).not.toHaveBeenCalled();
  // The frame switched to v2, whose version frame registers and opens.
  const unregisterV2 = registerHtmlRenderOpener({ ...page, attachmentId: "v2" }, openV2);
  await Promise.resolve();
  expect(openV2).toHaveBeenCalledOnce();
  expect(openV1).not.toHaveBeenCalled();
  unregisterV2();
  unregisterV1();
  unregisterFrame();
});

it("shows a requested version once its frame mounts", () => {
  requestHtmlRenderVersion({ ...page, attachmentId: "v2" }, false);
  const show = vi.fn();
  const unregister = registerHtmlRenderFrame(page, show);
  expect(show).toHaveBeenCalledWith("v2");
  unregister();
});
