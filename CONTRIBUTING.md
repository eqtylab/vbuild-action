# Contributing to vbuild-action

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

Only plain `vX.Y.Z` tags get versioned changelog sections. Candidate and unofficial
tags (for example, `v0.15.0-rc.1` or `v0.9.0-test`) keep their changes under
`Unreleased`; put tag-specific notes in their GitHub releases.

1. Review `Unreleased` against changes since the previous stable tag. Move the
   included changes into a new `## [X.Y.Z] - YYYY-MM-DD` section using the actual
   release date. Keep `Unreleased` at the top and releases newest first, and
   omit empty category headings.
2. Match the heading to the intended `vX.Y.Z` tag. Add a comparison link from the
   preceding stable tag and advance the `Unreleased` link to compare the new tag
   with `main`. For example, for `v0.15.0` following `v0.14.0`:

   ```markdown
   [Unreleased]: https://github.com/eqtylab/vbuild-action/compare/v0.15.0...main
   [0.15.0]: https://github.com/eqtylab/vbuild-action/compare/v0.14.0...v0.15.0
   ```

3. Run `./scripts/check-changelog.sh vX.Y.Z` from the repository root before
   tagging. Ensure any action source changes have their rebuilt `dist/` files
   committed (`npm ci && npm run build`), and review the action test results.
4. Merge the release preparation PR and push the tag at the intended commit on
   `main`. The [Changelog workflow](.github/workflows/changelog.yml) checks for
   the matching release heading on tag pushes, including manual runs on tags.
   Candidate and unofficial tags skip the heading check. Verify the check passes
   before publishing the GitHub release.

The workflow checks the heading; reviewers verify dates, notes, ordering, and
comparison links. This repository has no automated release publishing workflow,
so the tag check does not itself block manual publication or use of a tag.

Correct factual errors in published entries when needed, but retain history.
If a release is withdrawn, append `[YANKED]` to its heading and explain why.
