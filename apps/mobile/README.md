# T3 Code Mobile

> [!NOTE]
> To install the released app from the App Store or Google Play, see [Mobile app](../../docs/user/install.md#mobile-app). This guide covers building it from source.

## Quickstart

> [!NOTE]
> Uses native modules so using Expo Go is not supported. You need to use the Expo Dev Client.

This app has three variants:

- `development`: Expo dev client, installable side-by-side as `T3 Code Dev`
- `preview`: persistent internal preview build, installable side-by-side as `T3 Code Preview`
- `production`: store/release build as `T3 Code`

Run commands from `apps/mobile`.

This fork ships without T3 Connect. Upstream's account code stays in the tree but only turns on
when the build sets Clerk and relay config, so add environments by pairing directly with a T3 Code
server. Public observability configuration belongs in the repository-root `.env` or `.env.local`,
not an `apps/mobile/.env` file. See [`../../.env.example`](../../.env.example).

## Development

For simulator, emulator, or Android phone development, boot or connect a device, then install the
native client that matches this checkout before starting Metro:

```bash
vp run mobile:install ios [simulator-udid]
# Or: vp run mobile:install android [emulator-or-phone-serial]
vp run dev:client
```

The device argument can be omitted when exactly one device is booted or connected. The helper
compares this checkout's Expo fingerprint and the installed binary with its last install record,
and reuses a matching client. Otherwise it installs the build for that fingerprint from
`~/.cache/t3code/native-clients/artifacts`, then the shared task cache, and builds only when
neither has it. A build runs in the `Mobile Dev Client` workflow (Blacksmith runners with warm
Gradle and ccache state, and a macOS runner for iOS) when `gh` may dispatch workflows on
`pingdotgg/t3code` and HEAD is pushed; the helper waits for the client in the shared cache.
Otherwise, or when HEAD lacks your native edits or `T3_NATIVE_CLIENT_BUILD=local` is set, it builds
on this machine. Main's client is built there on every native change, so most checkouts hit. One
iOS simulator build serves every iPhone and iPad simulator, and one APK per ABI (x86_64 or
arm64-v8a) serves every emulator and phone of that ABI. Build output goes to the log file it prints
(`T3_NATIVE_CLIENT_VERBOSE=1` streams it instead). Builds are shared back when your task-cache login
(`bash infra/task-cache/install.sh`) can write. `T3_NATIVE_CLIENT_CACHE=read` skips the upload and
`off` skips the shared cache. Physical iPhones still use `vp run ios:dev`.

A machine that must never build native clients (one short on memory, or shared with other work)
can make this helper remote-only: create an empty `~/.config/t3-task-cache/remote-only` file, or set
`T3_NATIVE_CLIENT_BUILD=remote`. The file wins over `T3_NATIVE_CLIENT_BUILD=local`, and a file the
helper cannot check counts as present. It still uses installed clients, local and shared cache hits,
and Blacksmith builds (which need the task-cache login and a `gh` that may dispatch the workflow).
When those miss, it fails with the next steps instead of building here or on EAS. Running
`vp run android:dev`, `expo run`, or `./gradlew` directly is not affected.

`--session <name>` installs into an agent-device session opened elsewhere, such as a device pool
or a cloud simulator, instead of a local device: `vp run mobile:install android --session pool-1
--metro http://<this-machine>:8081`. Android defaults to x86_64. Use `--abi arm64-v8a` for ARM.
With a `ci-reader` login, the session host can download the client directly from the shared cache.
If that login is missing or the download fails, the helper resolves the client as for a local
install and sends it to the device. The writer token stays on the caller's machine.
Use `--prepare` to resolve the client before starting a device lease.

For a read-only decision, run `node ../../scripts/mobile-native-client.ts check <ios|android>
[device]`: exit 0 means compatible, 2 means an install is needed, and 1 means an operational error.
An externally installed client is unverified until the helper installs it once.

Start Metro for an already verified dev client:

```bash
vp run dev:client
```

Metro keeps its transform cache between ordinary starts. If the cache itself is causing stale or
invalid output, clear it for one development-client start:

```bash
vp run dev:client:reset
```

Run that reset once after installing or changing the Uniwind dependency patch. Cached transforms
can otherwise reference its previous pnpm package path. Ordinary Metro starts still keep the cache.

Component edits use Fast Refresh. See [mobile development lifecycle](../../docs/internals/13_mobile-development.md)
before changing runtime ownership or refresh behavior.

From the repo root, the `Justfile` has wrappers for the physical iOS dev loop:

```bash
just mobile-dev
just mobile-dev-server
just mobile-dev-open
just mobile-dev-reload
just mobile-dev-snapshot
```

The `agent-device` wrappers pass the signing settings needed by the iOS runner. Override the defaults with:

```bash
T3CODE_IOS_DEVICE="My iPhone"
T3CODE_APPLE_TEAM_ID="ABCDE12345"
T3CODE_AGENT_DEVICE_IOS_BUNDLE_ID="dev.example.agentdevice.runner"
T3CODE_AGENT_DEVICE_SESSION="t3dev-physical"
T3CODE_MOBILE_METRO_HOST="192.168.1.10"
```

`just mobile-dev-open` infers `http://<en0 address>:8081` when possible. Pass a URL explicitly when using another interface:

```bash
just mobile-dev-open http://192.168.1.10:8081
```

The repository-owned Nix entry point runs only Metro and prints the Expo Dev Client link:

```bash
nix run .#dev-mobile
```

Without managed runtime context, the shared Project Runtime allocates stable loopback endpoints for the
physical checkout. On a persistent managed development host, infrastructure runs the prebuilt
`packages.projectRuntime` adapter against the mutable checkout and supplies generic runtime context. The
repository translates the `mobile` endpoint into Expo configuration through `project-context`;
infrastructure continues to own listener allocation, hostname publication, and lifecycle policy. This
workload is independent from the repository-owned `web` dev workload, so waking Metro does not also keep
the browser stack alive. Do not start a second `agent-service` mobile server alongside it.

For remote-pairing debugging, start Metro with a fresh one-time pairing URL and the dev client will fill and submit the Add Environment screen automatically:

```bash
just mobile-dev-server 'https://example.com/pair#token=REPLACE_ME'
```

This avoids physical-device text-entry flakiness during `agent-device` runs. Always generate a fresh token for each run; pairing URLs are credentials and should not be committed or pasted into logs.

### Physical-device debugging notes

- Prefer `just mobile-dev-open`, `just mobile-dev-reload`, and `just mobile-dev-snapshot` over hand-written `agent-device` commands. They keep the session name, physical device, Team ID, and runner bundle ID aligned.
- If `agent-device` cannot snapshot a physical iPhone, check runner signing first. The wrappers set `AGENT_DEVICE_IOS_TEAM_ID` and `AGENT_DEVICE_IOS_BUNDLE_ID`; override them with the env vars above when using another Apple account or runner bundle.
- When debugging remote environments, keep the Metro log visible. Warnings such as `Unknown request tag: ...` usually mean the dev client is newer than the deployed remote server.
- A project list can load even if the Environments sheet briefly shows a transport error. After reconnect-related changes, use the environment refresh button, wait a few seconds, then snapshot again to catch sticky status regressions.
- `agent-device network dump` depends on active session log capture and can be empty on physical iOS runs. Treat snapshots and Metro logs as the primary signal unless log capture has been explicitly started and verified.

Build and run the local iOS dev client:

```bash
vp run ios:dev
```

After changing a native dependency patch, rerun CocoaPods before rebuilding an existing iOS
project. pnpm gives each patch hash a new package path; Pods can otherwise keep compiling the
previous directory.

If your Xcode account only has a Personal Team, use a bundle identifier you control and opt into the
reduced-capability local build. Personal Team builds omit the widget and share extensions, push
entitlement, and native Sign in with Apple entitlement; builds without this opt-in are unchanged.

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code.dev \
vp run ios:dev
```

Build and install a self-contained Release app that does not need Metro:

```bash
vp run ios:release
```

The Personal Team equivalent also needs a unique bundle identifier:

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code \
vp run ios:release
```

Build and run the local iOS preview app:

```bash
vp run ios:preview
```

Inspect the resolved Expo config for a variant:

```bash
vp run config:dev
vp run config:preview
```

Run static checks for mobile native code:

```bash
node ../../scripts/mobile-native-static-check.ts
```

The native lint task runs SwiftLint for Swift plus ktlint and detekt for Kotlin. Missing native tools are reported as warnings and skipped locally. CI installs the default toolset from `apps/mobile/Brewfile` before running the native checks.

## Fork distribution

Every green commit on the fork's `main` reaches the production iOS app through the Mobile workflow.
JavaScript changes ship as over-the-air updates. The app downloads them on launch, or on a return
after 15 minutes in the background, and installs them the next time it leaves the foreground. Native
changes produce a TestFlight build that TestFlight installs automatically. Builds from `just
mobile-prod` or `vp run ios:*` run only their embedded bundle. See
[`patches/mobile-distribution.md`](../../patches/mobile-distribution.md).

## EAS Builds

Preview and production variants use Expo fingerprinting so OTA updates only reach binaries with matching native dependencies, config plugins, and patches. CI uses the `preview:dev` profile to reuse a compatible native build when possible. Fork distribution pins one runtime version for the TestFlight build and its updates through `T3CODE_MOBILE_RUNTIME_VERSION`, which overrides the policy.

The development variant uses `appVersion` to avoid recalculating the native fingerprint for each Metro launch manifest. `MOBILE_VERSION_POLICY` can override either default. If you distribute a custom Release build with the development identity and publish OTA updates to it, set `MOBILE_VERSION_POLICY=fingerprint` for both its build and updates. Changing the runtime policy requires a native rebuild for OTA matching; an existing dev client can still load local Metro bundles.

Fork builds must not set any Clerk or relay variable (`T3CODE_CLERK_*`, `EXPO_PUBLIC_CLERK_*`,
`VITE_CLERK_*`, `T3CODE_RELAY_URL`, `VITE_T3CODE_RELAY_URL`), neither in the environment nor in the
repository-root `.env` or `.env.local`. Together they turn on T3 Connect sign-in, so the update and
TestFlight scripts refuse to ship a build that sets them. Configure APNs provider credentials on
each paired T3 Code server instead; they are never embedded in the app.

Create a PR preview dev-client build manually:

```bash
vp run eas:ios:preview:dev
```

Create a cloud dev-client build:

```bash
vp run eas:ios:dev
```

Create a persistent preview build:

```bash
vp run eas:ios:preview
```

Android equivalents:

```bash
vp run eas:android:dev
vp run eas:android:preview:dev
vp run eas:android:preview
```
