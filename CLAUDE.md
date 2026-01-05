# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build Commands

```bash
npm run build      # Bundle with @vercel/ncc to dist/index.js
npm run format     # Format with Prettier
npm run format:check  # Check formatting
```

The build uses `@vercel/ncc` to bundle all dependencies into a single `dist/index.js` file. This is required for GitHub Actions since `node_modules` isn't available at runtime.

**Important**: After any source changes, run `npm run build` and commit the updated `dist/` folder.

## Architecture

This is a GitHub Action that captures build provenance using eqty-cli.

**Entry point**: `src/index.ts` - Single file containing all action logic

**Key flow**:
1. Extracts bundled `eqty-cli.AppImage` to a temp directory (not the repo, to avoid polluting CID computation)
2. Runs eqty-cli via the bundled glibc dynamic linker (GitHub Actions doesn't support FUSE)
3. Computes CIDs for repo input and build output
4. Creates signed data/computation/metadata statements
5. Generates manifest and uploads as artifact

**AppImage execution**: The `runEqtyCli` function handles the complexity of running a Nix-built AppImage on GitHub Actions runners by using the bundled dynamic linker with library paths from the extracted nix store.

**Hardcoded paths**: `GLIBC_STORE_PATH` and `EQTY_CLI_STORE_PATH` constants reference specific nix store paths - these must be updated when the AppImage is rebuilt.
