# vbuild-action

A GitHub Action for capturing build provenance using [eqty-cli](https://github.com/eqty). This action creates a cryptographically signed manifest that attests to the relationship between your source code and build outputs.

## What it does

1. Computes a content identifier (CID) for your repository at the current commit
2. Computes a CID for your build output (file or directory)
3. Creates signed statements linking the input to the output
4. Generates a manifest with full provenance metadata
5. Uploads the manifest as a workflow artifact

## Usage

```yaml
- uses: eqty/vbuild-action@v1
  with:
    output: ./dist
    signer_did: vbuild-signer
```

## Inputs

| Input        | Description                                                 | Required |
| ------------ | ----------------------------------------------------------- | -------- |
| `output`     | Path to the build output (file or directory)                | Yes      |
| `signer_did` | The DID to use for signing statements                       | Yes      |
| `create_did` | Name for a new DID to create (if not using an existing one) | No       |

## Outputs

The action uploads a `vbuild-manifest` artifact containing the signed provenance manifest (`vbuild-manifest.json`).

## Example workflow

```yaml
name: Build with provenance

on:
  push:
    branches: [main]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Build project
        run: npm ci && npm run build

      - name: Generate VBuild provenance
        uses: eqtylab/vbuild-action@v1
        with:
          output: ./dist
          signer_did: vbuild-signer
```

## Manifest metadata

The generated manifest includes:

- **Input metadata**: Repository owner, name, ref, and commit SHA
- **Output metadata**: Asset type (File or Dataset based on whether output is a directory)
- **Computation metadata**: Workflow name, job name, and repository information

## Development

```bash
# Install dependencies
npm install

# Build the action
npm run build

# Format code
npm run format
```
