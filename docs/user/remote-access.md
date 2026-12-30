# Remote access

Drive T3 Code from your phone, browser (`app.t3.codes`), or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## T3 Connect (recommended)

T3 Connect links your host to your other devices without router port-forwarding. When a device can reach the host over your LAN or Tailscale, the desktop and mobile apps connect directly instead, which is faster and allows attachments up to 2 GB. This needs no setup. On Windows, allow T3 Code when Windows Firewall asks.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **T3 Connect**. Closing the desktop app's last window stops its local server unless you turn on **Settings → Labs → Keep running in tray** on Windows or Linux; then T3 Code keeps running in the system tray until you choose **Quit** from the tray icon. Use the [background service](./background-service.md) for unattended access.
- **CLI / headless host**: Run `t3 up` (or `t3 connect` / `t3 up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `t3 status [--json]`.
- **Other devices**: Sign in to the same T3 Connect account. Every environment on the account is added and connects by itself. To leave one out on a device, switch it off or remove it in **Settings → Environments**. A removed environment stays removed on that device until you add it again or sign out.

On Linux, **Keep running in tray** needs a desktop with a system tray. Without one, closing the window quits T3 Code.

While T3 Code is hidden in the tray, it can still notify you when a thread finishes or needs you. If notifications are off, choose **Turn on notifications** next to the setting.

### Add a machine without signing in on it

On the machine you want to add, run this command with a verified email address on your T3 account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
t3 connect --for you@example.com
```

Save the code the command prints. You can close the terminal. In the T3 Code desktop app, click the T3 Connect notification to review the request. The machine supplies its own name. Only select **Add machine** if the code matches the one you saved. The background service connects it automatically.

Closing the notification, selecting **Not now**, or rejecting a request mutes join notifications for this account on this desktop for 24 hours. Requests made during that time stay silent. To turn off these notifications, go to **Settings → General → Notifications → T3 Connect join requests**.

To review pending requests on any signed-in device, open your account menu → **T3 Connect**. Requests last up to 7 days and can expire earlier if the list fills up. If your request disappears before you approve it, run the command again and compare the new code.

Run `t3 connect request status` to check progress or `t3 connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments** (on mobile, open it and tap its name; tap its icon to change that), run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Approve new devices

By default, any device signed into your T3 Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `t3 auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `t3 auth connect-device revoke <code>`.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `t3 up --lan` (background service) or `t3 serve --lan` (foreground), then run `t3 pair` to generate a QR code / pairing URL (`t3code://pair` opens directly in the desktop app).
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint (T3 Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Sign in with your own identity provider

A server can let devices sign in through an OpenID Connect provider instead of a
pairing code. Register the server as a confidential client whose redirect URI is
`https://<server>/api/auth/oidc/callback`, then start it with:

| Variable                         | Value                                                                                                                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T3CODE_OIDC_ISSUER`             | The provider's issuer URL. Unset turns sign-in off.                                                                                                               |
| `T3CODE_OIDC_CLIENT_ID`          | The client id.                                                                                                                                                    |
| `T3CODE_OIDC_CLIENT_SECRET_FILE` | A file holding the client secret.                                                                                                                                 |
| `T3CODE_OIDC_REDIRECT_URI`       | The redirect URI above. Its origin is the address devices pair with.                                                                                              |
| `T3CODE_OIDC_REQUIRE`            | Claims the ID token must carry, as `claim=value` separated by commas. An array claim must contain the value. Required.                                            |
| `T3CODE_OIDC_LABEL`              | The provider name on the sign-in button. Defaults to the issuer's host.                                                                                           |
| `T3CODE_OIDC_RETURN_ORIGINS`     | Comma-separated web origins of other T3 Code servers, and app schemes such as `t3code://`, that may receive a sign-in. The server's own origin is always allowed. |

The pairing page then shows **Sign in with** the label. In **Add environment** on
web and desktop, type the host and the button appears; the desktop app signs in
in a window of its own. On mobile, leave the code empty and tap Connect. A
sign-in pairs the device the way a pairing link does, so its session shows in
`t3 auth session list` with the subject `oidc:<sub>`, and you revoke it the same
way. Like a session from a pairing link, it stays valid while the device keeps
using it and ends after 30 days without use.

When such a server stops accepting the desktop or mobile app, for example after 30
days away or after reinstalling the mobile app, the app signs in again on its own,
in a hidden window on the desktop and a brief sign-in sheet on mobile, as long as
the provider recognizes the device without asking. If the provider needs your
input, sign in through **Add environment** with the same host. Revoking the
device's session on the server lets it sign in again the same way; to keep it out,
turn the environment off on that device or stop the provider from accepting it.

Once a browser or the mobile app is connected to one such server, it also signs in
to the environments that server [links to](#link-another-environment), without a
click, as long as the provider recognizes the device without asking. A sign-in that
needs your input is skipped for a day. On mobile, open the environment in
**Settings → Environments** and choose **Linked environments**: **Add to this device** signs in to
one by hand. A removed
environment comes back while another one still links to it, so turn it off instead
to keep it off a device.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, T3 Connect). T3 Code learns LAN and Tailscale routes from any host that has T3 Connect or network access on. It reconnects over the route that worked last, then moves to a higher-priority route once that one is connected, so switching never interrupts your session. Reorder or add routes in **Settings → Environments** (**Add route**). On mobile, open the environment and hold a route to drag it; tap a route for its address and to remove it.

Routes T3 Code finds for a machine you added through T3 Connect still sign in through T3 Connect. During a T3 Connect outage they keep working for up to a day on a device that is still signed in to your T3 account, if the device and the machine both run a version that supports this and the machine's tunnel is up. Otherwise they stop working within an hour. To make one independent, choose **Pair directly** on that route while you are connected through T3 Connect. The button appears only when the machine runs a T3 Code version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of T3 Connect, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

Auto balance starts each new thread on whichever linked machine has the most room for another
agent. A thread in a repository goes to a machine that has a project for that repository, or to
one that can clone it first; a Scratch thread can go to any of them. It needs
[Linked environments](#link-another-environment) between the machines: a machine places threads on the
machines it links to.

On web and desktop, open **Settings → Environments → Load balancing** to choose, for each machine,
whether it takes placed threads. Each machine starts at **Manual only**. Choose **Normal**,
**Prefer** to favor it, or **Less often** to reduce its share, and optionally an **agent limit**,
the most agents placement runs there at once. Each machine stores its own choice, so every device
sees the same one.

Placement scores each machine by how many more agents fit, counting free memory, the memory left
to the agents' systemd slice on Linux, idle CPU and the agent limit, and multiplies that by the
machine's preference. It skips a machine under memory pressure (Linux PSI of 20% or more, or a
macOS pressure level of warning or worse). A world thread only goes to a Linux machine that
serves that world, and a project thread prefers a machine that already has the repository. A
machine without it clones the repository first, borrowing objects from its worlds cache when it
has one, and copies the project's git-ignored env files such as `.env` from the machine you
started on. That takes a link with full access and a launch that may clone: yours from a session
that may write source control, or an agent's at full access in the default interaction mode. Otherwise Auto uses only machines
that already have the repository.

Choose **Auto** in the composer's machine picker to see where the thread would start, such as
**Auto → dev-hauke**. A new thread starts on Auto until you pick a machine or a branch, on the
phone too. Once sent, the thread opens on the machine it started on, and its header shows where it
runs and why; select it to see every machine placement weighed. Attachments go along to the
machine the thread starts on. A thread whose message refers to this machine, such as a terminal
or the preview, and one with an existing worktree or a local base branch, stays on this machine.

Placement also skips a machine while an update of T3 Code waits for it to go idle, so the threads
already running there can finish and the update can install; the header lists it as **is
updating**. A thread with nowhere else to go waits there and starts once the update is in. Threads
you start on that machine yourself still run there.

If the chosen machine has filled up by the time the thread arrives, placement tries the next one.
Only when no machine has room does the thread wait, on the best one, and it starts as soon as a
slot frees up there.
The composer shows **Waiting for room on** the machine, with **Start anyway** and **Cancel**; the
phone shows the same card. A turn in a Task World that has waited three minutes
[moves to a host with room](./worlds.md#move-a-thread-to-another-host). Agents start threads anywhere with `environmentId: "auto"`, and the CLI
with `t3 thread start --anywhere`.

### Switch groups of machines with modes

Modes switch several saved environments on or off at once, for example **Work** for an
employer's machine and **Personal** for your own. Create them in **Settings → Environments →
Environment modes** on web and desktop, or **Settings → Environments → Modes** on mobile, and
pick the environments each mode includes.

Choosing a mode switches on its environments and switches off environments that only other
modes include. **All environments** switches on everything any mode includes. Environments you
leave out of every mode keep their own switch. A switched-off environment disconnects and hides
its threads; its agents keep running on that machine. Switching an environment off on a phone also
asks it to stop sending that phone notifications until you switch it back on. A machine the phone
can't reach at that moment may keep sending them.

Switch modes from the menu at the bottom of the sidebar, from the command palette, or with
`mod+alt+o`, which cycles through your modes and then **All environments**. On mobile, use the
mode pill above the thread list, or the thread list menu on Android. Modes are saved separately
on each device. The desktop app's own local environment isn't part of modes.

## Open a remote project in your editor

When you view a server from another machine, the **Open** button in the thread
header opens the project in your local editor over SSH instead of launching an
editor on the server. Pick the editor from the dropdown next to the button; the
choice is remembered per browser. VS Code, VSCodium, Cursor, Zed and the other
VS Code forks with a remote SSH extension are supported.

The link uses a hostname the server advertises for itself. If your server uses a
non-default SSH port or user, set `T3CODE_REMOTE_OPEN_HOST` in the server's
environment to an alias from your `~/.ssh/config`, and the editor resolves the
port, user and key from there. Your SSH key must be authorized on the server.

### Machines that are often offline

T3 Code learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). T3 Code downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `t3 auth session revoke <id>`.
- If you open the T3 Code app on the host itself while a server started over SSH uses the host's default T3 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer T3 Code version is left running, and the app explains how to stop it.

## Switching threads on slow connections

T3 Code keeps recently viewed conversations available while it checks the server for newer
messages. Switching back to one of those conversations shows the saved messages immediately and
refreshes them in the background. A loading message appears only when that conversation is not
available on the device yet.

Offline, reconnecting, and failed-update messages still appear when saved conversation content is
visible. These messages describe connection freshness; they do not prevent you from reading the
saved conversation.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: T3 Code lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo t3 browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the T3 server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two T3 Code machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `t3 environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **Plain HTTP on a LAN**: A link can use a machine's plain `http://` IP address in a private range (`10.x`, `172.16–31.x`, `192.168.x`) when it is the only kind of address offered. If you also offer an HTTPS, Tailscale, or T3 Connect address, as picking a machine from the list does when it has one, the link uses only that and never falls back to plain HTTP. Forget an existing encrypted link before switching to plain HTTP. Plain HTTP to any other address or hostname is refused, except loopback and Tailscale addresses. If the server sends its requests through a proxy, add the exact LAN address to `NO_PROXY` (ranges like `192.168.0.0/16` don't work). Otherwise the link's credentials pass through the proxy unencrypted.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update T3 Code on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Review comments, terminal excerpts and page annotations come along when T3 Code is up to date on both machines. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update T3 Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one; on web and desktop this also shows what belongs to that computer, such as network access and its MCP address.

The switches below, such as **Require approval** and the managed tunnel, change every environment shown that allows it. A switch is off and says "Mixed" while environments differ; turning it on turns it on everywhere. Most phones can turn a tunnel off but not on again, so the app asks first.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one, ends unused pairing links, and breaks the links other machines have to these environments. The app names any environment where a client may still have access, so you can try again there. Clients that only look alike stay separate sessions, because T3 Code can't tell whether they are the same device. If a device you revoke is also listed as a separate client, revoke that one too.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair`, `t3 auth pairing create`, or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from T3 Connect**: Open your account menu → **T3 Connect → Deregister** (or `t3 connect unlink` / `t3 connect logout` on CLI hosts). Your other devices drop it the next time they check your account, and keep any connection you added another way. Restarting the machine does not add it back: link it again to do that. Idle tunnels are automatically cleaned up after 5–10 minutes offline and recreated on reconnect (hosts on older versions offline for 7+ days need an update first).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same T3 home, **Open in** still works locally).

## Troubleshooting

See [T3 Connect troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
