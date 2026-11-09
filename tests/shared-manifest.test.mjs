import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { publishSharedManifest, containsManifest, newestArtifact } = require(
  process.env.VBUILD_TEST_SHARED
);
const family = 'test-build';
const manifest = (id) => ({
  version: '3',
  statements: { [id]: { id } },
  contexts: { [id]: { context: id } },
  blobs: { [id]: id },
});
const union = (a, b) => ({
  version: '3',
  ...Object.fromEntries(
    ['statements', 'contexts', 'blobs'].map((key) => [key, { ...a[key], ...b[key] }])
  ),
});

class Artifacts {
  next = 1;
  entries = new Map();
  uploads = 0;
  constructor(race) {
    this.race = race;
    this.add(family, manifest('ancestor'));
    this.add(`${family}-own`, manifest('own'), family);
    // Similar names from another artifact family must not enter the union.
    this.add(`${family}-other-peer`, manifest('unrelated'), `${family}-other`);
    if (race === 'stale-publication') this.add(`${family}-peer`, manifest('peer'), family);
    // Another family's mutable shared artifact that shares this family's prefix.
    if (race === 'other-family-gone') this.vanishing = this.add(`${family}-scan`, manifest('scan'));
  }
  add(name, value, scope, createdAt) {
    const id = this.next++;
    this.entries.set(id, {
      id,
      name,
      createdAt,
      files: {
        'vbuild-manifest.json': JSON.stringify(value),
        'vbuild-outputs.json': JSON.stringify({ artifactName: scope }),
      },
    });
    return id;
  }
  async listArtifacts() {
    return {
      artifacts: [...this.entries.values()].map(({ id, name, createdAt }) => ({
        id,
        name,
        createdAt,
      })),
    };
  }
  async downloadArtifact(id, { path }) {
    // The other family replaces its shared artifact while we download it.
    if (id === this.vanishing) this.entries.delete(id);
    const item = this.entries.get(id);
    if (!item) throw new Error('Artifact not found');
    mkdirSync(path, { recursive: true });
    for (const [file, value] of Object.entries(item.files)) writeFileSync(join(path, file), value);
  }
  async deleteArtifact(name) {
    if (this.race === 'delete-unmerged') {
      this.race = null;
      // A peer finishes after our snapshot, then its new shared copy gets
      // deleted by a name-based delete intended for the older snapshot.
      this.add(`${family}-peer`, manifest('peer'), family);
      this.add(name, manifest('peer'));
    }
    const id = Math.max(
      ...[...this.entries.values()].filter((item) => item.name === name).map((item) => item.id)
    );
    this.entries.delete(id);
    return { id };
  }
  async uploadArtifact(name, files) {
    this.uploads++;
    const value = JSON.parse(
      readFileSync(
        files.find((file) => basename(file) === 'vbuild-manifest.json'),
        'utf8'
      )
    );
    // A stale racing writer preserves our own records while dropping a peer.
    const published =
      this.race === 'stale-publication' && this.uploads === 1 ? manifest('own') : value;
    return { id: this.add(name, published) };
  }
}

const cli = async (args) => {
  if (args[0] === 'cid') return 'test-manifest-cid';
  assert.deepEqual(args.slice(0, 2), ['manifest', 'merge']);
  const a = JSON.parse(readFileSync(args[2], 'utf8'));
  const b = JSON.parse(readFileSync(args[3], 'utf8'));
  writeFileSync(args[5], JSON.stringify(union(a, b)));
  return '';
};

for (const race of ['delete-unmerged', 'stale-publication']) {
  test(`shared publication recovers peer records after ${race}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'vbuild-shared-test-'));
    try {
      const own = join(root, 'own.json');
      writeFileSync(own, JSON.stringify(manifest('own')));
      const client = new Artifacts(race);
      const published = await publishSharedManifest(
        client,
        family,
        own,
        { artifactName: family },
        undefined,
        cli,
        async () => {}
      );
      assert.ok(published);
      const value = JSON.parse(readFileSync(published, 'utf8'));
      for (const id of ['own', 'peer', 'ancestor'])
        assert.ok(containsManifest(value, manifest(id)), `${id} was lost`);
      assert.equal(value.statements.unrelated, undefined);
      if (race === 'stale-publication') assert.equal(client.uploads, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('shared publication skips another family artifact that disappears mid-download', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vbuild-shared-test-'));
  try {
    const own = join(root, 'own.json');
    writeFileSync(own, JSON.stringify(manifest('own')));
    mkdirSync(join(root, 'work'));
    const client = new Artifacts('other-family-gone');
    // Names that can't be `<family>-<job ID>` are never downloaded.
    client.add(`${family}-not a job`, manifest('unrelated'), family);
    const published = await publishSharedManifest(
      client,
      family,
      own,
      { artifactName: family },
      undefined,
      cli,
      async () => {},
      join(root, 'work')
    );
    assert.ok(published);
    assert.ok(published.startsWith(join(root, 'work')));
    const value = JSON.parse(readFileSync(published, 'utf8'));
    for (const id of ['own', 'ancestor'])
      assert.ok(containsManifest(value, manifest(id)), `${id} was lost`);
    for (const id of ['scan', 'unrelated']) assert.equal(value.statements[id], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('publication containment checks record values, contexts, blobs, and anchors', () => {
  const required = { ...manifest('own'), anchors: [{ id: 'anchor' }] };
  assert.ok(containsManifest(union(required, manifest('peer')), manifest('own')));
  for (const section of ['statements', 'contexts', 'blobs']) {
    const changed = { ...required, [section]: { own: 'changed' } };
    assert.equal(containsManifest(changed, required), false);
  }
  assert.equal(containsManifest({ ...required, anchors: [] }, required), false);
});

test('a rerun job replaces its failed attempt in the shared manifest and as a parent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vbuild-shared-test-'));
  try {
    const own = join(root, 'own.json');
    writeFileSync(own, JSON.stringify(manifest('own')));
    const client = new Artifacts();
    const first = union(manifest('ancestor'), manifest('first-attempt'));
    const rerun = union(manifest('ancestor'), manifest('rerun'));
    // The rerun's artifact has the lower ID: IDs don't follow upload order.
    const rerunId = client.add(`${family}-build`, rerun, family, new Date('2026-01-01T00:10:00Z'));
    client.add(`${family}-build`, first, family, new Date('2026-01-01T00:00:00Z'));
    // The failed attempt already published its records to the shared manifest.
    client.add(family, first);

    assert.equal((await newestArtifact(client, `${family}-build`)).id, rerunId);

    const published = await publishSharedManifest(
      client,
      family,
      own,
      { artifactName: family },
      undefined,
      cli,
      async () => {}
    );
    assert.ok(published);
    const value = JSON.parse(readFileSync(published, 'utf8'));
    for (const id of ['own', 'rerun', 'ancestor'])
      assert.ok(containsManifest(value, manifest(id)), `${id} was lost`);
    for (const section of ['statements', 'contexts', 'blobs'])
      assert.equal(value[section]['first-attempt'], undefined, `first attempt kept in ${section}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
