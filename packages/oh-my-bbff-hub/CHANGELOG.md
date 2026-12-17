# Changelog

## 0.10.4

- Hub and Door reuse their own verified sign-in for each running generation when checking health, instead of creating a new DSH browser credential on every poll. Opening an instance still obtains a separate browser sign-in.

## 0.10.3

- Hub and Door now read valid DSH credential files up to 16 MiB. Growing browser sign-in records no longer cause a false unhealthy status or prevent Open when the file exceeds 1 MiB.
- On DSH 0.3 (including `0.3.0-rc.3`), **Clean DSH + BBFF** installs the published `oh-my-bbff@1.2.2` umbrella. The escape profile still uses the bundled Hub Admin `1.2.0`. Existing profiles and the DSH 0.2.2 installation path are unchanged.

## 0.10.2

- Turn **Open from paired devices** on or off in an instance card on the local Hub. The Hub updates its published addresses and Door routes and shows the HTTPS-to-local-port mapping for your remote access tool. A running instance may need an explicit restart to trust its new external hostname. Hub never restarts the instance for you or configures an external proxy.

## 0.10.1

- Allow up to 180 seconds for a cold DSH instance to respond. Recheck the same process at the deadline so a late but authenticated endpoint can complete startup. Report a verified early process exit immediately and still refuse an endpoint that cannot be authenticated.

## 0.10.0

- Clean Bootstrap selects the BBFF umbrella and escape Admin for the verified DSH runtime: BBFF `1.1.0` / Admin `0.1.2` for DSH 0.2.2, or BBFF `1.2.0` / Admin `1.2.0` for DSH 0.3. Profile setup status reuses observed release information instead of probing DSH every time the page refreshes.
- `dsh bbff-hub setup --runtime-node <path> --runtime-entry <path>` rebinds stopped managed instances and the Dreaming worker without replacing the Hub or Door service carriers. Failed verification retains the previous binding.
- Before starting DSH 0.3, Hub checks the selected Node executable against `^24.22.3 || >=26.13.1` and explains when the executable is too old.
- The model catalogue chooses the native endpoint for the verified DSH release (`session/modelCatalog` on 0.2.2, `models/catalog` on 0.3), instead of treating an unavailable catalogue as a missing model.

## 0.9.5

- Replacing an installed plugin from a local archive now shows **Restart needed to apply**. DeepSeek Harness can report a live update while an existing plugin still uses assets from the previous version. The Hub saves the archive and keeps the instance running until you choose **Restart to apply**.

## 0.9.4

- Automatically assigned Hub instance ports use the first free port in 3081–3112 instead of an OS-assigned ephemeral port. Existing assignments are retained. On Windows the Hub skips excluded TCP ports. If a selected port is in the OS dynamic range, the review explains the risk without blocking it. To change a stopped instance’s saved port, use **Connections → Change connections → Instance listening ports**, then review and apply the change.

- Creating a profile from base now reserves its listening port before initializing the native profile or installing bundles. If the Hub port band is full, the operation leaves no partially created profile.

- Move a workspace directly into a new stopped profile, without starting it just to initialize storage. A blocked review shows its reason and, when known, what to do next.

## 0.9.3

- Incomplete profile creation can be verified and adopted, or moved to recovery without a registered instance. Create receipts retain bounded native verification diagnostics. Choose Move when the requested folder is already registered.

## 0.9.2

- Unavailable Team role tiers appear once as a non-blocking Hub notice. Profile and Dreaming cards list only their own model launch blockers.

## 0.9.1

- A paired browser no longer gets stuck on the pairing page. On a fresh navigation without credentials, the Hub gives the browser one chance to send its existing cookie before asking to pair again.

## 0.9.0

- Support Linux with a systemd 254+ user manager and lingering enabled. Use local ext4, XFS, Btrfs, ZFS, or F2FS storage. Tested on Ubuntu 24.04 / systemd 255.
- Support macOS 15 or newer on Apple silicon. Tested on macOS 15.8 and 26.5 with Node 24 and 25 and DeepSeek Harness `0.2.2-rc.5`. Intel Macs are untested.
- On Windows, Open now waits up to three seconds for the same running instance instead of immediately returning an error while it starts.
- Open becomes available only after the Door is routing the current instance. This removes an occasional error page right after an instance showed READY.
- Upgrading to 0.9.0 replaces the Windows Door once. Instance connections briefly disconnect and then reconnect while managed DSH processes stay running. Before downgrading, run `dsh bbff-hub setup --rollback-door` while 0.9.0 is still installed, then downgrade.

- Fix repeated **Copy my Web, then reset it** on Windows and Linux: after Undo, park the previous work template at an unused sibling path and Apply again. Hub still verifies the restored Web profile and the completed Undo receipts before a new transfer.
- Verify the profile storage root before starting Hub-managed DSH. On Windows, the existing refusal now says that Hub could not verify a separate storage root for the profile. The refusal condition is unchanged.

## 0.8.13

- Check the next model configuration before replacing a running instance. If a provider required by the default model or Dreaming is missing, keep the current instance running and explain what to fix.
- Warn about unavailable providers in Team role tiers without blocking startup. Stop and uninstall are not blocked by model configuration.

## 0.8.12

- Carry the previous owning profile’s archive choices when adding or moving a workspace. Replace any automatic archive bits at the destination for sessions whose owner changes.
- Workspace changes require any installed Widgets to support the new archive behavior. Compatible Dreaming runtimes receive verified work profile storage and routing when launched.
- Remove the obsolete Not yet available card. When workspace Open cannot be verified, show the manual route through Processes.

## 0.8.11

- A starting Hub reports that it is not ready rather than asking a signed-in browser to sign in again before its grant store has loaded.
- Keep Web and clean-profile setup use the same fast Scheduler handoff as the profile switch, without waiting for the next minute trigger.

## 0.8.10

- After an approved switch or Undo, the existing Scheduler wrapper can start the next Hub as soon as the old process exits. The minute trigger remains the fallback. Ordinary stops, uninstalls and crashes do not use the immediate handoff.
- Switch reviews explain the automatic reconnect and how long to allow for a small setup. A pending control connection no longer keeps an approved switch waiting for the old Hub to exit.

## 0.8.9

- Keep Web copies use their own storage even when launched directly with `dsh <copy>`. Hub can repair an older copy’s missing storage patch once, after verifying that the copy and any unknown writers are stopped.
- Explain custom-root refusals and when Web will hide a new folder’s sessions. A switch that cannot preserve existing Keep Web copies is refused before any changes.

## 0.8.8

- After **Keep Web**, add a folder to a copied profile and start it directly. The copy uses its own verified storage root and session routing. The kept Web profile retains its original storage, entry, and Dreaming Resident if configured.
- Show when the Door has not yet verified a new listening port instead of reporting a port conflict. Profiles still waiting for storage isolation say so.

## 0.8.7

- Keep **Undo** available after normal profile use. Routine Widgets and Memory projections no longer count as profile edits. User files and legacy catalog choices remain protected, and decision inbox answers still return with the restored Web profile.
- Report when a changed profile closes Undo without marking the running setup unhealthy.

## 0.8.6

- Complete **Copy and reset Web**. Keep the original profile in custody, preserve the native storage directory when switching to the new work template, and give stock Web the old entry.
- Hold all ordinary launches if a switch or its partition receipt is incomplete, contradictory, or unreadable. Undo preserves allowed current state and refuses to overwrite independently changed profile files.
- Bound setup's DSH endpoint proofs across profiles and upgrade phases. Retry a transient delay with per-profile progress, but stop immediately if the endpoint contradicts the saved process birth or launch generation.

## 0.8.5

- Skip escape admin provisioning when the installed bundle and its credential grant already verify. Provisioning and repair still require the stopped-profile and writer checks.
- Keep native bundle order and patch rows when copying an existing profile. Compare the effective set when reviewing changes from a base, without removing independently added plugins.
- Give work profiles display names, register a new folder or move an existing workspace, and reuse plugins already selected in local profiles.
- Explain when a possible writer prevents profile removal. Enable the clean template with BBFF 1.1.0.
- Document that a single-entry relay is outside Hub’s product scope.

## 0.8.3–0.8.4

- Replace automatic external route management with declared public addresses and editable Hub and Door listeners. Preserve existing addresses and pairing during migration.
- Keep the default Door unchanged. Opt in to the newer Door for LAN or multiple public origins. Require explicit acknowledgement before using unencrypted HTTP addresses.
- Report actionable Start refusals and preserve the reason for a generation replacement. Retry transient verification failures with bounded backoff.

## 0.8.0–0.8.2

- Move workspaces and their schedules between work profiles. Move unused profiles into recoverable storage and restore them stopped.
- Verify interrupted operations before clearing their recovery holds. Preserve independent workspace and schedule changes when undoing a switch after escape use.
- Keep the current setup without restarting instances when switch Undo is no longer needed.
- Open authorized workspace and session links through compatible Widgets. Manage Dreaming from the local Hub through a compatible worker.

## 0.7.x

- Add the optional loopback-only escape admin bundle, per-profile bundle inspection and upgrade impact previews, and revocable local browser sign-ins.
- Display the last Dreaming run and its outcome. Verify the pinned admin bundle and native package-store identity on setup and repair.

## 0.5.x–0.6.x

- Move the instance proxy into the independent Door so Hub-only restarts do not interrupt instance connections.
- Add setup for existing Web profiles and work-profile templates. Reuse saved workspace ownership rules through compatible Widgets.

## 0.2.x–0.4.x

- Add Windows setup, status, pairing and uninstall commands, and an offline switch to separate profile storage roots.
- Verify managed processes by native birth identity and endpoint handshake. Add direct local Open and reduce background process scans.
