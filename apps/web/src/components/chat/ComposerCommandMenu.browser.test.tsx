import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";

const UNAVAILABLE = "Pull requests are not available for this project.";

function Composer() {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button type="button">Conversation</button>
      <form ref={composerFormRef}>
        <textarea aria-label="Message" defaultValue="#" />
      </form>
      {open && (
        <ComposerCommandMenu
          listId="composer-suggestions"
          composerFormRef={composerFormRef}
          items={[]}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="pull-request"
          emptyStateText={UNAVAILABLE}
          activeItemId={null}
          onHighlightedItemChange={() => {}}
          onSelect={() => {}}
          onDismiss={() => setOpen(false)}
        />
      )}
    </div>
  );
}

it("closes on a click outside the drawer and the composer, and stays open on clicks inside them", async () => {
  await using _ = await render(<Composer />);
  const notice = page.getByText(UNAVAILABLE);

  await notice.click();
  await page.getByRole("textbox", { name: "Message" }).click();
  await expect.element(notice).toBeVisible();

  await page.getByRole("button", { name: "Conversation" }).click();
  await expect.element(notice).not.toBeInTheDocument();
});

it("a long grouped menu mounts only nearby rows and brings a far highlight into view", async () => {
  const provider = ProviderDriverKind.make("codex");
  const items = Array.from({ length: 200 }, (_, index): ComposerCommandItem => {
    const name = `skill-${index}`;
    return {
      id: name,
      type: "skill",
      provider,
      skill: {
        name,
        path: `/skills/${name}`,
        enabled: true,
        scope: index < 100 ? "personal" : "project",
      },
      label: name,
      description: `Does ${index}`,
    };
  });
  const formRef = { current: null };
  const menu = (activeItemId: string) => (
    <ComposerCommandMenu
      listId="composer-suggestions"
      composerFormRef={formRef}
      items={items}
      resolvedTheme="light"
      isLoading={false}
      triggerKind="skill"
      activeItemId={activeItemId}
      onHighlightedItemChange={() => {}}
      onSelect={() => {}}
      onDismiss={() => {}}
    />
  );
  await using screen = await render(menu("skill-0"));
  await expect.element(page.getByText("Personal", { exact: true })).toBeVisible();
  await expect.element(page.getByText("skill-0", { exact: true })).toBeInViewport();
  expect(document.querySelectorAll('[role="option"]').length).toBeLessThan(100);

  await screen.rerender(menu("skill-150"));
  const far = page.getByRole("option", { name: /skill-150/ });
  await expect.element(far).toBeInViewport();
  await expect.element(far).toHaveAttribute("aria-posinset", "151");
  await expect.element(far).toHaveAttribute("aria-setsize", "200");
});
