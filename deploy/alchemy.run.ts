import * as Fleet from "@schnau/fleet";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * srv-2 checks the placement against t3code's grant in ~/infra, which keeps the host's paths,
 * telemetry and the release's privileges. Calder delivers the revision itself.
 */
export default Alchemy.Stack(
  "T3Code",
  {
    providers: Layer.mergeAll(Fleet.providers(), Cloudflare.providers()),
    // The fleet's state store, shared by every repo that deploys with Alchemy. It runs v9, which
    // only beta.88 or newer reads; whichever repo deploys a newer Alchemy first migrates it.
    state: Cloudflare.state({ workerName: "alchemy-state-store-fleet" }),
  },
  Effect.gen(function* () {
    const placement = yield* Fleet.Placement("Release", {
      project: "t3code",
      host: "srv-2",
      endpoint: { hostName: "t3.schnau.dev", visibility: "tailnet" },
      secrets: { apnsPrivateKey: "t3code/apns-private-key" },
      // srv-2 never sleeps, so it sets the phone's app icon count for every fleet host, adding
      // their counts to its own (patches/needs-you.md). Fleet sets the others to none.
      parameters: { apnsKeyId: "LLC3MC4S8K", apnsTeamId: "2243J9RD68", appIconBadge: "sum" },
    });
    return { url: placement.url };
  }),
);
