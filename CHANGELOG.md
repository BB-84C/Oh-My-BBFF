# Release history

## [Hub 0.10.4](https://github.com/BB-84C/Oh-My-BBFF/releases/tag/hub-v0.10.4) and Hub Admin 1.2.0

- On DSH 0.3, **Start with clean DSH + BBFF** now installs `oh-my-bbff@1.2.2` instead of requesting the unpublished `1.2.0` bundle. Existing profiles are unchanged.
- Hub and Door reuse their verified sign-in for health checks instead of creating a browser credential on each poll. They accept valid credential files up to 16 MiB.
- Hub Admin 1.2.0 is now available separately on npm. Hub still supplies the appropriate Admin package automatically: 1.2.0 on DSH 0.3 and 0.1.2 on DSH 0.2.2.

## [1.2.2](https://github.com/BB-84C/Oh-My-BBFF/releases/tag/v1.2.2) — DSH 0.3.0-rc.3 compatibility

- The bundle pins Widgets 1.2.1, Team 1.2.2, Memory 1.2.2 and Superpowers 1.2.0. SDK 1.2.1 is available separately.
- Team blocks `cua_run_code` calls from read-only roles even when DSH lists the tool. The separate Dreaming Resident can use only its review tools.

## 1.2.0 — DeepSeek Harness 0.3

- Requires DSH `>=0.3.0-rc.1 <0.4` and Node.js `^24.22.3 || >=26.13.1`. DSH 0.2.2 stays on the 1.1.x maintenance line. Hub 0.10.2 supports both DSH lines.
- The 1.2.0 component archives are available on GitHub Releases. npm continues to serve the 1.1.x line until the 1.2.x npm release.
- Hub bootstrapping a new DSH 0.3 profile with BBFF requires npm `oh-my-bbff@1.2.0` and will fail until that package is published. Existing profiles and manual tarball installs are unaffected.
- See the component changelogs and the GitHub Release notes for details.

## 1.1.1 — DSH 0.2.2 maintenance

- Pins Team 1.0.15. This line continues on `release/1.1.x`.
