import { rawAsset } from "../rawAsset.ts";

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

const template = rawAsset("auth/mcpOAuthError.raw.html");

export function renderErrorPage(
  description: string,
  next = "Close this page and start the sign-in again from your agent.",
): string {
  return template
    .replace("__next__", () => escapeHtml(next))
    .replace("__description__", () => escapeHtml(description));
}
