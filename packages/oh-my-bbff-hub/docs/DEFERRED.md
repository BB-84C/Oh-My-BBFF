# Deferred Hub features

These are **not yet implemented** in the first multi-profile acceptance. The Hub UI should say so instead of showing a nonfunctional control.

| Not yet | Why deferred | What it needs |
| --- | --- | --- |
| Reassign a populated workspace | Changing the lookup alone leaves native records and scheduled work in the old profile. | An offline scoped move of the workspace, session ownership metadata, Team bindings, and schedule rows, with rollback after new writes. |
| Delete a profile pinned by an active partition | Moving a pinned root would invalidate the approved activation and block unrelated profiles at Hub reboot. Unused unpinned profiles can now be moved to recovery storage. | Undo the active partition before deleting a pinned profile, then apply a new partition without it. A direct reseal must update approval, arming, custody, and launch bindings as one recoverable operation. |
| Configure Dreaming from Hub | The worker is the only writer, and its existing route and session must remain intact during the first move. | Versioned owner-only worker commands for settings, route changes, rotation and candidate review, with readback and rollback. Status and pause/resume are in scope now. |
| Select a workspace automatically when opening DSH | A stock instance has no supported workspace deep link. The existing BBFF bridge accepts a session ID, not a workspace selection. | A supported native navigation contract, reviewed session ownership checks and real browser proof across profiles. |
| Edit the Tailscale hostname in Hub | Changing authority affects trusted hosts, cookie scope and multiple Serve routes. | A validated hostname/TLS preflight, diff and exact scoped Serve transaction, plus coordinated identity and restart handling. |
| Undo after stock escape has populated the legacy workspace root | A real isolated Apply, access check and Resident review passed; Undo Prepare then refused to overwrite workspace records in the stock escape root. The records' provenance was not established. | Distinguish reconstructed session metadata from independent stock writes, then verify a non-overwriting merge that preserves both. Do not weaken the existing guard. Rehearse committed Undo, re-plan, injected failure, and real repair-agent handoff afterward. |

## Addressed in 0.3.1: preserve native storage sidecars

Production Prepare rejected a native `.<uuid>.tmp` orphan. The read-only inventory also found the legacy whole-unit `session_projcache.json`, and the operator set those files aside without deletion. Prepare now skips recognized native temp orphans and the legacy projection bootstrap source rather than reading or copying them. The original root retains their bytes when it is renamed into frozen custody. Unknown authoritative inputs and unsafe aliases still block the switch.

The preceding Undo and repair acceptance remains deferred for the forward cutover. Do not advertise it as a tested fallback. Use the installed [recovery guide](RECOVERY.md) for an interrupted switch and keep all frozen roots, original profiles and receipts.
