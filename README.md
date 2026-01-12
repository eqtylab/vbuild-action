# vbuild-action

A GitHub Action for capturing build provenance using EQTY Lab's integrity suite. This action creates a manifest with hardware secured cryptographic attestations to the relationship between your source code and build outputs.

## What it does

1. Computes a content identifier (CID) for your repository at the current commit
2. Computes a CID for your build output (file or directory)
3. Creates signed integrity statements capturing provenance of your build
4. Generates a manifest containing signed integrity statements and supporting blobs
5. Uploads the manifest as a workflow artifact

## Usage

```yaml
- uses: eqtylab/vbuild-action@v0.5.0
  with:
    output: ./dist
    signer: vbuild-signer
```

## Inputs

| Input           | Description                                                                | Required |
| --------------- | -------------------------------------------------------------------------- | -------- |
| `output`        | Path to the build output (file or directory)                               | Yes      |
| `signer`        | The DID to use for signing statements (see special values below)           | Yes      |
| `soft_key`      | Hex-encoded secp256r1 private key (required when `signer` is `soft-key`)   | No       |
| `artifact_name` | Name for the uploaded artifact (default: `vbuild-manifest`)                | No       |

### Special `signer` values

- `vcomp-notary`: Uses a remote V-Comp notary service at `http://127.0.0.1:8066`
- `soft-key`: Imports a DID from a hex-encoded private key provided via `soft_key` input

## Outputs

The action uploads a workflow artifact (default name: `vbuild-manifest`) containing the signed provenance manifest (`vbuild-manifest.json`).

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
    steps:
      - uses: actions/checkout@v4

      - name: Setup VBuild Provenance
        uses: eqtylab/vbuild-action@v0.5.0
        with:
          output: 'bin'
          signer: 'vbuild-signer'

      - name: Build
        run: make
```

The action runs in two phases:
1. **Main step**: Captures the repository state (input CID) before your build
2. **Post step**: After all job steps complete, captures the build output and generates the manifest
