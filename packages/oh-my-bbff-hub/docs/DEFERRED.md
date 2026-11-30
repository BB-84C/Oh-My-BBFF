# Deferred Hub features

These are **not yet implemented** in the first multi-profile acceptance. The Hub UI should say so instead of showing a nonfunctional control.

| Not yet | Why deferred | What it needs |
| --- | --- | --- |
| Reassign a populated workspace | Changing the lookup alone leaves native records and scheduled work in the old profile. | An offline scoped move of the workspace, session ownership metadata, Team bindings, and schedule rows, with rollback after new writes. |
| Delete a profile | A running instance, base template, mapped workspace, or pending task may still depend on it. | A verified native deletion path, dependency checks, an explicit confirmation, and safeguards for shared session and memory data. |
| Configure Dreaming from Hub | The worker is the only writer, and its existing route and session must remain intact during the first move. | Versioned owner-only worker commands for settings, route changes, rotation and candidate review, with readback and rollback. Status and pause/resume are in scope now. |
| Select a workspace automatically when opening DSH | A stock instance has no supported workspace deep link. The existing BBFF bridge accepts a session ID, not a workspace selection. | A supported native navigation contract, reviewed session ownership checks and real browser proof across profiles. |
| Edit the Tailscale hostname in Hub | Changing authority affects trusted hosts, cookie scope and multiple Serve routes. | A validated hostname/TLS preflight, diff and exact scoped Serve transaction, plus coordinated identity and restart handling. |
