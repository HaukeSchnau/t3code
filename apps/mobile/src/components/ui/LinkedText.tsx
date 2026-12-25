import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { splitTextLinks } from "@t3tools/shared/textLinks";

import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { AppText as Text } from "./AppText";

/** Plain text a thread's agent wrote, with its links live. Goes inside a `Text`, not inside a button. */
export function LinkedText({
  text,
  thread,
}: {
  readonly text: string;
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">;
}) {
  const openLink = useOpenPullRequest({ context: thread });
  return splitTextLinks(text).map(({ start, text: part, href }) =>
    href === null ? (
      part
    ) : (
      <Text
        key={start}
        accessibilityRole="link"
        className="text-primary-text underline"
        onPress={() => void openLink(href)}
      >
        {part}
      </Text>
    ),
  );
}
