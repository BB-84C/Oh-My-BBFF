# Changelog — oh-my-bbff

## 1.2.2 — DeepSeek Harness 0.3.0-rc.3 compatibility

- Pin Widgets 1.2.1, Team 1.2.2, Memory 1.2.2 and Superpowers 1.2.0. The GitHub root and npm bundle use the same exact versions.
- Team rejects `cua_run_code` calls from read-only roles. DSH can still show the tool name in the model request. The separate Dreaming Resident uses a native tool root constrained to its private review tools.

## 1.2.0 — DeepSeek Harness 0.3

- Install Widgets, Team, Memory and Superpowers at exactly 1.2.0. The 1.2.x line requires DSH 0.3.0-rc.1 or later in the 0.3 line. DSH 0.2.2 users should stay on the 1.1.x maintenance line.
- Scope remains retired and is not included. The separately installed Hub continues to support both DSH lines.

## 1.1.0 — shared storage across profiles, Hub-split Dreaming, Scope retired

- **Team 1.0.14:** hiring, rebinding and applying a formation update Lead runtime context without rewriting the system prompt. Concurrent profiles preserve shared Team changes, and roster and activity reads reuse a validated snapshot. Strict read-only roles deny verified native tools without an effect classification. Consumers can subscribe to changes to refresh Team views.
- **Widgets 1.0.18:** BBFF opens from a conversation tab or the right sidebar’s new-tab Start page. BBFF settings remain in the left sidebar. Routing changes preserve the owning profile’s archive choices. Work profiles share settings, notes and exposure preferences under the SDK lock, and session views follow native events rather than relying on polling alone.
- **Memory 1.0.16:** the Memory panel recognizes DSH’s native AGENTS.md instructions and reports the verified budget on the tested versions. Dreaming skips sessions manually archived by their owner and skips the review if a required archive registry cannot be verified. Unarchiving resumes at the saved checkpoint. The Hub can run Memory in work profiles and the Dreaming Resident in a separate worker, with serialized shared writes, a per-wake admission budget, review history and local settings. A failed or interrupted rotation restores the retained Resident instead of falling back to the global model.
- **Superpowers 1.0.1:** declares shared-home compatibility to the Hub. Superpowers reads skills from the bundle and writes nothing to the shared DSH home.
- **SDK 1.0.4:** verifies native DSH integrations by package content. PID locks publish complete owner records atomically, legacy empty locks recover after a bounded delay and a repeat identity check, and home path aliases resolve to one canonical directory while profile storage still resolves to that profile's own directory.
- **Scope is retired from the family.** The bundle no longer installs `oh-my-bbff-scope`, so upgrading from 1.0.4 removes it from the profile. The separately published Scope 1.0.1 package is not updated in this release.
- **New packages in this release, not bundle members:** `oh-my-bbff-hub` 0.8.12 (Windows per-user supervisor and command bundle, first npm release) and `oh-my-bbff-hub-admin` 0.1.2 (loopback-only Hub management MCP for an escape profile). Install them on their own; the bundle neither installs nor requires them.
- Requires DeepSeek Harness 0.2.2-rc.2 or newer. Tested on 0.2.2-rc.2 and 0.2.2-rc.5. The bundle adds no tools, cards or settings of its own.

## 1.0.4 — decision inbox card, header badge, Memory archive

- **Team 1.0.5:** the decision inbox arrives with its redesigned card: the pending count in the card header, numbered questions with folded reference material, native-style choices and an inline written answer, a pinned submit bar that names how many answers will be sent, history, and a clear notice when a question is withdrawn. The read route moved out of the /api prefix to /oh-my-bbff-team/decisions, and reconnects keep the last answers and drafts on screen instead of blanking the card. A team 1.0.4 was prepared but never published, so this is the first team release after 1.0.3.
- **Widgets 1.0.5:** a registered card can report a header badge through the optional setBadge(value, { tone, title }), so a count stays visible while the card is collapsed. The contract runtime is unchanged.
- **SDK 1.0.2:** CONTRACT.md and index.d.ts document the setBadge seat.
- **Memory 1.0.5:** archiving works across volumes through an EXDEV fallback with a verified copy, and a session observation cancelled while waiting releases its lease.
- Scope and Superpowers stay at 1.0.0. Requires DeepSeek Harness 0.2.2 or newer. The bundle adds no tools, cards or settings of its own.

## 1.0.3 — Widgets 1.0.4, Scope 1.0.1

- **Widgets 1.0.4:** the Scope panel builds its catalog from cached attributions instead of re-deriving one per row, and a diagnostics-only ledger update no longer rebuilds the whole catalog view. Opening the panel with a large tool catalog is noticeably faster (the measured collect dropped from about 22 ms to under 4 ms), and repeated rows are no longer decoded one by one. Panel content is unchanged.
- **Scope 1.0.1:** its vendored copy of the family contract was brought up to the current SDK release. Behaviour is unchanged.
- The other members stay at their current versions: Team 1.0.2, Memory 1.0.4, SDK 1.0.1 and Superpowers 1.0.0. Requires DeepSeek Harness 0.2.2 or newer. The bundle adds no tools, cards or settings of its own.

## 1.0.2 — Widgets 1.0.2, Team 1.0.2, Memory 1.0.4, SDK 1.0.1

- **Widgets 1.0.2:** the sidebar no longer slows down as the session catalog grows (the catalog ledger decides admission from per-row deltas instead of rebuilding the whole document on every observation), the MCP completeness note no longer crashes the panel, and the advanced settings sections (高级设置) open again for Team, Scope and Memory.
- **Team 1.0.2:** hydrating members and scanning their sessions now honors the session-read budget. A session log larger than 30 MB that has not been written for 7 days is skipped and recorded in the team ledger instead of being decoded, so the team panel stays responsive on a long history.
- **Memory 1.0.4:** fixes a deadlock in the Dreaming Resident session rotation. A resident that reaches the context limit now continues on a fresh session with a short handoff note, and a wake that had to be deferred for rotation is re-delivered instead of being lost. Memory also applies the session-read budget, so cold oversized logs are never decompressed.
- **SDK 1.0.1:** the family contract publishes the session-read policy (defaults, ranges and helpers), so third-party modules can apply the same rule to their own reads.
- Scope and Superpowers stay at 1.0.0. Requires DeepSeek Harness 0.2.2 or newer. The bundle adds no tools, cards or settings of its own.

## 1.0.1 — Team 1.0.1

- Pins `oh-my-bbff-team` to 1.0.1, which ships the Orchestrator tree-activity and job-kill fix, actionable position refusals, and the Team card's session-mode switch now driving native Agent Teams. The other four packages stay at 1.0.0.
- Requires DeepSeek Harness 0.2.2 or newer. The bundle adds no tools, cards or settings of its own.

## 1.0.0 — first public release

- First public release of the `oh-my-bbff` meta bundle. It installs and enables the five family packages together: `oh-my-bbff-widgets`, `oh-my-bbff-team`, `oh-my-bbff-memory`, `oh-my-bbff-scope` and `oh-my-bbff-superpowers`, each pinned exactly to the same 1.0.0 release.
- Requires DeepSeek Harness 0.2.2 or newer.
- The bundle adds no tools, cards or settings of its own. All of its effect is one loader patch that inserts the five plugin rows with the same ids and `inject` lists their own packages use, so a mixed install converges on one row per plugin.
- This release supersedes the earlier 0.0.1 name reservation for this package.
