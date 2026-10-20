# vbuild-action

A GitHub Action for capturing build provenance using EQTY Lab's integrity suite. This action creates a manifest with hardware secured cryptographic attestations to the relationship between your source code and build outputs.

A collection of example workflows using this action is here: [github.com/eqtylab/vbuild-examples](https://github.com/eqtylab/vbuild-examples)

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for notable changes and
[CONTRIBUTING.md](CONTRIBUTING.md#changelog-and-releases) for PR and release
instructions.

## What it does

1. Computes a content identifier (CID) for your repository at the current commit
2. Computes a CID for your build output (file or directory)
3. Creates signed integrity statements capturing provenance of your build
4. Generates a manifest containing signed integrity statements and supporting blobs
5. Uploads the manifest as a workflow artifact
6. Optionally creates a SLSA DSSE attestation and (optionally) signs it with Sigstore/Rekor
7. Provides a link for viewing the manifest in the VBuild viewer web app

## Usage

```yaml
- uses: eqtylab/vbuild-action@v0.6.0
  with:
    output: dist
    signer: vcomp-notary
```

Reference a release tag (`vX.Y.Z`). Tags are built by CI and contain the compiled action;
source branches don't. To try an unreleased branch, use its CI-built copy:

```yaml
- uses: eqtylab/vbuild-action@build/<branch>   # e.g. build/main
```

`build/<branch>` is rebuilt on every push to `<branch>`, so pin a release tag for anything
you depend on.

The action bundles a focused Rust `vbuild-cli` and its Linux x86_64 runtime in
`dist/cli/`. Rust source and its lockfile live in `cli/`; binaries and runtime
libraries are generated only for local testing, `build/<branch>` refs, and
release tags. Source PRs do not update a checked-in CLI binary.

## Adding evidence from later steps

The main step initializes a private session, captures the repository CID, and
puts a session-bound `vbuild-cli` wrapper on `PATH`. The post step uses that same
session to generate the manifest. Later steps, including composite actions,
can therefore append evidence before finalization:

```yaml
- uses: eqtylab/vbuild-action@build/<branch>
  id: vbuild
  with:
    output: scan-results
    signer: vcomp-notary

- name: Run scans and attach evidence
  run: |
    # Produce scan-results/report.json before attaching it.
    printf '%s\n' '{"name":"Scan Report","assetType":"ScanReport"}' > report-metadata.json
    vbuild-cli output add scan-results/report.json --metadata report-metadata.json
    # credential-subject.json contains the caller's validated claims, including
    # the captured input CID and report CID printed by output add.
    vbuild-cli credential issue --credential-type ComponentAttestation --subject credential-subject.json
```

`input add <file> --metadata <metadata.json>` similarly registers an additional
input, for example an immutable OCI image descriptor.

`output add` stores the report, creates its data and metadata statements, and
records its CID as an additional output of the post step's computation. It
prints the report CID. `credential issue` signs a caller-supplied JSON subject
with the session's signer, creates its `CredentialRegistration` statement, and
prints the statement ID. The caller chooses the credential type and validates
its schema and claims; the CLI requires an object with an `id`, and supplies the
VC envelope, contexts, issuer, proof, and statement ID. Scanner policies are
not interpreted by the action. `credential add --file credential.json` also
verifies and registers an independently issued VC.
Credential contexts must be supported by the Integrity verifier's bundled
contexts; arbitrary external context documents are not fetched for attachment.

The main step exposes `steps.vbuild.outputs.input-cid` and
`steps.vbuild.outputs.vbuild-cli`. `VBUILD_INPUT_CID` and `VBUILD_SESSION` are also
available to later steps. Use the explicit wrapper output if a job initializes
more than one VBuild session, since `PATH` and environment variables refer to the
most recently initialized session. The wrapper honors the action's `sudo` input. It exposes only `input add`,
`output add`, `credential issue`, and `credential add`; session initialization,
manifest import/merge/generation, and low-level statement commands are internal
operations and are refused by this interface. Existing statements and blobs
cannot be replaced. Finalization preserves a digest-checked snapshot of the
main step's original evidence, even if generated session state omits it.
Arbitrary job code shares the runner's filesystem and privileges, so this API
contract is not a sandbox against code that changes the action itself.

Attachment files must be ready before post runs. The configured `output` path
must exist for the existing post workflow to finalize a manifest. A failing
scan should create its reports before failing the job; run its attachment step
with `if: always()` when appropriate. Post is configured with `post-if: always()`.
This preserves failed-job evidence when the output exists; it does not guarantee
finalization after runner termination or cancellation. An attached credential
is evidence to display and verify, not an instruction for VBuild to interpret
scanner results.

## Inputs

| Input           | Description                                                                | Required |
| --------------- | -------------------------------------------------------------------------- | -------- |
| `output`        | Path to the build output (file or directory). Set this or `output-image`   | One of these |
| `output-image`  | A local container image to register as the build output instead of a path (see [Typed outputs](#typed-outputs)) | One of these |
| `output-asset-type` | Asset type shown in the viewer, such as `Binary`, `Dataset` or `Model` (default: `Dataset` for a directory, `Binary` for a file or image) | No |
| `output-metadata` | Path to a JSON object file, read when the job ends, whose fields are added to the output's metadata | No |
| `signer`        | The DID to use for signing statements (see value options below)            | Yes      |
| `sudo`          | Run `vbuild-cli` commands through `sudo` (default: `false`)          | No       |
| `soft-key`      | Hex-encoded secp256r1 private key (required when `signer` is `soft-key`)   | No       |
| `artifact-name` | Name of the run-wide manifest artifact (default: `vbuild-manifest`); each job's own manifest is uploaded as `<artifact-name>-<job>` | No       |
| `parent-jobs`   | Comma/newline-separated job IDs in this run whose manifests are included in this one (see [Chaining jobs](#chaining-jobs)) | No       |
| `slsa-provenance` | Create a SLSA provenance DSSE attestation (default: `false`)    | No       |
| `sigstore`      | Sign/register a Sigstore bundle for the SLSA DSSE (default: `false`; requires `slsa-provenance: true`) | No       |
| `embedded-output-blobs` | Optional comma/newline-separated list of output filenames to store and embed in the manifest | No       |
| `link-service-url` | Link service that signs short viewer links (default: the `VBUILD_LINK_SERVICE_URL` VBuild runners set; `off` always embeds the manifest in the link). Needs `id-token: write` | No       |

Example:

```yaml
with:
  output: dist
  signer: vcomp-notary
  embedded-output-blobs: |
    model.bin
    tokenizer.json
```

### Typed outputs

The build output appears in the viewer under the name `Build Output`, as a
`Dataset` (directory) or `Binary` (file). `output-asset-type` sets another type,
and `output-metadata` names a JSON file whose fields (for example `name` or
`version`) are added to its metadata. The file is read when the job ends, so a
build step can write values it only knows after building:

```yaml
with:
  output: model.safetensors
  output-asset-type: Model
  output-metadata: model-metadata.json # {"name": "Classifier", "version": "2.1.0"}
  signer: vcomp-notary
```

`output-image` registers a container image built in the job, such as
`docker build -t app:ci .` on VBuild runners, as the output instead of a path.
The image is identified by its image ID (as `docker image inspect` and Trivy
report it), written as `{"imageId":"sha256:…","type":"OCIImage"}` and stored in
the manifest; its tag and repository digests go in the metadata. Nothing is
saved or uploaded. vbuild-scan-action identifies the image it scans with the
same bytes, so a later job that scans the image with `parent-jobs` set to this
job takes this job's output node as its input.

```yaml
- uses: eqtylab/vbuild-action@vX
  with:
    output-image: app:ci
    signer: vcomp-notary
- run: docker build -t app:ci .
```

### `signer` value options

- `vcomp-notary`: Uses the VComp notary service built into the VComp runner
- `soft-key`: Imports a DID from a hex-encoded private key provided via `soft-key` input

## Outputs

The action uploads two workflow artifacts, each containing `vbuild-manifest.json`:

- `<artifact-name>` (default `vbuild-manifest`): the run-wide manifest. Every vbuild job in
  the run merges its manifest into this artifact, so it holds the union of all of them.
- `<artifact-name>-<job>` (for example `vbuild-manifest-build`): this job's own manifest,
  used by downstream jobs via `parent-jobs`.

The companion `vbuild-outputs.json` includes `artifactName` to identify its
artifact family. The shared publisher uses immutable per-job manifests to
recover records during concurrent uploads and checks that all collected
statements, contexts, and blobs survived publication. Older per-job artifacts
remain usable through `parent-jobs`.

A link to the VBuild Viewer is also added to the workflow summary, allowing you to visualize the manifest.

## Example workflow

```yaml
name: Build

on:
  push:
    branches: [main]

jobs:
  build:
    runs-on: my-vbuild-runner
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4

      - name: Setup VBuild Provenance
        uses: eqtylab/vbuild-action@v0.6.0
        with:
          output: bin
          signer: vcomp-notary

      - name: Build
        run: make
```

The action runs in two phases:
1. **Main step**: Captures the repository state (input CID) before your build
2. **Post step**: After all job steps complete, captures the build output and generates the manifest

## Chaining jobs

A single manifest can span several jobs in a workflow. Each job runs vbuild-action
as usual, and a downstream job lists its upstream jobs in `parent-jobs`. (`parent-jobs`
needs a release newer than v0.14.0; until one is out, use `@build/main`.)

```yaml
jobs:
  preprocess:
    runs-on: my-vbuild-runner
    steps:
      - uses: actions/checkout@v4
      - uses: eqtylab/vbuild-action@vX.Y.Z
        with:
          output: data
          signer: vcomp-notary
      - run: make data

  train:
    needs: [preprocess]
    runs-on: my-vbuild-runner
    steps:
      - uses: actions/checkout@v4
      - uses: eqtylab/vbuild-action@vX.Y.Z
        with:
          output: model
          signer: vcomp-notary
          parent-jobs: preprocess
      # Move the data between jobs however you like (artifacts, object storage, ...)
      - run: make model
```

Each job builds on the manifests of the jobs in its `parent-jobs`, so the final job's
manifest covers the whole chain. To chain jobs:

- List each parent in both `needs:` and `parent-jobs`.
- Use the same `artifact-name` for every job in the chain.
- List several parents to fan in (`parent-jobs: preprocess-a, preprocess-b`), or give
  several jobs the same parent to fan out.

**Viewing the chain.** Every job adds a `VBuild Viewer (<artifact-name>)` summary to the
run page, in the order the jobs finished. Earlier summaries only include the jobs that
had finished by then, so scroll to the last summary with your `artifact-name` for the
full manifest. Each summary says this above its link. When a chain fans out to several
final jobs, the viewer shows a tab for each one's output. The run's `<artifact-name>`
artifact holds the same full manifest.

**Short links.** On VBuild runners with a link service, the first job of the chain
posts one short link instead, if it has `permissions: id-token: write` (it proves
its repository and run to the service with an OIDC token). It opens the run's `<artifact-name>` artifact, so it shows
each job as it finishes and has the full manifest once they all have; later jobs don't
add summaries. If the link service is unavailable, jobs embed the manifest as above. The
service only serves an artifact whose files are shaped like a VBuild manifest; it
doesn't check what the manifest says, so a short link vouches for nothing more than an
embedded one.

**Signing.** Enable `slsa-provenance` and `sigstore` on the final job only. Every job in
a run has the same GitHub workflow identity, so signing earlier jobs only adds more
public Rekor entries.

**Limitations.**

- Give independent chains in the same run different `artifact-name`s, so their
  summaries and manifests stay separate.
- Matrix jobs can't be used in `parent-jobs`, and matrix legs that run vbuild-action
  need distinct `artifact-name`s.

## Required permissions

If `sigstore: true`, or for short links through a link service (the first job of a
chain), your job must include:

```yaml
permissions:
  contents: read
  id-token: write
```

Setting `permissions` replaces the defaults, so keep `contents: read` (or whatever
else the job needs): without it, `actions/checkout` fails on private repositories.

## Artifact outputs

The action uploads:

- Run-wide manifest artifact: `<artifact-name>` (default: `vbuild-manifest`), containing `vbuild-manifest.json` merged across all vbuild jobs in the run
- Per-job manifest artifact: `<artifact-name>-<job>`, containing this job's `vbuild-manifest.json`
