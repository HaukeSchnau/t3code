import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { registrationEnvironmentIds } from "./registrationEnvironmentSelection";

describe("accountless awareness environment selection", () => {
  it("registers only with switched-on direct environments", () => {
    const environment = (id: string, isEnabled: boolean, isRelayManaged = false) => ({
      environmentId: EnvironmentId.make(id),
      isEnabled,
      isRelayManaged,
    });

    expect(
      registrationEnvironmentIds([
        environment("work", true),
        environment("personal", false),
        environment("relay", true, true),
      ]),
    ).toEqual(["work"]);
    expect(
      registrationEnvironmentIds([environment("work", true), environment("personal", true)]),
    ).toEqual(["personal", "work"]);
  });
});
