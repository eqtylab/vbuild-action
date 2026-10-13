# Contributing to vbuild-action

## Development

The action is TypeScript in `src/`, bundled with [ncc](https://github.com/vercel/ncc)
into `dist/`, and a focused Rust CLI in `cli/`, bundled into `dist/cli/`.
**`dist/` is not committed on source branches**: CI builds it for release
tags and for `build/<branch>` refs (see [Builds](#builds)), so diffs only show source.

### Setup

```sh
npm ci
npm run build                      # dist/main, dist/post, and dist/cli
npm run typecheck
npm run format:check
npm run test:runtime
cd cli
cargo test --locked
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
```

Install Rust with rustup; `cli/rust-toolchain.toml` pins the toolchain and
components. Building the action runtime requires Linux x86_64, a C toolchain,
OpenSSL development libraries, `pkg-config`, `readelf`, and `ldd`. CI's Ubuntu
runners provide these prerequisites. `npm run build:action` builds only the JS
bundles; `npm run build:cli` builds and packages the CLI. Commit `cli/Cargo.lock`
when dependencies change, but never commit `cli/target/` or generated `dist/` on
source branches. The old checked-in `eqty-cli.AppImage` is no longer used.

The CLI depends directly on feature-selected Integrity crates, not `eqty-cli`
or `integrity-core-rs`. It includes only P-256 and VComp-notary signers, local
CID/statement storage, manifest operations, and in-toto signing used by the
action, plus the generic evidence attachment interface. Do not enable `all`
features or copy unrelated eqty-cli modules when extending it.

### Tests

- `cargo test --locked` exercises actual CLI subprocesses: hashing and
  `.cidignore`, manifest contents, statement IDs, bare and attached VC proofs,
  SLSA signatures, parent imports/merges, session isolation, and the notary HTTP
  protocol with a real P-256 signer. The mock notary does not test TEE hardware.
- [Test Action](.github/workflows/test-action.yml) runs the action from the checkout
  (`uses: ./`) in several configurations, including chained jobs.

Workflows that run the action from the checkout build it first with the local
[build action](.github/actions/build/action.yml):

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: ./.github/actions/build
  - uses: ./
    with: ...
```

### Builds

- **Branches**: the [Build branches](.github/workflows/build-branches.yml) workflow pushes
each source branch's latest commit plus the built `dist/` (including `dist/cli/`) to `build/<branch>`
  (force-updated on every push, deleted with the branch), so unreleased work can be tried as
  `uses: eqtylab/vbuild-action@build/<branch>`. Don't commit to `build/` branches.
- **Releases**: the [Release](.github/workflows/release.yml) workflow builds `dist/`,
  commits it on top of the chosen source commit and tags that commit. The release commit
  isn't on any branch; the tag keeps it, and its parent is the source commit. Stable
  releases are tagged automatically when a Prepare release PR merges; see
  [Preparing a release](#preparing-a-release).

## Changelog and releases

Maintain [CHANGELOG.md](CHANGELOG.md) as part of PR review and release
preparation, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
The action's Git tag is its release version; the npm package version in
`package.json` does not determine the action version.

### Pull requests

Add concise bullets under `Unreleased` for changes that affect action users:
inputs and outputs, provenance and manifest contents, signing and attestation,
runner requirements, and artifact behavior. Use the relevant category, creating
it only when needed:

| Category | Use for |
| --- | --- |
| Added | New capabilities |
| Changed | Updates to existing behavior |
| Deprecated | Features scheduled for removal |
| Removed | Features no longer available |
| Fixed | Corrected behavior |
| Security | Security fixes |

Include a PR link once available. Mark incompatible changes with **Breaking:**
and explain the required workflow migration. For dependency or bundled component
version changes, state both versions explicitly: `from OLD to NEW`, verified
against the relevant Git diff.

Internal refactors, tests, and typo fixes generally need no entry; explain the
omission in the PR description. Reviewers check that entries match the final
implementation and preserve other contributors' notes. Ordinary PRs do not
assign release versions or dates.

### Preparing a release

Releases are made by two workflows; nobody edits version headings or pushes tags by
hand.

**Stable releases (`vX.Y.Z`):**

1. Check that `Unreleased` covers everything since the previous stable tag and that
   the action test results on `main` are green.
2. Run [Prepare release](.github/workflows/prepare-release.yml) from the Actions tab
   with the version, e.g. `v0.15.0`. It runs
   [`scripts/release-changelog.mjs`](scripts/release-changelog.mjs), which moves the
   `Unreleased` entries into `## [0.15.0] - <today>`, leaves `Unreleased` empty and
   updates the comparison links, e.g.:

   ```markdown
   [Unreleased]: https://github.com/eqtylab/vbuild-action/compare/v0.15.0...main
   [0.15.0]: https://github.com/eqtylab/vbuild-action/compare/v0.14.0...v0.15.0
   ```

   It then runs `./scripts/check-changelog.sh` and opens a **Release v0.15.0** PR
   from `release/v0.15.0` with only that change. (The repository must allow GitHub
   Actions to create pull requests: Settings → Actions → General.)
3. Review the PR: the date, the entries, their order and the comparison links. Edit
   the branch if anything needs fixing. Checks don't start on their own for PRs
   opened by a workflow; if you want them, run Test Action on the `release/…` branch
   from the Actions tab, or close and reopen the PR.
4. Merge it. The [Release workflow](.github/workflows/release.yml) runs on that push
   to `main`, sees the new `## [0.15.0]` section has no tag yet, re-checks the
   heading and its notes, builds `dist/`, commits it, pushes `v0.15.0` and publishes
   the GitHub release. The notes are the `## [0.15.0]` section with each entry on one
   line ([`scripts/release-notes.sh`](scripts/release-notes.sh)), since release notes
   show every newline as a line break.

**Candidates and unofficial tags** (for example `v0.15.0-rc.1` or `v0.9.0-test`)
keep their changes under `Unreleased`; their GitHub releases are published as
pre-releases with a placeholder, so edit in any tag-specific notes. Run the
[Release workflow](.github/workflows/release.yml) by hand with the version and the
ref to build from.

Use the same manual run to retry a stable release whose section is already on
`main`. If a release was tagged but publishing its GitHub release failed, re-run the
failed run or run the workflow by hand with the version: either publishes the
release only, with the notes from the tag's own changelog. (A later push to `main`
doesn't, so deleting a release keeps it deleted.) A stable release older than the
newest stable tag isn't marked Latest.

Don't push release tags yourself: they would have no `dist/`, and the
[Changelog workflow](.github/workflows/changelog.yml) fails any tag without one.

Correct factual errors in published entries when needed, but retain history.
If a release is withdrawn, append `[YANKED]` to its heading and explain why.
