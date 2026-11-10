import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { parseAttestations, parseImageRef, readCosignSpec, resolveImage } = require(
  process.env.VBUILD_TEST_COSIGN
);
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The defaults action.yaml gives these inputs.
const defaults = {
  'cosign-sign': 'true',
  'cosign-signer': 'keyless',
};
const inputs = (values) => (name) => values[name] ?? defaults[name] ?? '';

test('cosign is off without cosign-image', () => {
  assert.equal(readCosignSpec(inputs({}), 'soft-key'), undefined);
});

test('cosign-image signs keyless, with Rekor, and attests the manifest by default', () => {
  assert.deepEqual(readCosignSpec(inputs({ 'cosign-image': ' ghcr.io/o/a:1 ' }), 'soft-key'), {
    image: 'ghcr.io/o/a:1',
    signer: 'keyless',
    sign: true,
    attestations: [],
    tlogUpload: true,
  });
});

test('the notary signer stays off Rekor by default', () => {
  const spec = readCosignSpec(
    inputs({ 'cosign-image': 'i', 'cosign-signer': 'Notary' }),
    'vcomp-notary'
  );
  assert.equal(spec.signer, 'notary');
  assert.equal(spec.tlogUpload, false);
});

test('the notary signer needs signer: vcomp-notary', () => {
  assert.throws(
    () => readCosignSpec(inputs({ 'cosign-image': 'i', 'cosign-signer': 'notary' }), 'soft-key'),
    /signer: vcomp-notary/
  );
});

test('cosign-signer accepts only keyless or notary', () => {
  assert.throws(
    () => readCosignSpec(inputs({ 'cosign-image': 'i', 'cosign-signer': 'key' }), 'vcomp-notary'),
    /keyless or notary/
  );
});

test('keyless refuses cosign-tlog-upload: false', () => {
  assert.throws(
    () => readCosignSpec(inputs({ 'cosign-image': 'i', 'cosign-tlog-upload': 'false' }), 'x'),
    /always uploads to Rekor/
  );
});

test('cosign-attestations without cosign-image is an error', () => {
  assert.throws(
    () => readCosignSpec(inputs({ 'cosign-attestations': 'vuln=a.json' }), 'vcomp-notary'),
    /needs `cosign-image`/
  );
});

test('cosign-sign accepts only true or false', () => {
  const spec = (sign) =>
    readCosignSpec(inputs({ 'cosign-image': 'i', 'cosign-sign': sign }), 'vcomp-notary');
  assert.equal(spec('False').sign, false);
  assert.throws(() => spec('no'), /true or false/);
});

test('cosign-tlog-upload accepts only true or false', () => {
  const spec = (tlog) =>
    readCosignSpec(
      inputs({ 'cosign-image': 'i', 'cosign-signer': 'notary', 'cosign-tlog-upload': tlog }),
      'vcomp-notary'
    );
  assert.equal(spec('TRUE').tlogUpload, true);
  assert.throws(() => spec('yes'), /true or false/);
});

test('attestation lines split at the first =, so the file may contain one', () => {
  assert.deepEqual(
    parseAttestations('\n vuln = results/trivy.json\nhttps://x.io/scan/v1=a=b.json\r\n'),
    [
      { type: 'vuln', path: 'results/trivy.json' },
      { type: 'https://x.io/scan/v1', path: 'a=b.json' },
    ]
  );
});

test('an attestation line without a type or a file is an error', () => {
  for (const line of ['vuln', '=a.json', 'vuln=']) {
    assert.throws(() => parseAttestations(line), /<predicate type>=<file>/);
  }
});

test('image references default like docker', () => {
  assert.deepEqual(parseImageRef('alpine'), {
    name: 'alpine',
    host: 'registry-1.docker.io',
    repository: 'library/alpine',
    reference: 'latest',
  });
  assert.deepEqual(parseImageRef('ghcr.io/o/a:sha-1'), {
    name: 'ghcr.io/o/a',
    host: 'ghcr.io',
    repository: 'o/a',
    reference: 'sha-1',
  });
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.equal(parseImageRef(`localhost:5000/a:1@${digest}`).reference, digest);
  assert.equal(parseImageRef(`localhost:5000/a@${digest}`).host, 'localhost:5000');
});

// A registry that wants a Bearer token for o/a, with one image and one index.
function fakeRegistry() {
  const blob = (o) => Buffer.from(JSON.stringify(o));
  const sha = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
  const config = `sha256:${'c'.repeat(64)}`;
  const image = blob({ schemaVersion: 2, config: { digest: config } });
  const index = blob({ schemaVersion: 2, manifests: [{ digest: sha(image) }] });
  const manifests = { 1: image, idx: index, [sha(image)]: image };
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, auth: init.headers?.Authorization });
    if (u.startsWith('https://auth.example/token')) {
      assert.equal(init.headers.Authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
      return new Response(JSON.stringify({ token: 't' }));
    }
    if (init.headers?.Authorization !== 'Bearer t') {
      return new Response('', {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer realm="https://auth.example/token",service="r.example",scope="repository:o/a:pull"',
        },
      });
    }
    const ref = u.split('/manifests/')[1];
    return manifests[ref] ? new Response(manifests[ref]) : new Response('', { status: 404 });
  };
  const dir = mkdtempSync(join(tmpdir(), 'vbuild-cosign-test-'));
  const dockerConfig = join(dir, 'config.json');
  writeFileSync(
    dockerConfig,
    JSON.stringify({ auths: { 'r.example': { auth: Buffer.from('u:p').toString('base64') } } })
  );
  return { fetchFn, calls, dockerConfig, config, imageDigest: sha(image), indexDigest: sha(index) };
}

test('a tag resolves to a digest with the docker config credentials', async () => {
  const r = fakeRegistry();
  const opts = { fetch: r.fetchFn, dockerConfig: r.dockerConfig };
  assert.equal(
    await resolveImage('r.example/o/a:1', undefined, opts),
    `r.example/o/a@${r.imageDigest}`
  );
  assert.equal(
    await resolveImage('r.example/o/a:1', r.config, opts),
    `r.example/o/a@${r.imageDigest}`
  );
  assert.ok(r.calls.some((c) => c.url.includes('service=r.example')));
});

test('an index matches the built image through a platform manifest or its own digest', async () => {
  const r = fakeRegistry();
  const opts = { fetch: r.fetchFn, dockerConfig: r.dockerConfig };
  assert.equal(
    await resolveImage('r.example/o/a:idx', r.config, opts),
    `r.example/o/a@${r.indexDigest}`
  );
  assert.equal(
    await resolveImage('r.example/o/a:idx', r.indexDigest, opts),
    `r.example/o/a@${r.indexDigest}`
  );
});

test('a registry image that is not the built image is refused', async () => {
  const r = fakeRegistry();
  const opts = { fetch: r.fetchFn, dockerConfig: r.dockerConfig };
  await assert.rejects(
    resolveImage('r.example/o/a:1', `sha256:${'d'.repeat(64)}`, opts),
    /is not the image this job built/
  );
});

test('a digest the registry does not serve as given is refused', async () => {
  const r = fakeRegistry();
  const opts = { fetch: r.fetchFn, dockerConfig: r.dockerConfig };
  await assert.rejects(
    resolveImage(`r.example/o/a:1@sha256:${'e'.repeat(64)}`, undefined, opts),
    /HTTP 404/
  );
});
