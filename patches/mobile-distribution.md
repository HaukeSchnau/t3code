# Mobile distribution

## Fork requirement

Every green commit on the fork's `main` must reach Hauke's iPhone without manual steps, and fork
builds must never run JavaScript from upstream's Expo project. Upstream updates can replace
fork-only behavior such as accountless connections and native agent awareness.

## Implementation

- Calder's `mobile-build` step (`.calder/ci.ts`) starts with every push to the default branch, beside
  its checks. `mobile-update` and `testflight` run once the push passed and was promoted. A newer push
  never cancels an in-flight TestFlight build.
- `mobile-build` runs `scripts/mobile-update.ts build` on an x86-64 agent: it resolves the Expo
  fingerprint once and exports the bundle, the public config and the fingerprint into one directory.
  `hermes-compiler` ships no linux-arm64 compiler, and under emulation on srv-2, which is aarch64, the
  whole step took 21 to 28 minutes.
- `mobile-update` runs `scripts/mobile-update.ts publish` on srv-2 and puts that directory out as a
  static Expo Updates (protocol v1) update, in the directory behind
  `https://t3code-updates.schnau.dev`. Fleet's `services/t3/mobile-updates.nix` serves it and grants
  Calder's default-branch workers access.
- The bundle's bytes depend on where it was built: the license screen lists the build host's own native
  packages, such as `lightningcss-linux-x64-gnu`. The fingerprint must not. A different one cuts installed
  apps off from updates until TestFlight ships a new build, so compare it before moving `mobile-build`
  to another platform. Files that a package downloads after install go into
  `apps/mobile/.fingerprintignore`: on 25 Dec 2026, `react-native-enriched-markdown`'s math assets were
  there in a default-branch workspace and not elsewhere, and the release got a runtime no phone had.
- `scripts/mobile-testflight.ts` runs on the m1 Apple builder through Calder's agent. It uploads a
  production build only when no current TestFlight build carries the same runtime version, or when
  the last one nears TestFlight's 90-day expiry. Each build's "What to Test" note records its
  runtime. The step uses the builder's Xcode, CocoaPods and Node (pnpm through corepack): this
  flake's older nixpkgs Node and CocoaPods break on macOS 27.
- `mobile-build` leaves the Linux-resolved runtime version in a file that `testflight` reads, and
  both pass it on through `T3CODE_MOBILE_RUNTIME_VERSION`. Fingerprints can differ between hosts,
  so the binary and its updates must share one value.
- `apps/mobile/app.config.ts` enables Expo Updates only when `T3CODE_MOBILE_UPDATES_URL` is set,
  and upstream's `T3CODE_MOBILE_UPDATES_ENABLED=0` still turns them off. Local and dev builds keep
  running only their embedded bundle.
- App Store Connect: app "T3 Code Schnau" (`dev.schnau.t3code`, team `2243J9RD68`) with the
  internal TestFlight group "Hauke", which receives every build. Calder's `testflight` step gets the
  team's API key through `APP_STORE_CONNECT_API_KEY_*`, the key file as the project's secret
  `app-store-connect`. Xcode manages signing through that key.
- Force a new binary by running `scripts/mobile-testflight.ts --force` on m1.
- `patches/expo-dev-launcher@58.0.21.patch` turns off the dev launcher toolbar's iOS 27.1 branch.
  Expo guards `axisBehavior` with `compiler(>=6.4)`, which m1's Xcode 27.0 also meets, but its iOS 27.0
  SDK lacks the API, so both the TestFlight build and the dev client failed to compile. The branch
  only sets the launcher toolbar's axis. Drop the patch once m1 runs Xcode 27.1 or Expo guards on the SDK.

## Maintenance

Keep the update URL fork-owned during upstream merges; upstream's `u.expo.dev` URL must not return.
Keep upstream's `version: repoEnv.T3CODE_MOBILE_VERSION ?? "<version>",` line in `app.config.ts`
verbatim: upstream's `fingerprint.config.js` reads the major version from it with a regex. The
fork's `runtimeVersion` pin sits right below it.
This patch could shrink to configuration if the fork adopted EAS Update with its own Expo project, at
the cost of an external service and build quota.
