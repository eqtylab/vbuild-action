#!/usr/bin/env node
// Move CHANGELOG.md's `Unreleased` entries into a release section.
//
//   node scripts/release-changelog.mjs vX.Y.Z [YYYY-MM-DD]
//
// Adds `## [X.Y.Z] - <date>` (default: today, UTC) with everything that was
// under `## [Unreleased]`, leaves `Unreleased` empty, points the `[Unreleased]`
// comparison link at the new tag and adds one for the release. Run from the
// repository root; the Prepare release workflow runs it.

import { readFileSync, writeFileSync } from 'node:fs';

const [tag, date = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
const fail = (msg) => {
  console.error(`release-changelog: ${msg}`);
  process.exit(1);
};

if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '')) {
  fail('usage: release-changelog.mjs vX.Y.Z [YYYY-MM-DD] (stable versions only)');
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`bad date ${date}`);
const version = tag.slice(1);

const file = 'CHANGELOG.md';
const text = readFileSync(file, 'utf8');

const start = text.indexOf('\n## [Unreleased]\n');
if (start < 0) fail('no "## [Unreleased]" heading');
const bodyStart = start + '\n## [Unreleased]\n'.length;
const next = text.indexOf('\n## [', bodyStart);
const bodyEnd = next < 0 ? text.length : next;
const body = text.slice(bodyStart, bodyEnd).trim();

if (!/^\s*- /m.test(body)) fail('Unreleased has no entries to release');
if (text.includes(`\n## [${version}]`)) fail(`CHANGELOG.md already has a ${version} section`);

const linkRe = /^\[Unreleased\]: (\S+)\/compare\/(v\d+\.\d+\.\d+)\.\.\.main$/m;
const link = linkRe.exec(text);
if (!link) fail('no "[Unreleased]: <repo>/compare/vX.Y.Z...main" link');
const [, repoUrl, previous] = link;

let out =
  text.slice(0, bodyStart) + `\n## [${version}] - ${date}\n\n${body}\n` + text.slice(bodyEnd);
out = out.replace(
  linkRe,
  `[Unreleased]: ${repoUrl}/compare/${tag}...main\n` +
    `[${version}]: ${repoUrl}/compare/${previous}...${tag}`
);

writeFileSync(file, out);
console.log(`Released ${version} (${date}) in ${file}; previous release ${previous}.`);
