# Oh-My-BBFF Hub

The Hub runs one DeepSeek Harness Web profile under a per-user Windows scheduled task. It requires Node 22+ and DSH 0.2.2-rc.2 or newer. Lifecycle installation is supported on **Windows only**. The Hub does not install DSH or change your DSH credentials, profiles, sessions, or workspace data.

## Install and start

```sh
dsh plugin --profile bbff-hub add oh-my-bbff-hub
```

Stop your existing DSH process and any launcher that would restart it, then run:

```sh
dsh bbff-hub setup
```

Open the complete one-time link from the command within 60 seconds. The onboarding page shows the managed profile. Select **Open** to sign into its Web UI through the local gate. `dsh bbff-hub open` prints a fresh link. Never paste a link or pairing code into logs or chat.

The dedicated `bbff-hub` profile only dispatches these commands. Do not install application bundles into it. The managed DSH profile defaults to `web` and can be selected with `dsh bbff-hub setup --profile NAME`. Setup refuses to start if another DSH may own the same storage or if an expected port is occupied. It does not stop or adopt an existing process. Running setup on a verified healthy installation prints a new sign-in link without installing or launching a duplicate.

```sh
dsh bbff-hub status
dsh bbff-hub open
dsh bbff-hub pair "My phone"
dsh bbff-hub uninstall
```

Uninstall disables the owned registration before stopping its verified DSH and Hub processes. It then removes the scheduled task. DSH user data and configuration are retained. Repeated uninstall returns an uninstalled status without touching another process.

## Upgrade Hub without restarting DSH

With an existing managed installation, update the bundle in the **same** command profile and restart only the Hub:

```sh
dsh plugin --profile bbff-hub add oh-my-bbff-hub
dsh bbff-hub restart-hub
```

For a local release, use `file:<absolute-tarball-path>` instead of the package name. Do not run uninstall or stop the managed DSH for this upgrade. The command verifies the registered task, drains the old Hub, and checks that the new version is managing the same DSH process. It refuses a DSH generation that cannot be verified. The Hub and gate briefly disconnect while the Hub reloads, so browser connections may need to reconnect. If the restart cannot be verified, run `dsh bbff-hub status` before trying again. Do not start a separate DSH process.

## Optional settings

Use `$DSH_HOME/hub.config.json` before setup. This file is optional. It is not generated or modified by setup. Relative overlay paths are relative to the DSH home.

```json
{
  "profile": "web",
  "hubPort": 3079,
  "gatePort": 3080,
  "heapMiB": 4096,
  "overlayFiles": ["overlays/my-profile.patch.yml"]
}
```

- `profile`: managed Web application profile. `--profile` takes precedence at setup.
- `hubPort`: loopback onboarding port. Defaults to `3079`.
- `gatePort`: loopback browser gate. Defaults to `3080`, the stock DSH Web port, so existing bookmarks still work after setup. Use `"auto"` to allocate a free port, or set a different fixed port.
- `heapMiB`: optional Node heap limit. Omit to use Node defaults.
- `setupTimeoutSeconds`: how long setup waits for DSH to be ready, from 5 to 1800 seconds (default `90`). A verified DSH that is still booting stays running after this deadline. Check `dsh bbff-hub status` or `dsh bbff-hub open`.
- `overlayFiles`: ordered DSH `--patch` files applied after the profile. The Hub does not edit them.

The Hub reads the service settings captured by setup, not changes made later to the input file. A verified uninstall releases the old ports and profile binding. You can then change the configuration and run setup again.

The scheduled service uses the current Windows user's Task Scheduler logon environment. It does not copy variables set only in the shell that ran setup. In particular, the old mobile launcher supplied `DSH_MOBILE_INSTANCE`, `DSH_MOBILE_TOKEN`, `DSH_MOBILE_GATEWAY_PORT`, and, when available, `DSH_MOBILE_PICKER_UI`. Hub does not generate these values or perform a special `DEEPSEEK_API_KEY` registry lookup. Manage required provider and MCP credentials through your normal DSH credential configuration or your Windows user environment. The managed process starts in `$DSH_HOME/hub/runtime/<profile>` rather than inheriting the shell's working directory. The DSH workspace selected in the UI is separate from this process working directory.

## Recovery when status or uninstall refuses

1. Do not start DSH another way until `dsh bbff-hub status` confirms `installed:false`. Look at `lastStartupError`, or read `$DSH_HOME/hub/logs/hub.log` if status itself failed.
2. Inspect `$DSH_HOME/profiles/bbff-hub/hub-registration.json` for the exact per-home `taskName`. The task name starts `Oh-My-BBFF-Hub-`. Before any manual recovery, compare the task's action and registration against the saved home. Disable only that verified task so it cannot restart the Hub. Never stop processes by name.
3. Compare `instances.<profile>.process` in `$DSH_HOME/hub/state.json` and `id` in `$DSH_HOME/hub/run/windows-service.json` with current Windows process metadata. `Get-CimInstance Win32_Process -Filter 'ProcessId=<saved PID>'` shows creation time, command line, and executable for that exact PID. If a process exists but the birth or another identity field does not match, do not signal it. If the Hub cannot verify a live child or descendant, inspect the reported PID before proceeding.
4. Prefer retrying `dsh bbff-hub uninstall`. Only after confirming the task is absent, both saved processes are gone, and all Hub and child ports are free, archive stale Hub runtime receipts if they still block setup: `hub/state.json`, `hub/run/windows-service.json`, and `profiles/bbff-hub/hub-registration.json`. Leave `hub.config.json`, overlays, DSH profiles, and sessions untouched.

## Optional remote access

To allow Tailscale authorities, add a `tailscale` object with your tailnet `hostname`, `hubHttpsPort`, and optionally `webHttpsPort` (defaults to `443`) before setup. Use `dsh bbff-hub remote plan` for the exact `tailscale serve` mappings and `dsh bbff-hub remote status` to verify them after applying the displayed commands. **Setup and uninstall never modify Tailscale.** Remove any Serve mappings you applied when you no longer need them. This feature uses a separate device gate and does not import a previous pairing store.

For first phone sign-in, open the local Hub with `dsh bbff-hub open` and select **Pair a device**. On the phone, open the shown pairing page (or follow the link on the signed-out Web gate), enter the six-digit code within five minutes, then select **Open**. The code can be used once. You can also issue one with `dsh bbff-hub pair "My phone"`.

A paired phone can see status, open DSH, and start, stop, or restart the managed profile. The device list, code generation, and revocation are available only on the signed-in local Hub. Revoking a device signs it out and closes its active gate connections.
