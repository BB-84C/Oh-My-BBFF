# Profile bootstrap backend — proposed for review

Approved backend scope: Keep Web (A), template marking, and Create from an eligible profile or clean DSH. The clean BBFF source and C stay visible but disabled until a compatible umbrella is published; B stays off pending backup/restore review. The browser contract is the existing bootstrap UI API draft. Current partitioned installations keep their topology. Initial setup is separate from migration or workspace reassignment.

## Recommended first release

1. **Keep Web (owner default A).** Mark the existing Web profile as the template without touching its packages, patch, storage, or sessions. Offer a separate clean recovery profile from the installed DSH Web template. Allocate the actual new profile name against the native registry. Preview must report a live instance or existing bind as a blocker rather than stop anything. Reuse the assigned escape address only after explicit confirmation and verified release of its old custody. Verify the clean profile's own storage root before enabling its Start button; a separate profile name alone does not make its storage independent.
2. **Template and Create.** Keep a `templateProfile` preference separate from `defaultWorkProfile` and routing. Accept the three agreed Create sources: installed eligible Web profile, clean official DSH, and clean DSH plus an approved pinned BBFF catalog. Re-add the native dependency specs and copy `cordis.patch.yml` byte-for-byte. Never copy profile-local state, sessions, workspaces, schedules or credential files. Refuse linked/relative file dependencies, nested filesystem aliases and patches that would still reference the source profile; report offending row IDs. New profiles start stopped, unpublished, and unassigned. On an already partitioned installation, do not silently move the existing escape port or re-bootstrap production.
3. **Clean BBFF (C)** can use the same clean-source builder once reviewed package pins are available. **Copy and reset Web (B)** needs separate explicit review of backup and restore semantics before enabling its Apply button. It must prove the source and live-process preimage, preserve a restorable backup, and never stop Web implicitly. No archive or provider copying as a shortcut.

## Backend shape

- Reuse Hub's authenticated direct-local guard, operation receipts, and profile operation serialization. Implement read-only `GET /api/v1/profile-setup`, read-only Preview, confirmed Apply/Undo, template marking, and the additive `POST /api/v1/profiles` source form without breaking `fromBase`. No new public CLI command.
- Keep bootstrap metadata and recovery receipts in the private Hub directory. The setup revision covers relevant profile inventories, safe source composition, and template/escape decisions, not health polls. Plans are short-lived, bound to local session + exact preimages, consumed once, and checked again immediately before changes. A queued receipt is not success.
- Reserve and build new profiles using the native profile runner, then read back installed composition and canonical storage roots before publishing `ready`. No existing session or storage move. Undo only reverts the exact verified preimage; if any new profile has independently changed, report `UNDO_CONFLICT` and retain it. Do not recursively delete a profile or hide an ambiguous partial failure.

## Acceptance

Use isolated Windows homes with (a) customized Web, (b) no configured Web, and (c) an already partitioned Hub. For A, compare Web manifest, patch and storage bytes before/after; prove clean recovery and template can be used without a shared writer root. For each Create source, verify the effective bundle list and stopped/unassigned state, no credential/assignment/schedule copy, and durable restart readback. Verify paired-browser denial, read-only preview, stale/conflicting plans, partial write/Undo rules, and the owner-visible round trip from the native Hub page.

The manifest's `bootstrapBbffVersion` is the sole umbrella pin. It is `null` in this release, so C and the clean BBFF Create source cannot apply. Do not point it at the retired-Scope umbrella.
