import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SecretRequestCard } from "./SecretRequestCard";

it("says on a tap who can read the secret, where the narrow card hides the label", async () => {
  await using screen = await render(
    <div style={{ width: 360 }}>
      <SecretRequestCard
        environmentId={EnvironmentId.make("environment")}
        item={
          {
            type: "secret_request",
            id: "request",
            label: "Router password",
            reason: "To read the port forwards.",
            delivery: "file",
            secretStatus: "pending",
          } as never
        }
        visibility="local"
      />
    </div>,
  );

  // A mouse click also hovers; touch only presses.
  (
    screen.getByRole("button", { name: "Agent access for 24h" }).element() as HTMLButtonElement
  ).click();
  const note = page.getByRole("dialog", { name: "Router password" });
  await expect.element(note.getByText(/commands can read for 24 hours/)).toBeVisible();
});
