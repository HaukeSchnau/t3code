# Devices

Stream and interact with live iOS Simulators, Android Emulators, and physical Android devices right beside a thread, and let agents inspect and drive them via `device_*` tools and the `agent-device` CLI.

## Open a device

Open the right panel in a project thread and choose **Device** (first-time setup starts the device hub, checks iOS/Android tools, and asks whether agents may control devices).

- Start a stopped device or attach to a running one; open additional devices via **+ → Device**.
- Click, drag, and type directly on the live screen; use the toolbar for Home, Back, Recents, rotate, power off, **3D view** (and fold/unfold on foldables), **Tools**, or **Float device over chat**.
- **Tools drawer**: Inspect the foreground app, toggle dark mode, text size, accessibility overlays, mock location, app permissions, iOS VoiceOver / test push notifications, and Android orientation / network toggles.
- Closing a tab stops streaming without powering off the device. Turn off **Settings → Devices → Use devices** to stop helper processes.

## Host prerequisites

Devices run on the environment's server machine (or an SSH/Simlock device host):

- **iOS Simulators**: macOS with Xcode.
- **Android Emulators**: Android SDK Platform-Tools, Android Emulator, Command-line Tools (latest), an AVD created in Android Studio, and `ffmpeg` with `libx264` on `PATH` (or `SERVE_EMU_FFMPEG`). Set `ANDROID_HOME` for custom SDK paths.
- **Physical Android devices**: SDK Platform-Tools only (no `ffmpeg`). Enable **USB debugging** (and **USB debugging (Security settings)** on Xiaomi devices), or pair wirelessly via `adb pair <addr>:<pairing-port>` then `adb connect <addr>:<port>`.

Restart the environment server after installing SDK tools or changing `PATH` / `SERVE_EMU_FFMPEG`.

To use only device hosts, turn off **Local simulators** in **Settings → Devices → Device sources** (`localDeviceHostEnabled` in `settings.json`). The Device panel and agents then don't see the server machine's own simulators and emulators, and it starts no device helpers for them, even when Xcode or the Android SDK is installed.

On macOS and Windows, T3 Code requests the host GPU for smoother Android emulator graphics. If the emulator fails to start or shows a black screen, set `EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS="-gpu auto"` on the host to restore automatic selection. Restart the environment server (for SSH devices, turn device support off and on), then power off and restart any running emulator.

## Agents and devices

Enable **Settings → Devices → Agents can use devices** so agents can drive devices through `agent-device` (restart existing agent sessions after enabling). First iOS tap builds a small test runner once per server (~2 minutes).

When an agent opens a device, it floats over chat by default (disable **Settings → Browser → Auto-show floating preview** to open in the right panel instead). On mobile, tap the device button above the composer to watch and interact.

## Remote connections

Device video streams through the environment server (works over LAN, Tailscale, and T3 Connect). Live video requires HTTPS or `localhost`—plain HTTP remote origins fall back to still images on iOS and disable video on Android (except Expo Simulators).

## SSH device hosts

Use simulators/emulators on another macOS or Linux machine (e.g., a Mac build host from Linux/Windows):

1. Open **Settings → Devices → Add source → Machine over SSH** and enter an SSH alias or `user@host` (uses the environment server's SSH config/keys; no password prompts).
2. Run **Test connection** to verify SSH, Node.js 24+, npm, and SDK tools (Android on SSH hosts requires full SDK tools + `ffmpeg` for emulators).
3. First listing installs pinned device helpers on the SSH host.

With agent access enabled, `agent-device install` accepts a local `.apk` or `.app` path and uploads it
through the configured remote daemon. Use the config and session arguments provided by the device
tool. `agent-device help install` needs neither argument.

For an artifact already on the device host, use
`agent-device install <app> remote:/absolute/path/to/app.apk` with the same config and session
flags. This skips upload and still controls the selected remote device from your workspace. The
pinned uploader bounds each transfer attempt to five minutes. On a slow link, copy a large artifact
to the host with a resumable transfer first, then install its `remote:` path.

> Note: Arrange native builds separately. Remote simulators cannot reach `localhost` dev servers (like Metro) on your main host without port forwarding or a reachable network address.

### Expo projects on remote simulators

Start Metro on a port allowed by your workspace's service manager. Bind to an
address reachable from the simulator host and advertise that address in Expo's
launch URL. A port-forward or Tailnet address can provide this connection;
`localhost` in the simulator refers to the simulator host, not the agent's server.

Check the installed apps before downloading Expo Go again. Reuse a compatible
installed version, or install a build matching the project's SDK. Expo's versions response keeps
client download URLs under `sdkVersions["<SDK>.0.0"]`, not at its top level.
An iOS archive must produce an `.app` directory; if it contains the bundle files
at its root, extract them into a directory such as `Expo Go.app` before installing.
Projects with native modules unavailable in Expo Go need a development build.

Expo Go onboarding overlays can report a visible button as covered in the
accessibility tree. If a ref-based tap fails this way, inspect a fresh screenshot
and tap its visible position, then return to snapshot refs after dismissing the overlay.

If the project directory already contains version-control metadata that the Expo
scaffolder rejects, scaffold into a temporary empty directory and copy the app
files into the project, preserving its existing repository metadata.

## Simlock hosts

Connect to a [Simlock](https://incubator.callstack.com/simlock/) device pool (requires Simlock 0.9.0 or later with `capabilities.stream.enabled` and `capabilities.input.enabled`):

1. Enable **Settings → Devices → Use devices**.
2. Choose **Add source → Simlock pool** with an agent token (`simlock --gateway token create --role agent`) and an HTTPS gateway URL, such as one from Tailscale Serve (give each T3 server its own token; treat it like worker shell access). Agents' `agent-device` commands refuse to send the token over plain HTTP to another machine.
3. Closing a device with **Return device to the pool** releases the lease; simulators and emulators are wiped. Toolbar tools/rotation/screenshots are unavailable in the UI (agents can still invoke them via `device_open`).

A leased device belongs to the thread that opened it. Another thread that opens the same model gets a device of its own, and opening a device another thread leased is refused, so no thread can install into or return another thread's device. Because nobody else can use it, closing a leased device returns it to the pool, as does archiving its thread.

If the pool's workers sleep when idle, give the host a `wakeCommand` in `settings.json` (there's no field for it in Settings). T3 runs it before every lease request with the platform, `ios` or `android`, as its last argument, so it can wake just the workers that platform needs. The command should exit once they're serving. If it fails or runs longer than 3 minutes, opening the device fails. While a worker sleeps, its devices aren't in the list, because the pool lists only connected workers.

Each simulator and emulator in the list runs the newest OS version the pool has for it. Every other version the pool has gets one entry of its own, on the first phone model that has it, such as `simlock:android-28:Pixel 2` for Android 9 (API level 28). With a `wakeCommand`, these entries stay listed while their worker sleeps, until the gateway forgets the worker (after a day, or when it restarts).

### Enrolled phones and tablets

The enrolled phones and tablets that are ready on a connected, undrained worker appear in the list next to its simulators and emulators, marked **Physical**, one entry per model and OS version. Worker setup is covered in Simlock's [Use a real phone](https://incubator.callstack.com/simlock/docs/using-devices/agent-device#use-a-real-phone).

- A phone is not wiped when its lease ends. Simlock removes apps that weren't on the phone when it was enrolled, except App Store and TestFlight apps on an iPhone; settings, files, accounts, keychain items, and the data of every other app stay for whoever leases it next.
- A leased phone has no stop button in the device list. Open it and choose **Return device to the pool**.
- An iPhone's screen needs iOS 27 or later and a worker on Xcode 27 or later, and it takes no clicks or typing from the panel. Agents can still drive it.

## Device tool updates

The T3 server manages device hub and `agent-device` versions automatically on itself and SSH hosts. Check versions in **Settings → Devices → Check versions**; update the remote T3 server to receive newer device tools.
