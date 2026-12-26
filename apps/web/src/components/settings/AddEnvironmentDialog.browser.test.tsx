import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  connectSshEnvironment: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  refresh: () => {},
  readOidcSignInOffer: vi.fn(async (_host: string) =>
    AsyncResult.success(Option.some({ origin: "https://box.example.test", label: "Schnau ID" })),
  ),
  startOidcSignIn: vi.fn((_origin: string) => {}),
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
  readOidcSignInOffer: mocks.readOidcSignInOffer as never,
}));
vi.mock(import("~/oidcSignIn"), async (original) => ({
  ...(await original()),
  startOidcSignIn: mocks.startOidcSignIn,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: [],
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner({ prefill = null }: { readonly prefill?: AddEnvironmentPrefill | null }) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

/** Resets what the `vi.mock` factories read, queued one-time answers included. */
function setup() {
  mocks.connectSshEnvironment.mockClear();
  mocks.readOidcSignInOffer.mockReset();
  mocks.startOidcSignIn.mockReset();
  mocks.connectPairing.mockClear();
}

/** SSH needs the desktop bridge; sign-in needs its absence, so only the SSH tests stub it. */
function stubDesktopBridge() {
  return stubGlobal("desktopBridge", {});
}

const remoteCard = () => page.getByRole("button", { name: /Remote link/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("offers the sign-in a host advertises and starts it there", async () => {
    setup();
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.type(page.getByPlaceholder("backend.example.com"), "box.example.test");
    await userEvent.click(page.getByPlaceholder("PAIRCODE"));
    await userEvent.click(page.getByRole("button", { name: "Sign in with Schnau ID" }));

    expect(mocks.readOidcSignInOffer).toHaveBeenCalledWith("box.example.test");
    expect(mocks.startOidcSignIn).toHaveBeenCalledWith("https://box.example.test");
  });

  it("signs in on the desktop in a window of its own and pairs with the code it returns", async () => {
    setup();
    const signInWithOidc = vi.fn(async (_input: { origin: string }) => ({
      _tag: "Signed" as const,
      pairingCode: "SIGNED1",
    }));
    using _bridge = stubGlobal("desktopBridge", { signInWithOidc });
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.type(page.getByPlaceholder("backend.example.com"), "box.example.test");
    await userEvent.click(page.getByPlaceholder("PAIRCODE"));
    await userEvent.click(page.getByRole("button", { name: "Sign in with Schnau ID" }));

    expect(signInWithOidc).toHaveBeenCalledWith({ origin: "https://box.example.test" });
    expect(mocks.startOidcSignIn).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mocks.connectPairing).toHaveBeenCalledWith(
        expect.objectContaining({ pairingCode: "SIGNED1" }),
      ),
    );
  });

  it("keeps the offer of the host the field shows when an older lookup answers last", async () => {
    setup();
    const answers = new Map<string, (label: string) => void>();
    const offer = (host: string, label: string) =>
      AsyncResult.success(Option.some({ origin: `https://${host}`, label }));
    const answerLater = (host: string) =>
      new Promise<ReturnType<typeof offer>>((resolve) =>
        answers.set(host, (label) => resolve(offer(host, label))),
      );
    mocks.readOidcSignInOffer.mockImplementationOnce(answerLater);
    mocks.readOidcSignInOffer.mockImplementationOnce(answerLater);
    await using _screen = await render(<Owner />);

    const hostField = page.getByPlaceholder("backend.example.com");
    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.type(hostField, "old.example.test");
    await userEvent.click(page.getByPlaceholder("PAIRCODE"));
    await userEvent.clear(hostField);
    await userEvent.type(hostField, "new.example.test");
    await userEvent.click(page.getByPlaceholder("PAIRCODE"));
    answers.get("new.example.test")!("New ID");
    await expect.element(page.getByRole("button", { name: "Sign in with New ID" })).toBeVisible();
    answers.get("old.example.test")!("Old ID");

    await expect.element(page.getByRole("button", { name: "Sign in with New ID" })).toBeVisible();
  });

  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    setup();
    using _bridge = stubDesktopBridge();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    setup();
    using _bridge = stubDesktopBridge();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    setup();
    using _bridge = stubDesktopBridge();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });

  it("omits the mode switcher on web when desktopBridge is absent", async () => {
    using _bridge = stubGlobal("desktopBridge", undefined);
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await expect.element(remoteCard()).not.toBeInTheDocument();
    await expect.element(sshCard()).not.toBeInTheDocument();
    await expect.element(page.getByPlaceholder("backend.example.com")).toBeVisible();
    await expect.element(page.getByPlaceholder("PAIRCODE")).toBeVisible();
  });
});
