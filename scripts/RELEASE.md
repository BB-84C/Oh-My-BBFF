# Exact local release packs

Run the package's current source checks and commit all generated release inputs first. Use Node 24.22.1 with npm 11.19.1 for byte-for-byte reproduction. From the repository root, choose a dedicated existing absolute artifact directory (not the checkout or drive root):

```sh
npm run release:pack -- memory <commit> <absolute-artifact-dir>
npm run release:verify -- memory <commit> <absolute-path-to-existing-tgz>
```

Selectors: `memory`, `team`, `widgets`, `superpowers`, `sdk`, `hub`, `hub-admin`, `umbrella` (the npm umbrella in `packages/oh-my-bbff`), and `root` (the repository-root bundle). Keep `root` and `umbrella` packs in separate directories because they share a filename.

The release command archives one pinned Git commit with `core.autocrlf=false`, packs its files offline without rebuilding the package, and compares every regular archive member with its committed blob using `git hash-object --no-filters`. It takes file modes from Git instead of the host filesystem, preserves npm's portable member order and timestamps, and writes portable gzip bytes. It copies the archive out only after the checks pass, refuses to overwrite an existing artifact, and prints the commit, package version, member count and SHA-256. `release:verify` checks the blobs and the canonical archive format without modifying an existing candidate. Pack from Git rather than the working tree, and do not publish a repacked tarball over a version already released.

Keep the separate native/consumer acceptance gate: the blob check detects byte transformations and stray files, not functional plugin activation. These commands do not install or publish anything.
