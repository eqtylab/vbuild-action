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

## Inputs

| Input           | Description                                                                | Required |
| --------------- | -------------------------------------------------------------------------- | -------- |
| `output`        | Path to the build output (file or directory)                               | Yes      |
| `signer`        | The DID to use for signing statements (see value options below)            | Yes      |
| `sudo`          | Run all `eqty-cli` commands as `sudo eqty-cli` (default: `false`)          | No       |
| `soft-key`      | Hex-encoded secp256r1 private key (required when `signer` is `soft-key`)   | No       |
| `artifact-name` | Name for the uploaded artifact (default: `vbuild-manifest`)                | No       |
| `slsa-provenance` | Create a SLSA provenance DSSE attestation (default: `false`)    | No       |
| `sigstore`      | Sign/register a Sigstore bundle for the SLSA DSSE (default: `false`; requires `slsa-provenance: true`) | No       |
| `embedded-output-blobs` | Optional comma/newline-separated list of output filenames to store and embed in the manifest | No       |

Example:

```yaml
with:
  output: dist
  signer: vcomp-notary
  embedded-output-blobs: |
    model.bin
    tokenizer.json
```

### `signer` value options

- `vcomp-notary`: Uses the VComp notary service built into the VComp runner
- `soft-key`: Imports a DID from a hex-encoded private key provided via `soft-key` input

## Outputs

The action uploads one workflow artifact:

- A manifest artifact (default name: `vbuild-manifest`) containing `vbuild-manifest.json`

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

## Required permissions

If `sigstore: true`, your job must include:

```yaml
permissions:
  id-token: write
```

## Artifact outputs

The action uploads:

- Manifest artifact: `<artifact-name>` (default: `vbuild-manifest`) containing `vbuild-manifest.json`
