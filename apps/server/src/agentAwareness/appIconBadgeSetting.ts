import { AppIconBadge } from "@t3tools/contracts/environment";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

const APP_ICON_BADGE_ENV = "T3CODE_APP_ICON_BADGE";

/**
 * How this server sets the app icon count (patches/needs-you.md). Fleet sets it per host: `sum`
 * on the one server that counts for every host, `none` on the others. Unset, it counts its own
 * threads. A value it can't read counts its own too, so a typo never stops the server.
 */
export const appIconBadgeSetting = Config.schema(AppIconBadge, APP_ICON_BADGE_ENV).pipe(
  Config.withDefault("own" as const),
  Effect.catch((cause) =>
    Effect.logWarning(`${APP_ICON_BADGE_ENV} must be own, sum or none; counting own.`, {
      cause,
    }).pipe(Effect.as("own" as const)),
  ),
);
