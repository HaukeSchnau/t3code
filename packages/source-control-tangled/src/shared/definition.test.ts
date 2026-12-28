import {
  type ChangeRequestProjectIdentity,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";

const parse = (url: string) => definition.parseChangeRequestUrl(new URL(url));

describe("Tangled remotes", () => {
  it.each([
    "https://knot.example.com/alice.example.com/proj",
    "https://knot.example.com/did:plc:repo",
    "git@knot1.example.com:alice.example.com/proj",
    "ssh://git@knot.host.example.com:2223/did:plc:alice/proj",
    "https://tangled.example.com/alice.example.com/proj",
    "https://tangled.org/alice.example.com/proj",
  ])("recognises %s", (remoteUrl) => {
    expect(recognizeRemoteWith(definition, remoteUrl)?.kind).toBe("tangled");
  });

  it.each(["https://git.example.com/team/proj", "https://knots.example.com/team/proj"])(
    "leaves %s to others",
    (remoteUrl) => {
      expect(recognizeRemoteWith(definition, remoteUrl)).toBeNull();
    },
  );
});

describe("Tangled pull request URLs", () => {
  it.each(["", "/latest", "/1..3", "#comment-3n5azaspxwibl"])("reads one ending in %j", (end) => {
    expect(parse(`https://tangled.example.com/alice.example.com/Proj/pulls/8${end}`)).toEqual({
      host: "tangled.example.com",
      repository: "alice.example.com/proj",
      number: 8,
      repositoryUrl: "https://tangled.example.com/alice.example.com/Proj",
      authority: "tangled.example.com",
    });
  });

  it("matches a project by its web page, since its remote names the knot", () => {
    const project: ChangeRequestProjectIdentity = {
      canonicalKey: "knot.example.com/alice.example.com/proj",
      displayName: "alice.example.com/Proj",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://knot.example.com/did:plc:repo",
      },
      webUrl: "https://tangled.example.com/alice.example.com/Proj",
    };
    const link = parse("https://tangled.example.com/alice.example.com/proj/pulls/8")!;
    expect(definition.changeRequestHost(project)).toBe("tangled.example.com");
    expect(definition.isChangeRequestInRepository(project, link)).toBe(true);
    const other = { ...link, repository: "alice.example.com/other" };
    expect(definition.isChangeRequestInRepository(project, other)).toBe(false);
    expect(definition.canReadChangeRequestOnHost(project, other)).toBe(true);
    for (const host of ["tangled.org", "tangled.example.com:8443"]) {
      const elsewhere = parse(`https://${host}/alice.example.com/proj/pulls/8`)!;
      expect(definition.canReadChangeRequestOnHost(project, elsewhere)).toBe(false);
      expect(definition.isChangeRequestInRepository(project, elsewhere)).toBe(false);
    }
  });
});

describe("Tangled issue URLs", () => {
  const read = (url: string, known = false) => definition.parseIssueUrl!(new URL(url), known);

  it("reads one, and leaves pull requests and other hosts alone", () => {
    const link = { host: "tangled.example.com", scope: "alice.example.com/proj", key: "8" };
    expect(read("https://tangled.example.com/alice.example.com/Proj/issues/8#comment-x")).toEqual(
      link,
    );
    expect(read("https://tangled.example.com/alice.example.com/Proj/pulls/8")).toBeNull();
    expect(read("https://code.example.com/alice.example.com/proj/issues/8")).toBeNull();
    expect(read("https://code.example.com/alice.example.com/proj/issues/8", true)).not.toBeNull();
  });
});
