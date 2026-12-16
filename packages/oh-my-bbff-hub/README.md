# Oh-My-BBFF Hub

The Hub supervises DeepSeek Harness Web instances under a scheduled task on Windows, a systemd user service on Linux, or a user service on macOS. A fresh default setup starts only the stock `web` escape hatch on port `3080`. An existing single-instance installation remains unchanged until an explicitly approved offline partition cutover. The Hub requires Node 22+ and DSH 0.2.2-rc.2 or newer.

On **Linux**, use an npm-installed DSH, a reachable **systemd 254+ user manager** with lingering enabled, and local ext4, XFS, Btrfs, ZFS, or F2FS storage. Setup checks these requirements before installing anything. For an older systemd, such as the default on Ubuntu 22.04 or Debian 12, use [DSH without Hub](https://github.com/BB-84C/Oh-My-BBFF/blob/main/README.md) or upgrade the operating system.

On **macOS**, use macOS 15 or newer on Apple silicon and Node.js 24.9 or newer. Tested on macOS 15.8 and 26.5 with Node 24 and 25 and DeepSeek Harness `0.2.2-rc.5`. Intel Macs are untested. Run `setup` from Terminal while signed in to the desktop.

## Install and start

```sh
dsh plugin --profile bbff-hub add oh-my-bbff-hub
```

Stop your existing DSH process and any launcher that would restart it, then run:

```sh
dsh bbff-hub setup
```

Open the complete one-time link from the command within 60 seconds. The Hub is the only sign-in entry. Select an instance’s **Open** button to enter its Web UI. For later sign-in, visit the local Hub directly and choose **Continue**. Never paste a launch link or pairing code into logs or chat.

The dedicated `bbff-hub` profile only dispatches these commands. Do not install application bundles into it. The managed DSH profile defaults to `web` and can be selected with `dsh bbff-hub setup --profile NAME`. Setup refuses to start if another DSH may own the same storage or if an expected port is occupied. It does not stop or adopt an existing process. Running setup on a verified healthy installation prints a new sign-in link without installing or launching a duplicate.

```sh
dsh bbff-hub status
dsh bbff-hub pair "My phone"
dsh bbff-hub uninstall
```

Uninstall disables the owned registration before stopping its verified DSH and Hub processes. It then removes the scheduled task. DSH user data and configuration are retained. Repeated uninstall returns an uninstalled status without touching another process.

## Upgrade Hub without restarting DSH

From Hub 0.2.2 or later, update the bundle in the **same** command profile and restart only the Hub:

```sh
dsh plugin --profile bbff-hub add oh-my-bbff-hub
dsh bbff-hub setup
```

For a local release, use `file:<absolute-tarball-path>` instead of the package name. Do not run uninstall or stop the managed DSH for this upgrade. The command verifies the registered task, drains the old Hub, and checks that the new version is managing the same DSH process. It refuses a DSH generation that cannot be verified. The Hub dashboard reconnects while the management process reloads. With the independent door (0.5+), existing instance traffic stays connected during Hub-only upgrades. The first upgrade from 0.4.x transfers the instance listeners once and can briefly interrupt connections. Upgrading or restarting the door itself can also interrupt them. If the restart cannot be verified, run `dsh bbff-hub status` before trying again. Do not start a separate DSH process.

### Change the managed DSH runtime

After upgrading Hub itself, stop all managed profiles and the Dreaming worker, disable instance auto-start, and finish any pending recovery. Keep both runtime installations available and stop other DSH processes that may own the same data. Take a coherent offline backup before changing DSH or BBFF versions.

```sh
dsh bbff-hub setup --runtime-node "<absolute Node executable>" --runtime-entry "<absolute npm DSH bin.js>"
```

This checks the selected Node and DSH before restarting Hub. The saved Hub and Door service registrations are not switched to the new runtime; only managed DSH launches and native profile operations use it. No managed instance or worker is started by this command. Success returns JSON with `previousRuntime`, `runtime`, `nodeVersion`, `hubPid`, and `doorPid`. `dsh bbff-hub status` reports the committed `runtime` after a rebind.

A failed verification leaves the previous pair bound and managed DSH stopped; Hub itself can remain stopped. If the command was interrupted and status reports `runtimeRebindPending`, repeat the command with an explicit pair to recover. To switch back, pass the previous pair to the same command after restoring the appropriate offline data and plugin versions. Rebinding does not migrate storage or change installed bundles, and it does not make newer writes readable by an older DSH.

When adopting a running process saved by a pre-0.4 Hub, the recorded Windows start time must match the live process, even if its browser handshake would succeed. Some old WMI timestamps can disagree after a daylight-saving change. If the process otherwise looks like the saved instance but the start time disagrees, Hub shows **Blocked** rather than adopting it, routing to it, or stopping it. Verify the original launcher and process identity before recovering. If downgrading to 0.3.x when live identity is uncertain, stop the managed instances safely before replacing Hub.

Hub 0.5.2 passes the approved workspace ownership rules to Widgets 1.0.9+ when launching a work profile listed in the verified cutover. Widgets archives foreign sessions in that instance’s native archive and labels their owner without moving session files. Stock escape, Dreaming, work profiles without compatible Widgets, and profiles created after the cutover receive no policy. Activating the overlay requires restarting each affected DSH instance. A downgrade or missing policy does not undo previous native archives.

The door reserves all configured instance ports even when a profile is stopped, including the stock escape slot on `3080`. For a manually launched fallback, choose an unused port, for example `dsh web --port <other>`. Do not launch another process against storage already used by a managed profile.

Setup adds the removable `oh-my-bbff-hub-admin` bundle to an eligible stopped escape profile. If the exact bundle and its grant already verify, setup leaves both in place. Stop the escape before running setup if provisioning or repair is needed. Its bearer is stored by DSH in the shared `.credentials.yaml`, readable by processes running as the same OS user. Treat that account as the security boundary. The `plugin_apply_live` tool lets an escape agent apply a reviewed plugin change without a human click. A `planId` proves the agent reviewed an exact version, not that a person approved it. The tool does not grant build-script approvals or stop or restart instances.

Before downgrading below Hub 0.8.1, restore every profile in recovery storage and move any reassigned workspaces back to their pre-upgrade profiles. Resolve any holds before downgrading: older Hub versions do not understand the resolved recovery receipts. They also ignore **Keep this setup** and can offer Undo again; do not use that Undo action.

Before downgrading to an earlier Hub that does not recognize the admin bundle, stop the escape and run `dsh plugin --profile <escape-profile> remove oh-my-bbff-hub-admin`. Follow the existing door rollback sequence if necessary. For a downgrade to 0.6.5 after revoking a legacy Local operator sign-in, first run `dsh bbff-hub setup --rollback-door` on 0.7.2 to remove the old door task and retire its revoked legacy row. Then perform the downgrade and sign in locally again.

**On Windows, upgrading to 0.9.0 replaces the door once (about 8 seconds of disconnection, then clients reconnect).** The managed DSH processes stay running. Before downgrading, run `dsh bbff-hub setup --rollback-door` while 0.9.0 is still installed.

**Upgrading to 0.7.0 replaces the door once to enable revocable local sign-ins.** The managed DSH processes stay running. Reopen an interrupted local instance from Hub. Then future Hub-only updates do not replace the door.

**Upgrading to 0.6.4 replaces the door once.** Connections through the door may briefly disconnect, although the managed DSH processes stay running. Later Hub-only changes do not require replacing the door.

Before downgrading below 0.6.3, run `dsh bbff-hub setup --rollback-door` **while 0.6.3 or later is still installed**. Earlier builds cannot verify the short door directory IDs. The command drains the door and unregisters its task without stopping DSH. After it confirms that the public ports are free, add the pinned older bundle and run `dsh bbff-hub setup`. This rollback briefly interrupts instance connections. Use the same removal sequence while a 0.5.x bundle is still installed if downgrading from it to 0.4.x.

For Hub 0.2.1 on Windows, first run `dsh bbff-hub uninstall`, then install the new bundle and run `dsh bbff-hub setup`. Version 0.2.1 holds the package directory open. This one-time upgrade restarts DSH and leaves your configuration and session data in place.

## Set up work profiles from the Hub

**Keep Web copies can start on their own verified storage.** Other staged profiles stay stopped until Hub can verify their storage binding.

On the local Hub page, **Keep Web** leaves your existing Web profile unchanged, keeps its URL and ability to start, marks it as the template, and creates a clean recovery profile with a separate port and storage root. The original Web keeps using its default storage root and cannot start if another running instance uses that root. Stop the current managed instance explicitly if the review lists it as a blocker. The Hub reloads after the change without starting a new DSH process. First setup for a customized Web opens this review instead of starting Web as the recovery instance.

**Create a profile** can use an eligible existing Web profile or clean DSH. Copying re-adds the source's native dependency specs and keeps its patch bytes as-is, but does not copy sessions, workspace or schedule data, or other profile-local state. Linked dependencies, relative file dependencies, junctions, and patch rows that point into the source profile are refused. Created profiles stay stopped and unassigned. With **Keep Web**, create a copy, optionally choose **Add a folder**, then **Start** and **Open**. No separate switch is needed. Hub verifies the copy’s own storage root, while Web keeps its original root and any configured Dreaming Resident. If another work profile is running, stop it before adding a folder so both profiles reopen with the same routing rules.

**Copy and reset Web** uses the same local switch review as an existing multi-profile migration. It copies the verified Web composition into a work template, moves ownership of the existing workspace and Schedule data to that template, and gives stock Web the old entry. Review both browser origins and the planned downtime before preparing. The original profile and native storage preimage stay in custody. Provider settings defined only in Web follow the template. Stock Web uses the native default, so confirm that its model credential is available before relying on it. Undo carries current inbox and supported preference changes and merges independent native workspace and Schedule edits. If a protected profile file changed, choose **Keep this setup** instead of overwriting that change.

**Clean DSH + BBFF** creates a separate work template from the pinned compatible BBFF release. It does not reset an existing Web profile.

## Open workspaces and manage profiles

On the local Hub page, choose **Workspaces → Open** on a workspace’s row. Expand the default profile’s workspace group if needed. Direct workspace Open requires a verified switch to multi-profile and Widgets 1.0.15 or newer in the target work instance. If that instance was already running before it received Hub navigation, restart the **target instance** to load it. **Processes → Open** opens the profile without selecting a workspace. The Hub page does not list individual sessions.

In **Profiles**, open a work profile to review removal into recovery storage or change its Hub display name. The display name does not change its native profile ID. In **Dreaming → Manage**, a running compatible worker lets the local owner review model and schedule settings, candidates, and rotation. See [current limitations](docs/DEFERRED.md) for how these controls differ from native DSH behavior.

## Optional settings

Use `$DSH_HOME/hub.config.json` before setup. This file is optional. It is not generated or modified by setup. Relative overlay paths are relative to the DSH home.

```json
{
  "profile": "web",
  "hubPort": 3079,
  "instancePort": 3080,
  "heapMiB": 4096,
  "overlayFiles": ["overlays/my-profile.patch.yml"]
}
```

- `profile`: managed Web application profile. `--profile` takes precedence at setup.
- `hubPort`: loopback onboarding port. Defaults to `3079`.
- `instancePort`: loopback instance address, not another sign-in entry. Defaults to the stock Web address on `3080`. Existing single-instance settings using `gatePort` are still read. In the multi-profile topology, distinct ports are persisted for the other instances and the escape slot is protected.
- `heapMiB`: optional Node heap limit. Omit to use Node defaults.
- `setupTimeoutSeconds`: how long setup waits for DSH to be ready, from 5 to 1800 seconds (default `90`). A verified DSH that is still booting stays running after this deadline. Check `dsh bbff-hub status` or the Hub page.
- `overlayFiles`: ordered DSH `--patch` files applied after the profile. The Hub does not edit them.

The Hub reads the service settings captured by setup, not changes made later to the input file. A verified uninstall releases the old ports and profile binding. You can then change the configuration and run setup again.

The scheduled service uses the current Windows user's Task Scheduler logon environment. It does not copy variables set only in the shell that ran setup. Manage required provider and MCP credentials through your normal DSH credential configuration or your Windows user environment. The managed process starts in `$DSH_HOME/hub/runtime/<profile>` rather than inheriting the shell's working directory. The DSH workspace selected in the UI is separate from this process working directory.

## Recovery when status or uninstall refuses

1. Do not start DSH another way until `dsh bbff-hub status` confirms `installed:false`. Look at `lastStartupError`, or read `$DSH_HOME/hub/logs/hub.log` if status itself failed.
2. Inspect `$DSH_HOME/profiles/bbff-hub/hub-registration.json` for the exact per-home `taskName`. The task name starts `Oh-My-BBFF-Hub-`. Before any manual recovery, compare the task's action and registration against the saved home. Disable only that verified task so it cannot restart the Hub. Never stop processes by name.
3. Compare `instances.<profile>.process` in `$DSH_HOME/hub/state.json` and `id` in `$DSH_HOME/hub/run/windows-service.json` with current Windows process metadata. `Get-CimInstance Win32_Process -Filter 'ProcessId=<saved PID>'` shows creation time, command line, and executable for that exact PID. If a process exists but the birth or another identity field does not match, do not signal it. If the Hub cannot verify a live child or descendant, inspect the reported PID before proceeding.
4. Prefer retrying `dsh bbff-hub uninstall`. Only after confirming the task is absent, both saved processes are gone, and all Hub and child ports are free, archive stale Hub runtime receipts if they still block setup: `hub/state.json`, `hub/run/windows-service.json`, and `profiles/bbff-hub/hub-registration.json`. Leave `hub.config.json`, overlays, DSH profiles, and sessions untouched.

## Recover a held profile cutover

On Linux, the Apply or Undo hand-off can take around 30 seconds after several automatic service restarts.

If verification fails before the first write, cancel from the local Hub. After a write, the Hub holds the affected profiles offline. Use the isolated repair assistant and the [recovery guide](docs/RECOVERY.md). Do not start another work DSH or replace newer data with an old backup. A completed switch has a separate **Undo**.

Before downgrading below Hub 0.8.12, resolve all recovery holds in the local Hub. Do not downgrade while an Add or Move is held for recovery. Older Hub versions do not know about every profile a new receipt can hold.

## Optional remote access

Hub listens on this computer by default. Declare the addresses you use to reach Hub and its instances in `connections.public`; Hub does not discover, test, or change routes in your network or reverse proxy. Keep DSH backends and private service ports on loopback. If you expose a Hub or Door listener through a proxy, preserve the browser Host and Origin. Configure TLS on your proxy for HTTPS addresses. Upgrading an existing setup preserves its previously declared addresses, listening ports, and device grants. A single-entry relay is not a Hub product feature.

On the computer that runs the Hub, run `dsh bbff-hub pair "My phone"`. Open the displayed Hub address on your phone, enter the single-use code within five minutes, and select the instance’s **Open** button. Unauthenticated browser visits to a multi-profile instance address return to the Hub to sign in. Separate addresses keep browser storage separate, not pairing credentials. A port change on the same hostname does not revoke pairing, but old bookmarks and address-specific browser storage do not move.

A paired phone can see status, open published instances, and start, stop, or restart managed instances. View and revoke devices in the local Hub. Pairing stays valid on the server until revocation, and normal use renews the persistent browser cookie. A browser that clears site data, or has not used the Hub or an instance for more than 400 days, may need to pair again. Revoking a device signs it out and closes its active instance connections.
