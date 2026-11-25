# Oh-My-BBFF Hub

Standalone local supervisor for one installed DeepSeek Harness `web` profile. The Hub requires Node 22 or newer. DSH has its own Node requirement and is not installed by this package.

```text
oh-my-bbff-hub serve --dsh-entry <absolute-path-to-dsh-lib-bin.js>
oh-my-bbff-hub open
```

Open the complete link printed by `serve` or `open`. It expires after 60 seconds or one successful use. The onboarding page is loopback-only and lists the child status, memory alert, controls, and recent redacted logs. The first launch does **not** start DSH. Set `DSH_HOME` as for DSH, and let the Hub create its own files. Use a new home for experiments, not an active home. Never start a second DSH on the same home’s storage. If another DSH cannot be distinguished from a same-home instance, Hub refuses to start a replacement.

When the instance is READY, **Open** opens the native DSH interface in a new tab. The Hub exchanges the native launch token privately; the token is not returned to the browser. The Hub binding defaults to 3079 and does not claim native DSH ports 3080 or 3081. No proxy, mobile gateway, pairing, or multi-profile management is included.

## Windows interactive logon

From a stable installation, run the packaged `scripts/service.ps1` with `install`, then `start`. Installation initially leaves the current user's task disabled. `status` verifies the owned listener. `stop` disables the task first, then asks the Hub to drain and checks that it exited. `uninstall` performs the same stop and then deletes only the matching registration. Use the same home, port and executable arguments across calls. `oh-my-bbff-hub open` opens the local onboarding sign-in flow for a scheduled Hub. These commands do not adopt an unrelated native DSH installation.

macOS and Linux child lifecycle return `UNSUPPORTED`; `scripts/service.sh` is an **untested template renderer**, not a registration or installation action.

Stopping the Hub foreground process deliberately keeps its owned DSH child alive so a later Hub can adopt it. If you intend to stop both, use the onboarding Stop action and wait for `STOPPED` before closing the Hub. A live but unhealthy child and high memory both alert without automatic termination.
