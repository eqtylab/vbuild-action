#!/usr/bin/env bash
# Prints the GitHub release notes for a stable version: its CHANGELOG.md
# section, with each paragraph and list item on one line. Release notes render
# every newline as a line break, so the changelog's wrapped lines would
# otherwise break mid-sentence. Fails if the section is missing or has no
# entries.
#
#   scripts/release-notes.sh v0.15.0 [CHANGELOG.md]
set -euo pipefail

version=${1:?usage: release-notes.sh vX.Y.Z [CHANGELOG.md]}
changelog=${2:-CHANGELOG.md}

notes=$(awk -v v="${version#v}" '
  function flush() { if (buf != "") print buf; buf = "" }
  index($0, "## [" v "]") == 1 { on = 1; next }
  !on { next }
  # Fenced code blocks pass through unchanged. A fence closes only on its own
  # marker, and one left open is an error rather than a release that swallows
  # the older sections.
  /^ *(```|~~~)/ {
    m = $0; sub(/^ */, "", m); m = substr(m, 1, 3)
    if (fence == "") { flush(); fence = m; seen = 1; print; next }
    if (m == fence) { fence = ""; print; next }
  }
  fence != "" && /^## \[/ { err = 1; exit }
  fence != "" { print; next }
  /^## \[/ { exit }
  # Link reference definitions, at the bottom of the file.
  /^\[[^]]+\]: / { next }
  /^[[:space:]]*$/ { flush(); if (seen) print ""; next }
  { seen = 1 }
  # A new block: a heading, list item, quote or table row.
  /^#+( |$)|^ *([-*+]|[0-9]+[.)]) |^ *>|^ *\|/ { flush(); buf = $0; next }
  # Otherwise the line continues the paragraph or list item above it.
  buf != "" && buf !~ /^#+( |$)|^ *\|/ { sub(/^ +/, ""); buf = buf " " $0; next }
  { flush(); buf = $0 }
  END {
    if (err || fence != "") {
      print "A code fence in the section is unclosed, or holds a \"## [\" line." > "/dev/stderr"
      exit 2
    }
    flush()
  }
' "$changelog")

if ! grep -q '^[^#[:space:]]' <<<"$notes"; then
  echo "No release notes for $version in $changelog: its '## [${version#v}]' section is missing or has no entries." >&2
  exit 1
fi
printf '%s\n' "$notes"
