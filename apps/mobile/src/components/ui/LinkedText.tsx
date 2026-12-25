import { splitTextLinks } from "@t3tools/shared/textLinks";

import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { AppText as Text } from "./AppText";

/** Plain text an agent wrote, with its links live. Goes inside a `Text`, not inside a button. */
export function LinkedText({ text }: { readonly text: string }) {
  const openLink = useOpenPullRequest();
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
