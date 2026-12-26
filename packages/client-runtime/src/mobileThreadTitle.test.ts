import { expect, it } from "vite-plus/test";

import { iosThreadMenuTitle } from "./mobileThreadTitle.ts";

const IPHONE = 402;
const title = "Phone gets updates again";
const subtitle = "phone · dev-hauke · a long branch name";
const shown = (text: string) => text.split("\n")[0];

it("cuts a thread's title and subtitle to what the bar has room for beside its buttons", () => {
  expect(iosThreadMenuTitle("Release", "phone", IPHONE, 1)).toEqual({
    title: "Release",
    subtitle: "phone",
  });
  const one = iosThreadMenuTitle(title, subtitle, IPHONE, 1);
  const three = iosThreadMenuTitle(title, subtitle, IPHONE, 3);
  expect(shown(one.title)).toBe("Phone gets updates…");
  expect(shown(three.title)!.length).toBeLessThan(shown(one.title)!.length);
  // UIKit shows the first line and reads the rest to VoiceOver.
  expect(one.title.replace("…\n", "")).toBe(title);
});

it("leaves less of the subtitle at a larger text size, which the bar gives only to it", () => {
  const normal = iosThreadMenuTitle(title, subtitle, IPHONE, 1);
  const large = iosThreadMenuTitle(title, subtitle, IPHONE, 1, 1.35);
  expect(large.title).toBe(normal.title);
  expect(shown(large.subtitle)!.length).toBeLessThan(shown(normal.subtitle)!.length);
});
