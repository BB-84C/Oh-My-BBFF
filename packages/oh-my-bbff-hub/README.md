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

## Optional settings

Use `$DSH_HOME/hub.config.json` before setup. This file is optional. It is not generated or modified by setup. Relative overlay paths are relative to the DSH home.

```json
{
  "profile": "web",
  "hubPort": 3079,
  "legacyPort": 3080,
  "gatePort": "auto",
  "heapMiB": 4096,
  "overlayFiles": ["overlays/my-profile.patch.yml"]
}
```

- `profile`: managed Web application profile. `--profile` takes precedence at setup.
- `hubPort`: loopback onboarding port. Defaults to `3079`.
- `legacyPort`: old DSH port checked before installing. Defaults to `3080`.
- `gatePort`: loopback browser gate. Defaults to an allocated port. Use a number to keep a fixed port.
- `heapMiB`: optional Node heap limit. Omit to use Node defaults.
- `overlayFiles`: ordered DSH `--patch` files applied after the profile. The Hub does not edit them.

The Hub reads the service settings captured by setup, not changes made later to the input file. Uninstall and run setup again to change the configuration.

## Optional remote access

To allow Tailscale authorities, add a `tailscale` object with your tailnet `hostname`, `hubHttpsPort`, and optionally `webHttpsPort` (defaults to `443`) before setup. Use `dsh bbff-hub remote plan` for the exact `tailscale serve` mappings and `dsh bbff-hub remote status` to verify them after applying the displayed commands. **Setup and uninstall never modify Tailscale.** Remove any Serve mappings you applied when you no longer need them. This feature uses a separate device gate and does not import a previous pairing store.

For first phone sign-in, issue a code with `dsh bbff-hub pair "My phone"`. Enter it on the published Hub page, then select **Open**. A signed-out request is sent to pairing, never to a native DSH token.
