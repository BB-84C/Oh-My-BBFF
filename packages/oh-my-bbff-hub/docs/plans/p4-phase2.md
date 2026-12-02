# Hub P4 follow-up: six designs for review

Approved design; finish Phase 1 before implementation. Implement and gate individually in order: #3 → #2 → #5 (with Widgets bridge) → #9 → #12. Item 10 is outside product scope. Keep the product CLI to `setup`, `uninstall`, `status`, and `pair`. Hub UI shows one action and its consequence, not a migration console. Every data change is scoped to verified Hub-owned roots. No production rehearsal, owned model changes, hidden automatic repairs, or periodic process spawns.

## 2. Reassign a populated workspace

**Design.** In Workspaces: pick workspace → pick work profile → confirm. Preview the normalized workspace identity, source and target, and whether both need a brief stop. Move the exact workspace record, its workspace-bound schedules and the ownership rule, not files beneath `sessions/`. Reuse the established `workspace.json` / `schedule.json` partition readers and same-volume staging. Use the existing longest-prefix matcher and session header/declared working directory; leave nested mappings to other profiles in place. Team bindings are shared-home, keyed to session identity: preserve their records and verify they resolve in the destination rather than inventing profile-specific copies. After confirmation, Hub stops the named source and target, verifies both writers are gone, filter-copies these records by workspace path, commits the rule, then starts both. Work already in progress must finish or be explicitly stopped before the pair is drained. Refresh the launch-only foreign-session policy on the involved instances through their next supervised launch; if unaffected profiles would otherwise disagree, refuse the preview or name and confirm the additional affected profiles before writing.

**Failure.** Stale mapping, unprovable source/target, ID/path conflict, unknown task ownership, or live writer → no write. Once both stores are offline, commit a preimage and a small transaction receipt before renaming staged roots into place. If interrupted after write, keep affected profiles closed and link the recovery manual; `status` checks the two roots, ownership and a single schedule owner. To move back, run the same reassignment action in reverse with a fresh preview and current data. Preimages and the receipt exist only for interrupted-move recovery; there is no special undo path.

**Acceptance.** Move a real populated workspace with multiple sessions, native tasks and Team bindings between two working instances. The target can open sessions with their original Team identities, the source currently archives them, a due task fires once in the target only, untouched workspaces are unchanged, and no shared root has two writers. Verify byte-unchanged session logs until intentionally writing, successful reassignment back after new writes (moving their current state), stale preview cancellation, and fault-after-first-write recovery via `status` plus the manual.

## 3. Delete a profile

**Design.** Local owner selects a stopped profile and explicitly confirms **Move to recovery storage**. Recheck the profile revision, held process births, operations, current and default/template references, workspace assignments, and whether any unresolved profile-bound storage/schedule would lose an owner. Protect the escape, the private worker and command profile. Rename the verified profile directory into same-volume Hub escrow. Record its original name and relevant Hub metadata with the receipt, then remove its active catalog and routes. If restore is the same path in reverse, expose one Restore action on the escrow entry. It reuses that receipt, requires an unoccupied name and valid references, and restores stopped. Otherwise document restoration in the recovery manual and expose the status check only. Do not recursively delete or move shared session files.

**Failure.** Return named dependencies (running, template, mapped, pending, unverified, name occupied). Never stop, unmap, or choose a new default as part of delete. After interruption, expose the escrow entry through recovery and fail closed rather than creating an empty replacement. Restore never overwrites a reused name.

**Acceptance.** Exercise each refusal on real profiles, then delete a safe stopped profile and prove exact directory/tree hashes in escrow, no active entry or door route, unchanged shared files and peers, and successful stopped restore. Inject an interruption between rename and state write and verify recovery without data loss.

**After #12: Keep this setup.** Offer this one-time action only while the switch can still be undone. Confirm that it ends switch Undo, then convert the current profiles and storage roots into ordinary registered profiles. Hide Undo and reject old Undo plans after that transition. Profiles are no longer pinned and use the same deletion checks and Restore action. Do not add resealing machinery or restart unrelated profiles.

## 9. Edit the remote port

Only Hub and Door listening ports and declared public addresses are configurable here. Hub never discovers or edits routes in a proxy. Existing callers keep their configured origin and pairing.

## 12. Undo after the escape hatch has been used

**Design.** Extend the existing exact reverse merge, not the gate that assumes escape use was derived-only. Compare the frozen legacy root, authoritative work roots, and stock escape root. Stock rows projected from shared session headers remain non-authoritative. Preserve distinct new workspace edits, schedules, pins and archives using their domain keys and three-way preimages. Normalize legacy duplicate projections by proven path/session membership, not generated workspace IDs. Shared logs and Team bindings stay in place. Preserve the physical stock root and the original per-profile data in existing same-volume escrow. Use the same preview/confirm and `status`/recovery flow; do not introduce a second Undo UI.

**Failure.** An edit on both sides to the same authoritative field, ambiguous folder alias, overlapping task identity, or conflicting session ownership names the conflict and blocks before writes. Unknown store versions and unproved writer custody block. Never resolve by wall clock or last writer. After the exact proof is accepted, a partial rename fails closed; the recovery manual uses the sealed preimage and `status` checks.

**Acceptance.** In isolated real DSH, use escape to open/create sessions and add stock workspace/task state while work instances also make distinct changes. Quiesce; Undo preserves both sides and tasks have one owner. Test same-field conflict before any write, no two writers, unchanged shared bytes, and interrupted rename with repair. Existing no-use/reference-only Undo still passes.

## 5. Deep links: Hub side

**Design.** Reuse Hub's existing Open ticket and the same explicitly authorized instance route. Links encode a verified workspace ID or session ID, never a client-provided upstream URL. Resolve the owning profile from Hub workspace mapping and bounded native session metadata; honor a private/worker scope rather than exposing it to a work instance. The same-Hub Open ticket returns the authorized destination with `#bbff-open=` plus percent-encoded JSON: exactly `{v:1,kind:'workspace',workspaceId}` or `{v:1,kind:'session',sessionId}`. Use bounded native IDs only, never paths or URLs. Hub resolves workspace paths to the exact destination's registered ID before minting the ticket. The Widgets bridge consumes the fragment once after load, rechecks native ownership, then calls `uiWorkspace.openWorkspace(workspaceId)` or `uiWorkspace.openSession(sessionId)`. If the profile or route isn't ready, show the existing fixed state and wait for the normal lifecycle choice. Do not auto-start or take the wrong profile's writer lock just because a link was visited.

**Failure.** Unpaired visitors go through Hub's normal authentication without leaking the session path/token; restore the opaque intent only after resolving and authorizing it again. Reject unknown, ambiguous, expired, denied, or cross-origin intents. A wrong-profile link routes to the verified owner or explains why it cannot open; do not fall back to another instance. Keep separate port/origin storage.

**Acceptance.** In a real browser, click workspace and session links for two profiles and verify the exact workspace/session is opened on the expected independent origin. Include stale session, stopped target, session owned by a different profile, and unauthorized paired-session access. Existing Open still works and intent is consumed only once on the destination.

## 10. Relay — not a product feature

A single-entry relay is outside Hub’s product scope. An owner-machine setup would be separate local configuration and is not planned now. Hub only uses the public addresses the operator declares.
