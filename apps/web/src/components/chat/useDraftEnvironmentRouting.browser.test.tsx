import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ProjectReadFileResult } from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import { readProjects } from "../../state/entities";

const resources = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  projectListeners: new Set<(projects: readonly EnvironmentProject[]) => void>(),
  getProjectFileQueryAtom:
    vi.fn<
      (
        environmentId: EnvironmentId,
        root: string,
      ) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, never>>
    >(),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => resources.projects,
  readProjects: () => resources.projects,
  subscribeProjects: (listener: (projects: readonly EnvironmentProject[]) => void) => {
    resources.projectListeners.add(listener);
    return () => resources.projectListeners.delete(listener);
  },
  readThreadShells: () => [],
  readProject: (ref: { environmentId: EnvironmentId; projectId: ProjectId }) =>
    resources.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
}));
vi.mock("../../hooks/useScratchProject", () => ({ useScratchProject: () => ({}) }));

vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: resources.getProjectFileQueryAtom,
}));

function projectFileResult(contents: string) {
  return AsyncResult.success<ProjectReadFileResult>({
    relativePath: "t3.json",
    byteLength: new TextEncoder().encode(contents).byteLength,
    contents,
    truncated: false,
  });
}

function projectFileAtom(contents: string) {
  return Atom.make(projectFileResult(contents));
}

function setup() {
  resources.getProjectFileQueryAtom.mockReset().mockReturnValue(projectFileAtom("{}"));
  resources.projects = [];
  resources.projectListeners.clear();
  const a = EnvironmentId.make("machine-a");
  const b = EnvironmentId.make("machine-b");
  const draftId = DraftId.make("fresh-routing-draft");
  const projectId = ProjectId.make("project");
  const store = useComposerDraftStore.getState();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, projectId), draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  store.setPrompt(draftId, "Keep this prompt");
  const input: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    draftId,
    envLocked: false,
    automaticEnvironment: true,
    placementPreview: { data: undefined, refresh: () => {} } as unknown as Parameters<
      typeof useDraftEnvironmentRouting
    >[0]["placementPreview"],
    placementStaysHere: false,
    sourceEnvironmentLabel: null,
    logicalProjectEnvironments: [a, b].map((environmentId) => ({
      environmentId,
      projectId,
      label: environmentId,
      isPrimary: environmentId === a,
      machine: "desktop",
    })),
    activeProjectKey: "project",
    activeProjectIsScratch: false,
    projectGroupingSettings: DEFAULT_UNIFIED_SETTINGS,
    sendInFlightRef: { current: false },
  };
  return { a, b, draftId, input, store };
}

interface HarnessProps {
  input: Parameters<typeof useDraftEnvironmentRouting>[0];
}

function Harness(props: HarnessProps) {
  return (
    <AppAtomRegistryProvider>
      <RoutingProbe {...props} />
    </AppAtomRegistryProvider>
  );
}

function RoutingProbe({ input }: HarnessProps) {
  const routing = useDraftEnvironmentRouting(input);
  const draft = useComposerDraftStore((state) => state.getDraftSession(input.draftId!));
  const selections = useAtomValue(
    draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(draft!.environmentId, draft!.threadId)),
    ),
  );
  return (
    <>
      <output>
        {selections?.map((selection) => selection.model).join(", ") ?? "single model"}
      </output>
      {input.logicalProjectEnvironments.map(({ environmentId }) => (
        <button
          key={environmentId}
          onClick={() => routing.onEnvironmentChangeStable(environmentId)}
        >
          Switch to {environmentId}
        </button>
      ))}
      <span>{draft?.environmentId}</span>
      <button onClick={routing.onAutoEnvironmentStable}>Auto balance</button>
      <button disabled={routing.isEnvironmentChanging}>Send</button>
    </>
  );
}

function fanoutSetup() {
  const routing = setup();
  const { a, b, draftId, store } = routing;
  resources.projects = [a, b].map((environmentId) => ({
    environmentId,
    id: store.getDraftSession(draftId)!.projectId,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-10T01:00:00.000Z",
    updatedAt: "2026-11-10T01:00:00.000Z",
  }));
  const threadId = store.getDraftSession(draftId)!.threadId;
  const selectionsOn = (environmentId: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  const models = (...names: string[]) =>
    names.map((model) => createModelSelection(ProviderInstanceId.make("codex"), model));
  appAtomRegistry.set(selectionsOn(b), null);
  appAtomRegistry.set(selectionsOn(a), models("gpt-6.1-sol", "gpt-6.1-luna"));
  store.setDraftThreadContext(draftId, {
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
    branch: "main",
    envMode: "worktree",
  });
  return { ...routing, selectionsOn, models };
}

it("keeps the selected models when the draft switches machine by hand", async () => {
  const { a, b, draftId, input, store, selectionsOn, models } = fanoutSetup();
  await using screen = await render(<Harness input={{ ...input, automaticEnvironment: false }} />);
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");

  // Changes made on the new machine come back with the draft.
  await act(async () => appAtomRegistry.set(selectionsOn(b), models("gpt-6.1-sol")));
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol", { exact: true })).toBeInTheDocument();
});

it.each([
  { name: "takes the destination default", explicit: false, remoteDefault: true, model: "luna" },
  { name: "keeps a model the user picked", explicit: true, remoteDefault: true, model: "sol" },
  {
    name: "keeps the last-used model without a default",
    explicit: false,
    remoteDefault: false,
    model: "sol",
  },
])("$name when the draft switches machine by hand", async ({ explicit, remoteDefault, model }) => {
  const { b, draftId, input, store } = fanoutSetup();
  const codex = ProviderInstanceId.make("codex");
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b && remoteDefault
      ? { ...project, defaultModelSelection: createModelSelection(codex, "luna") }
      : project,
  );
  store.setStickyModelSelection(createModelSelection(codex, "sol"));
  store.setModelSelection(draftId, createModelSelection(codex, "sol"), { explicit });
  await using screen = await render(<Harness input={{ ...input, automaticEnvironment: false }} />);
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(codex);
  expect(draft?.modelSelectionByProvider[codex]?.model).toBe(model);
  expect(draft?.modelSelectionExplicit === true).toBe(explicit);
});

it("keeps the shown model when the draft is moved by hand to the machine it is already on", async () => {
  const { a, draftId, input, store } = fanoutSetup();
  const claude = ProviderInstanceId.make("claudeAgent");
  const codex = ProviderInstanceId.make("codex");
  store.setDraftThreadContext(draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  // The last model used in this browser was Codex; this draft shows Claude, carried from a thread.
  store.setStickyModelSelection(createModelSelection(codex, "gpt-6.2-sol"));
  store.setModelSelection(draftId, createModelSelection(claude, "claude-haiku-5-5"));
  await using screen = await render(<Harness input={input} />);
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  // Send is disabled while the switch is in flight.
  await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  expect(store.getDraftSession(draftId)?.environmentSelection).toBe("manual");
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(claude);
  expect(draft?.modelSelectionByProvider[claude]?.model).toBe("claude-haiku-5-5");
});

it("takes the destination's default workspace when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // The source's own default, never picked by the user.
  store.setDraftThreadContext(draftId, { envMode: "local", startFromOrigin: false });
  await using screen = await render(<Harness input={{ ...input, automaticEnvironment: false }} />);
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
});

it("keeps a workspace the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // Picked by hand, even though it is also the source's default.
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    startFromOrigin: false,
    workspaceExplicit: true,
  });
  await using screen = await render(<Harness input={{ ...input, automaticEnvironment: false }} />);
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("local");
});

it.each(["deleted", "moved"] as const)(
  "checks the destination again when the project was %s during the default read",
  async (change) => {
    const { a, b, draftId, input, store } = fanoutSetup();
    const pending = Atom.make(AsyncResult.initial<ProjectReadFileResult, never>());
    const moved = projectFileAtom('{"defaultThreadEnvMode":"worktree"}');
    resources.getProjectFileQueryAtom.mockImplementation((_environmentId, root) =>
      root === "/workspace/moved" ? moved : pending,
    );
    store.setDraftThreadContext(draftId, { envMode: "local" });

    await using screen = await render(
      <Harness input={{ ...input, automaticEnvironment: false }} />,
    );
    await screen.getByRole("button", { name: `Switch to ${b}` }).click();
    const send = screen.getByRole("button", { name: "Send", exact: true });
    await expect.element(send).toBeDisabled();
    await act(async () => {
      resources.projects = resources.projects.flatMap((project) => {
        if (project.environmentId !== b) return [project];
        return change === "deleted" ? [] : [{ ...project, workspaceRoot: "/workspace/moved" }];
      });
      for (const listener of resources.projectListeners) listener(readProjects());
    });
    await expect.element(send).toBeEnabled();
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: change === "moved" ? b : a,
      envMode: change === "moved" ? "worktree" : "local",
    });
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  },
);

it.each(["leave the draft", "choose automatic routing", "switch to another machine"] as const)(
  "stops watching the destination when users %s before the default loads",
  async (action) => {
    const { a, b, input } = fanoutSetup();
    const pending = Atom.make(AsyncResult.initial<ProjectReadFileResult, never>());
    const settled = projectFileAtom("{}");
    resources.getProjectFileQueryAtom.mockImplementation((environmentId) =>
      environmentId === b ? pending : settled,
    );
    await using screen = await render(
      <Harness input={{ ...input, automaticEnvironment: false }} />,
    );
    await screen.getByRole("button", { name: `Switch to ${b}` }).click();
    const send = screen.getByRole("button", { name: "Send", exact: true });
    await expect.element(send).toBeDisabled();
    expect(resources.projectListeners.size).toBe(1);

    if (action === "leave the draft") {
      await screen.unmount();
    } else {
      const button = action === "choose automatic routing" ? "Auto balance" : `Switch to ${a}`;
      await screen.getByRole("button", { name: button, exact: true }).click();
      await expect.element(send).toBeEnabled();
    }
    expect(resources.projectListeners.size).toBe(0);
  },
);
