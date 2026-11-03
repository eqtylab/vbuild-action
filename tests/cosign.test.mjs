import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { parseAttestations, readCosignSpec } = require(process.env.VBUILD_TEST_COSIGN);

// The defaults action.yaml gives these inputs.
const defaults = {
  'cosign-sign': 'true',
};
const inputs = (values) => (name) => values[name] ?? defaults[name] ?? '';

test('cosign is off without cosign-image', () => {
  assert.equal(readCosignSpec(inputs({}), 'soft-key'), undefined);
});

test('cosign-image signs and attests the manifest by default', () => {
  assert.deepEqual(readCosignSpec(inputs({ 'cosign-image': ' ghcr.io/o/a:1 ' }), 'vcomp-notary'), {
    image: 'ghcr.io/o/a:1',
    sign: true,
    attestations: [],
  });
});

test('cosign-image needs the notary signer', () => {
  assert.throws(
    () => readCosignSpec(inputs({ 'cosign-image': 'ghcr.io/o/a:1' }), 'soft-key'),
    /signer: vcomp-notary/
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
