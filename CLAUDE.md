# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

vbuild-action is a GitHub Action that captures build provenance using eqty-cli. It creates cryptographically signed manifests that attest to the relationship between source code and build outputs for software supply chain security.

## Commands

```bash
npm run build         # Bundle TypeScript with NCC into dist/main and dist/post
npm run format        # Format code with Prettier
npm run format:check  # Check formatting without modifying
```

No test suite is currently defined.

## Architecture

The action uses a two-step GitHub Actions workflow pattern:

```
Main Step (src/main.ts → dist/main/index.js)
├── Extracts bundled eqty-cli AppImage to temp directory
├── Initializes/creates DIDs (Decentralized Identifiers)
├── Computes CID for repository input
├── Registers input metadata
└── Saves state for post step via core.saveState()

Post Step (src/post.ts → dist/post/index.js)
├── Retrieves state from main step via core.getState()
├── Computes CID for build outputs
├── Registers output metadata
├── Creates computation statements linking inputs to outputs
├── Generates signed provenance manifest
└── Uploads manifest as GitHub artifact
```

**src/common.ts** contains shared utilities:

- `runEqtyCli()` - Executes eqty-cli using direct linker invocation (FUSE workaround)
- `findLibPaths()` - Resolves library paths from extracted nix store
- `createEqtyCliRunner()` - Wrapper with logging for eqty-cli commands
- `getGitHubContext()` - Extracts GitHub Actions environment variables

## Key Technical Details

**AppImage FUSE Workaround**: GitHub Actions runners don't support FUSE or user namespaces. The code extracts the AppImage with `--appimage-extract` and invokes the binary directly using the bundled glibc's dynamic linker.

**Hardcoded Nix Store Paths** (in common.ts):

- GLIBC: `nix/store/8p33is69mjdw3bi1wmi8v2zpsxir8nwd-glibc-2.40-66`
- EQTY_CLI: `nix/store/7bxbkmddjw7zm9346azvi7ry05c7qkbk-eqty-cli-0.0.0`

**State Passing**: Main step saves `extractDir`, `inputCID`, and `signerDID` to GitHub Actions state for retrieval in the post step.

## Action Configuration

Entry points defined in action.yml:

- Main: `dist/main/index.js`
- Post: `dist/post/index.js`

Inputs: `output` (required), `signer_did` (required), `create_did` (optional)
