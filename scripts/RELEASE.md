# Exact local release packs

Run the package's current source checks and commit all generated release inputs first. Use Node 24.22.1 with npm 11.19.1 for byte-for-byte reproduction. From the repository root, choose a dedicated existing absolute artifact directory (not the checkout or drive root):

```sh
npm run release:pack -- memory <commit> <absolute-artifact-dir>
npm run release:verify -- memory <commit> <absolute-path-to-existing-tgz>
```

Selectors: `memory`, `team`, `widgets`, `superpowers`, `sdk`, `hub`, `hub-admin`, `umbrella` (the npm umbrella in `packages/oh-my-bbff`), and `root` (the repository-root bundle). Keep `root` and `umbrella` packs in separate directories because they share a filename.

The release command archives one pinned Git commit with `core.autocrlf=false`, packs its files offline without rebuilding the package, and compares every regular archive member with its committed blob using `git hash-object --no-filters`. It takes file modes from Git instead of the host filesystem, preserves npm's portable member order and timestamps, and writes portable gzip bytes. It copies the archive out only after the checks pass, refuses to overwrite an existing artifact, and prints the commit, package version, member count and SHA-256. `release:verify` checks the blobs and the canonical archive format without modifying an existing candidate. Pack from Git rather than the working tree, and do not publish a repacked tarball over a version already released.

Keep the separate native/consumer acceptance gate: the blob check detects byte transformations and stray files, not functional plugin activation. These commands do not install or publish anything.

## Windows Hub native gate (development workspace)

Run from the `Oh-My-BBFF` checkout inside the DSH plugins workspace:

```powershell
$main = (git rev-parse refs/heads/main).Trim()
node scripts/test-hub-run.mjs
node scripts/hub-win-gate.mjs $main main
```

The gate evaluates the exact Git commit, not the working tree. It uses the pinned offline registry inputs and Tailscale trap already stored in the workspace; those are read-only, not copied as evidence. The native suite is serial. When sharing the workstation, start from a BelowNormal shell and defer during high load.

The tracked runner supersedes the Windows gate entrypoints left under the historical cross-platform artifacts. Use one fixed label per lane. For the same commit and label it reuses one run: the current and prior gate records and required logs live in `evidence/`, the exact source archive, fixture DSH homes, install trees, and generated packages live in `payload/`. The runner checks custody, then discards only its owned payload in `finally` even on test failure. An exclusive run lock and no-follow cleanup protect in-flight runs and external junction targets. `--keep-payload` explicitly opts out for debugging; a later run can replace that verified debug payload. If custody cannot be proven, the runner refuses to reclaim or reuse the payload. Never reuse a legacy evidence directory by renaming it into this layout.

The outer runner uses a shared npm/pnpm cache in `.dsh/artifacts/_shared-cache/hub-gate`, separate from evidence. Native fixtures that deliberately test their own package stores use the disposable payload only; old suites are not edited during exact-commit verification. The runner prints the four hygiene numbers and fails normal closure for evidence over 500 MiB / 20,000 files or containing package/cache trees. Dedicated release packs are made by the commands above, not by retaining temporary native gate packs.
