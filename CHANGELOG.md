# Changelog

Notable changes to vbuild-action are recorded here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
See [CONTRIBUTING.md](CONTRIBUTING.md#changelog-and-releases) for PR and release
instructions.

Only official stable versions (`vX.Y.Z` tags) receive versioned sections.
Candidate, unofficial, and branch builds have no separate entries; upcoming
changes stay under `Unreleased`.

This changelog covers stable tags starting at `v0.1.0`. Historical entries were
backfilled from Git history on 2026-09-10. Dates use the annotated tag's tagger
date where available, otherwise the tagged commit's committer date, in each
record's original timezone; they are not verified GitHub publication dates.

## [Unreleased]

## [0.18.0] - 2026-11-10

### Added

- `parent-output-cids` output: the comma-separated CIDs of the parent jobs'
  outputs that this job's computation takes as inputs. A chained step can
  recognize an artifact a parent already registered instead of describing it
  again.

### Changed

- `cosign-image` now signs keyless by default: a Sigstore certificate for the
  job's GitHub identity, uploaded to Rekor, so the signature names the
  repository and workflow. The job needs `permissions: id-token: write`.
  Set `cosign-signer: notary` for the previous behavior (the job's notary key,
  no Rekor upload unless `cosign-tlog-upload: true`).

### Fixed

- Rerunning a failed job no longer leaves its failed attempt in the run. Children
  chain onto the rerun's output, and the run-wide manifest drops the failed
  attempt's records. Before, both attempts appeared, and a child could chain onto
  the failed one, because the newest artifact was picked by ID, which doesn't
  follow upload order.

## [0.17.0] - 2026-11-04

### Added

- `cosign-image` signs a registry image with cosign and attests the job's manifest
  to it when the job ends, through the notary's key, so no OIDC token or key
  secret is needed. `cosign-attestations` attaches more files, such as scan
  results, to the same image. Nothing goes to the public Rekor log unless
  `cosign-tlog-upload: true`.

### Changed

- The vbuild CLI moved to [eqtylab/vbuild](https://github.com/eqtylab/vbuild/tree/main/cli).
  The action bundles a published build of it, pinned by digest, instead of building
  `cli/`. The `vbuild-cli` wrapper on `PATH` and its commands are unchanged.

## [0.16.0] - 2026-10-27

### Added

- `output-image` registers a container image built in the job as the build output,
  identified by its image ID, instead of a path.
- `output-asset-type` and `output-metadata` set the build output's asset type and
  add metadata fields from a JSON file written during the job.

### Fixed

- A single-file build output is registered as a `Binary` asset instead of `File`,
  a type the viewer doesn't know and showed as Unknown.

### Changed

- Replace the bundled `eqty-cli.AppImage` with a focused `vbuild-cli`, built from
  Rust source in this repository and included in `dist/cli/` only on build refs
  and release tags. It uses the Integrity crates directly, with P-256 and
  VComp-notary signers enabled and no dependency on `eqty-cli` or its core crate.
  Each action invocation now uses a private session instead of the shared
  `~/.eqty-cli` store. State manually placed in that old store is no longer
  included in the manifest.

### Added

- Expose a session-bound `vbuild-cli` wrapper, `input-cid` and `vbuild-cli` outputs,
  and `VBUILD_INPUT_CID`/`VBUILD_SESSION` for later steps. `output add` registers
  named embedded reports as additional computation outputs; `credential add`
  verifies and registers independently issued credentials in the final manifest.
  `credential issue` signs and registers caller-supplied typed claims with the
  invocation's signer; scanner schema and policy validation stay with the caller.
  The workflow-facing wrapper permits only these append operations and `input add`.
  Original main-step evidence is preserved from a digest-checked baseline when
  finalizing, and existing session records reject conflicting writes. The
  `IdentityAttestation` type is reserved for the notary's own credentials. The
  session lives under `RUNNER_TEMP`, is root-owned with `sudo: true`, and is
  removed together with the action's other temporary files when the post step ends.

### Fixed

- Recover the shared run manifest from immutable per-job artifacts when concurrent
  final jobs race to publish. Retries retain previously collected records and
  verify the complete published union, including contexts and blobs.

## [0.15.0] - 2026-10-06

### Added

- Short viewer links on VBuild runners with a link service
  (`VBUILD_LINK_SERVICE_URL`): the first job of a chain asks the service for a
  link to the run's `<artifact-name>` artifact and posts it in its summary; it
  shows each job as it finishes, so later jobs don't add summaries (unless their
  manifest couldn't be merged into it). Jobs fall back to embedding the
  manifest in the link when there is no service or it fails.
  ([#20](https://github.com/eqtylab/vbuild-action/pull/20))
- `link-service-url` input to override or turn off (`off`) the link service
  (`https://`, or `http://` to a cluster Service only).
  ([#20](https://github.com/eqtylab/vbuild-action/pull/20))
- **Short links require `permissions: id-token: write`** on the job that posts
  them (the first job of a chain): it proves its repository and run to the link
  service with a GitHub Actions OIDC token (audience `vbuild-link-service`), and
  never sends its `GITHUB_TOKEN`. Without the permission the job warns and embeds
  the manifest in the link, as without a link service.
  ([#20](https://github.com/eqtylab/vbuild-action/pull/20))
- `parent-jobs` input to chain jobs in a workflow into a single manifest: each
  listed job's manifest is downloaded from the current run and imported, and its
  final outputs are linked as inputs to this job's computation.
  ([#19](https://github.com/eqtylab/vbuild-action/pull/19))
- Each job also uploads its own manifest as `<artifact-name>-<job>`, and merges
  it into the `<artifact-name>` artifact, which now holds the union of every
  vbuild job's manifest in the run.
  ([#19](https://github.com/eqtylab/vbuild-action/pull/19))
- A changelog and contributor instructions for documenting PRs and releases.
- A CI check requiring a changelog heading for official stable action tags,
  skipping candidate and unofficial tags.

### Changed

- **Breaking:** source branches no longer contain the built `dist/`, so they can't
  be used as action refs. Release tags are built by the Release workflow and work
  as before; to try an unreleased branch, use its CI-built copy,
  `eqtylab/vbuild-action@build/<branch>`.
  ([#19](https://github.com/eqtylab/vbuild-action/pull/19))

### Fixed

- Keep the Sigstore bundle in the manifest when Rekor reports a duplicate entry
  after sigstore-js retries an upload: the bundle is rebuilt from the existing
  Rekor entry instead of being skipped.
  ([#19](https://github.com/eqtylab/vbuild-action/pull/19))

## [0.14.0] - 2026-09-05

### Added

- Include a standalone `sigstore-bundle.json` in the uploaded artifact when a
  Sigstore bundle is created, for verification with `cosign verify-blob --bundle`.
  ([#17](https://github.com/eqtylab/vbuild-action/pull/17))
- Include `vbuild-outputs.json` with the manifest CID, Rekor log index and ID,
  and bundle filename so downstream jobs can read them from the artifact.
  ([#17](https://github.com/eqtylab/vbuild-action/pull/17))
- Declare `manifest-cid`, `rekor-log-index`, `rekor-log-id`, and `viewer-url`
  action outputs, populated during the post step after regular job steps finish.
  ([#17](https://github.com/eqtylab/vbuild-action/pull/17))

## [0.13.0] - 2026-06-22

### Fixed

- Retry GitHub OIDC token retrieval with backoff before Sigstore signing, and
  report nested error causes to help diagnose intermittent post-step failures.
  ([d7ccb38](https://github.com/eqtylab/vbuild-action/commit/d7ccb38))
- Continue after Rekor reports an equivalent entry already exists, skipping
  Sigstore bundle registration instead of failing the job on that conflict.
  ([d1d85ea](https://github.com/eqtylab/vbuild-action/commit/d1d85ea))

## [0.12.0] - 2026-03-05

### Added

- An optional `sudo` input to run all `eqty-cli` commands with elevated
  privileges in both the main and post steps; defaults to `false`.
  ([#12](https://github.com/eqtylab/vbuild-action/pull/12))

## [0.11.0] - 2026-03-04

### Added

- An `embedded-output-blobs` input accepting comma- or newline-separated
  filenames to store and embed matching build output files in the manifest,
  including files found recursively within output directories.
  ([#11](https://github.com/eqtylab/vbuild-action/pull/11))

## [0.10.0] - 2026-02-13

### Added

- Optional Sigstore signing and Rekor registration of the SLSA DSSE attestation,
  with the Sigstore bundle embedded in the manifest. Enable `sigstore: true`
  together with `slsa-provenance: true` and grant the job `id-token: write`
  for GitHub OIDC token access.
  ([#10](https://github.com/eqtylab/vbuild-action/pull/10))

### Changed

- **Breaking:** SLSA provenance creation is now opt-in and defaults to off.
  Set `slsa-provenance: true` to retain the attestation produced automatically
  by v0.8.0 and v0.9.0.
  ([#10](https://github.com/eqtylab/vbuild-action/pull/10))

## [0.9.0] - 2026-02-13

### Changed

- Add the GitHub run ID, run attempt, and run URL to computation metadata, and
  name the SLSA attestation subject `build_output` instead of `TODO`.
  ([#9](https://github.com/eqtylab/vbuild-action/pull/9))

## [0.8.0] - 2026-02-12

### Added

- Generate a signed SLSA provenance v1 DSSE attestation for the build output
  using GitHub workflow and repository metadata, register it as a computation
  output, and embed the attestation blob in the manifest.
  ([#8](https://github.com/eqtylab/vbuild-action/pull/8))

## [0.7.0] - 2026-01-14

### Changed

- Include hidden files and directories in CID computation, and write
  `.cidignore` to exclude `.git/` and `.cidignore` itself from the repository
  CID. This replaces any existing `.cidignore` in the workspace.
  ([#5](https://github.com/eqtylab/vbuild-action/pull/5))

## [0.6.0] - 2026-01-12

### Changed

- **Breaking:** Rename inputs to `signer`, `soft-key`, and `artifact-name`.
  Update workflows using `signer_did`, `soft_key`, or `artifact_name` to the
  corresponding new names.
  ([#4](https://github.com/eqtylab/vbuild-action/pull/4))

### Removed

- **Breaking:** Remove the `create_did` input. Remove it from workflows and use
  `signer: vcomp-notary` or `signer: soft-key` with a supplied `soft-key` instead
  of asking the action to generate a new software key.
  ([#3](https://github.com/eqtylab/vbuild-action/pull/3))

## [0.5.0] - 2026-01-10

### Added

- Software-key signing through `signer_did: soft-key` and the `soft_key` input,
  importing a supplied hex-encoded secp256r1 private key.
  ([#2](https://github.com/eqtylab/vbuild-action/pull/2))

## [0.4.0] - 2026-01-10

### Added

- A VBuild Viewer link in the workflow summary, carrying the compressed
  manifest for viewing build provenance.
  ([#1](https://github.com/eqtylab/vbuild-action/pull/1))

## [0.3.0] - 2026-01-07

### Added

- An `artifact_name` input to customize the uploaded manifest artifact name;
  defaults to `vbuild-manifest`.
  ([1c2a68a](https://github.com/eqtylab/vbuild-action/commit/1c2a68a))

## [0.2.0] - 2026-01-06

### Added

- Support for `signer_did: vcomp-notary`, creating a signing DID backed by the
  runner's local VComp notary service.
  ([a927132](https://github.com/eqtylab/vbuild-action/commit/a927132))

## [0.1.0] - 2026-01-05

### Added

- Initial action using the bundled `eqty-cli` to capture repository and build
  output CIDs, sign data and computation statements with metadata, generate
  `vbuild-manifest.json`, and upload it as a workflow artifact.
  ([93641ce](https://github.com/eqtylab/vbuild-action/commit/93641ce))
- Separate main and post steps: capture repository inputs before the build,
  then capture outputs and generate the manifest after the job's build steps.
  ([e153217](https://github.com/eqtylab/vbuild-action/commit/e153217))

[Unreleased]: https://github.com/eqtylab/vbuild-action/compare/v0.18.0...main
[0.18.0]: https://github.com/eqtylab/vbuild-action/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/eqtylab/vbuild-action/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/eqtylab/vbuild-action/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/eqtylab/vbuild-action/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/eqtylab/vbuild-action/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/eqtylab/vbuild-action/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/eqtylab/vbuild-action/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/eqtylab/vbuild-action/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/eqtylab/vbuild-action/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/eqtylab/vbuild-action/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/eqtylab/vbuild-action/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/eqtylab/vbuild-action/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/eqtylab/vbuild-action/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/eqtylab/vbuild-action/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/eqtylab/vbuild-action/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/eqtylab/vbuild-action/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/eqtylab/vbuild-action/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/eqtylab/vbuild-action/tree/v0.1.0
