#!/usr/bin/env node
// Functional validation of uploaded manifests, using the viewer's actual verifier.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const [manifestFile, verifierDir, expectedResult, requireTee] = process.argv.slice(2);
assert.ok(
  manifestFile && verifierDir,
  'Usage: check-scan-manifest.mjs manifest verifier-package [pass|fail] [tee]'
);
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const bindings = await import(pathToFileURL(join(resolve(verifierDir), 'integrity_js_bg.js')));
const module = await WebAssembly.compile(
  fs.readFileSync(join(verifierDir, 'integrity_js_bg.wasm'))
);
const instance = await WebAssembly.instantiate(module, { './integrity_js_bg.js': bindings });
bindings.__wbg_set_wasm(instance.exports);
instance.exports.__wbindgen_start();
const computations = Object.values(manifest.statements).filter(
  (s) => s['@type'] === 'ComputationRegistration'
);
assert.ok(computations.length, 'No computation was finalized');
const outputs = computations.flatMap((c) => (Array.isArray(c.output) ? c.output : [c.output]));
const list = (value) => (Array.isArray(value) ? value : [value]);
// verify_vc checks a proof under whichever key it names, so a credential that
// names someone else as its issuer still verifies; require the issuer's key.
const issuerOf = (credential) =>
  typeof credential.issuer === 'string' ? credential.issuer : credential.issuer?.id;
const assertSignedByIssuer = (credential, label) =>
  assert.equal(
    credential.proof?.verificationMethod?.split('#')[0],
    issuerOf(credential),
    `${label} was not signed with its issuer's key`
  );
for (const computation of computations) {
  assert.equal(
    await bindings.verify_statement(JSON.stringify(computation), manifest.contexts),
    true
  );
  const proof = Object.values(manifest.statements).find((statement) => {
    if (statement['@type'] !== 'CredentialRegistration' || !statement.credential) return false;
    const subjects = statement.credential.credentialSubject;
    return (Array.isArray(subjects) ? subjects : [subjects]).some(
      (s) => s?.id === computation['@id']
    );
  });
  assert.ok(proof, 'Missing computation credential');
  assert.equal(
    await bindings.verify_vc(
      JSON.stringify(proof.credential),
      computation['@id'],
      manifest.contexts
    ),
    true,
    'Computation proof failed'
  );
  assertSignedByIssuer(proof.credential, 'Computation credential');
  assert.equal(
    issuerOf(proof.credential),
    computation.registeredBy,
    'Computation credential issuer'
  );
}
const scans = Object.entries(manifest.statements).filter(
  ([, s]) =>
    s['@type'] === 'CredentialRegistration' && s.credential?.type?.includes('ComponentAttestation')
);
assert.ok(scans.length, 'No typed scan credential was uploaded');
for (const [id, statement] of scans) {
  const credential = statement.credential;
  const subject = Array.isArray(credential.credentialSubject)
    ? credential.credentialSubject[0]
    : credential.credentialSubject;
  assert.equal(subject.component.type, 'EvaluationReportV1');
  if (expectedResult) assert.equal(subject.component.result, expectedResult);
  assert.ok(outputs.includes(subject.component.report), 'Report is not a computation output');
  assertSignedByIssuer(credential, 'Scan credential');
  assert.ok(
    computations.some(
      (c) =>
        c.registeredBy === issuerOf(credential) &&
        list(c.input).includes(subject.id) &&
        list(c.output).includes(subject.component.report)
    ),
    'Scan credential is not bound to a computation its issuer registered, with the subject as input and the report as output'
  );
  const report = subject.component.report.replace(/^urn:cid:/, '');
  assert.ok(manifest.blobs[report], 'Report blob was not embedded');
  assert.equal(
    await bindings.verify_statement(JSON.stringify(statement), manifest.contexts),
    true,
    `Invalid statement ${id}`
  );
  assert.equal(
    await bindings.verify_vc(JSON.stringify(credential), subject.id, manifest.contexts),
    true,
    'Scan credential proof failed'
  );
  assert.equal(
    computations.some((c) => c.registeredBy === credential.issuer),
    true,
    'Credential was not issued by the build signer'
  );
}
if (requireTee === 'tee') {
  assert.ok(
    computations.some((c) => c.executedOn),
    'Missing notary execution identity'
  );
  // The notary's system signer (`executedOn`) issues the workload identity for
  // the build DID (`registeredBy`). A credential the build DID issued itself
  // proves nothing about the hardware, so it doesn't count.
  const subjectIds = (credential) =>
    (Array.isArray(credential.credentialSubject)
      ? credential.credentialSubject
      : [credential.credentialSubject]
    ).map((s) => s?.id);
  const workload = [];
  for (const s of Object.values(manifest.statements)) {
    const c = s.credential;
    if (!c?.type?.includes('IdentityAttestation')) continue;
    const computation = computations.find(
      (comp) =>
        comp.executedOn &&
        comp.executedOn !== comp.registeredBy &&
        issuerOf(c) === comp.executedOn &&
        subjectIds(c).includes(comp.registeredBy)
    );
    if (!computation) continue;
    assertSignedByIssuer(c, 'Workload identity credential');
    assert.equal(
      await bindings.verify_vc(JSON.stringify(c), computation.registeredBy, manifest.contexts),
      true,
      'Workload identity credential proof failed'
    );
    workload.push(c);
  }
  assert.ok(
    workload.length,
    'Missing workload identity credential issued by the notary system signer for the build DID'
  );
  // Check the complete SLSA output set and verify the actual Sigstore bundle,
  // rather than accepting the presence of provenance files alone.
  const namedBlob = (name) => {
    for (const statement of Object.values(manifest.statements)) {
      if (statement['@type'] !== 'MetadataRegistration') continue;
      const raw = manifest.blobs[statement.metadata.replace(/^urn:cid:/, '')];
      if (!raw) continue;
      const metadata = JSON.parse(Buffer.from(raw, 'base64'));
      if (metadata.name !== name) continue;
      const blob = manifest.blobs[statement.subject.replace(/^urn:cid:/, '')];
      assert.ok(blob, `${name} is not embedded`);
      return Buffer.from(blob, 'base64');
    }
    assert.fail(`Missing ${name}`);
  };
  const dsseBytes = namedBlob('SLSA Attestation');
  const dsse = JSON.parse(dsseBytes);
  const payload = JSON.parse(Buffer.from(dsse.payload, 'base64'));
  assert.equal(payload.predicateType, 'https://slsa.dev/provenance/v1');
  assert.deepEqual(
    [...new Set(payload.subject.map((subject) => `urn:cid:${subject.digest.cid}`))].sort(),
    [...new Set(outputs)].sort(),
    'SLSA subjects omit or add computation outputs'
  );
  const bundle = JSON.parse(namedBlob('Sigstore Bundle'));
  assert.equal(
    bundle.messageSignature.messageDigest.digest,
    createHash('sha256').update(dsseBytes).digest('base64'),
    'Sigstore bundle does not sign this SLSA DSSE'
  );
  const sigstore = await import(
    pathToFileURL(join(resolve(verifierDir), '../../sigstore/dist/index.js'))
  );
  await sigstore.verify(bundle, dsseBytes, {
    certificateIssuer: 'https://token.actions.githubusercontent.com',
    ...(process.env.GITHUB_WORKFLOW_REF
      ? {
          certificateIdentityURI: `https://github.com/${process.env.GITHUB_WORKFLOW_REF}`,
        }
      : {}),
    ...(process.env.GITHUB_SHA
      ? {
          certificateOIDs: { '1.3.6.1.4.1.57264.1.3': process.env.GITHUB_SHA },
        }
      : {}),
  });
}
console.log(
  `Validated ${scans.length} scan credential(s), report outputs/blobs, and finalized computation${requireTee === 'tee' ? ' with notary/TEE identity' : ''}.`
);
