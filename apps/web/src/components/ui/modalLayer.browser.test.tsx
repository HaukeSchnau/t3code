// Loads the compiled stylesheet so the modal layer resolves; without it the test harness leaves
// every z-index `auto` and the stacking assertion below is meaningless.
import "../../index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { requestConfirmDialog, resetConfirmDialogForTests } from "~/confirmDialog";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./command";

// The palette carries a real, selectable command item, so that if Enter leaked to the palette it
// would fire the item's onSelect. A fault that renders the question under the palette shows up as
// the palette answering Enter instead of the question.
function paletteWithHost(onPaletteSelect: () => void) {
  return (
    <>
      <CommandDialog open>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent items={["Palette action"]} inputProps={{ placeholder: "Search" }}>
            <CommandList>
              {(item: string) => (
                <CommandItem value={item} onSelect={onPaletteSelect}>
                  {item}
                </CommandItem>
              )}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
      <ConfirmDialogHost />
    </>
  );
}

it("a backend question opened over the command palette is on top and clickable", async () => {
  await page.viewport(1280, 800);
  resetConfirmDialogForTests();
  await using _screen = await render(paletteWithHost(() => {}));
  let confirmation: Promise<boolean | "remember"> | undefined;
  await act(() => {
    confirmation = requestConfirmDialog("Add the backend at https://a.example?");
  });

  const confirm = page.getByRole("button", { name: "Confirm", exact: true });
  await expect.element(confirm).toBeVisible();

  // The stylesheet resolved the modal layer: the question sits on it. The number may change with
  // upstream; the behaviour below is what must hold.
  const viewport = document.querySelector<HTMLElement>('[data-slot="alert-dialog-viewport"]');
  expect(viewport && getComputedStyle(viewport).zIndex).toBe("80");

  // The question, not the palette underneath, is the element the cursor hits at the button centre.
  await vi.waitFor(() => {
    const el = confirm.element();
    const box = el.getBoundingClientRect();
    const atPoint = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    expect(el.contains(atPoint)).toBe(true);
  });

  await userEvent.click(confirm);
  await expect(confirmation).resolves.toBe(true);
});

it("Enter answers the question raised over the palette, and the palette does not", async () => {
  await page.viewport(1280, 800);
  resetConfirmDialogForTests();
  let paletteActed = false;
  await using _screen = await render(
    paletteWithHost(() => {
      paletteActed = true;
    }),
  );
  let confirmation: Promise<boolean | "remember"> | undefined;
  await act(() => {
    confirmation = requestConfirmDialog("Add the backend at https://b.example?");
  });

  // Focus leaves the palette for the question's default (Cancel) button before Enter is sent.
  await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toHaveFocus();
  await userEvent.keyboard("{Enter}");

  // The question answered (Enter reached it) ...
  await expect(confirmation).resolves.toBe(false);
  // ... and the palette did not: its command item never fired, and the palette is still open.
  expect(paletteActed).toBe(false);
  await expect.element(page.getByPlaceholder("Search")).toBeVisible();
});
