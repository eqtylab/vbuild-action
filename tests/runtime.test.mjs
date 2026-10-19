import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
  buildOutputMetadata,
  createVbuildCliRunner,
  exposeVbuildCli,
  imageDescriptor,
  preserveBaseline,
  readOutputSpec,
  removeTempDirs,
} = require(process.env.VBUILD_TEST_COMMON);

test('later-step wrapper binds the session and preserves quoted paths and arguments', () => {
  const root = mkdtempSync(join(tmpdir(), "vbuild-'quoted path-"));
  const oldPath = process.env.PATH;
  const oldSession = process.env.VBUILD_SESSION;
  const oldEnv = process.env.GITHUB_ENV;
  const oldOutput = process.env.GITHUB_OUTPUT;
  const oldGithubPath = process.env.GITHUB_PATH;
  try {
    const session = join(root, "session's files");
    mkdirSync(session);
    const binary = join(root, "binary's path");
    writeFileSync(
      binary,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n',
      { mode: 0o755 }
    );
    for (const key of ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH']) {
      const file = join(root, key);
      writeFileSync(file, '');
      process.env[key] = file;
    }
    const wrapper = exposeVbuildCli(binary, session, false);
    const args = [
      'output',
      'add',
      "report's filename.json",
      '--metadata',
      'metadata with spaces.json',
    ];
    const result = JSON.parse(execFileSync(wrapper, args, { encoding: 'utf8' }));
    assert.deepEqual(result, ['--session', session, '--append-only', ...args]);
    assert.equal(process.env.VBUILD_SESSION, session);
  } finally {
    for (const [key, value] of Object.entries({
      PATH: oldPath,
      VBUILD_SESSION: oldSession,
      GITHUB_ENV: oldEnv,
      GITHUB_OUTPUT: oldOutput,
      GITHUB_PATH: oldGithubPath,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('runner preserves CLI failures and passes initialization values through the environment', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vbuild-runner-tests-'));
  try {
    const binary = join(root, 'cli');
    writeFileSync(
      binary,
      '#!/usr/bin/env node\n' +
        'if(process.argv.includes("fail")){console.error("signing refused");process.exit(7)}\n' +
        'console.log(process.env.VBUILD_SOFT_KEY || "ok")\n',
      { mode: 0o755 }
    );
    const run = createVbuildCliRunner(binary, join(root, 'session'));
    assert.equal(await run(['init'], { VBUILD_SOFT_KEY: 'test-value' }), 'test-value');
    await assert.rejects(run(['fail']), /exited with code 7: signing refused/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finalization preserves original records even when generated state omits or replaces them', () => {
  const baseline = {
    version: '3',
    statements: { original: { id: 'original' } },
    contexts: { original: { value: 'trusted' } },
    blobs: { original: 'original-bytes' },
  };
  const changed = {
    version: '3',
    statements: { original: { id: 'replaced' }, extension: { id: 'extension' } },
    contexts: {},
    blobs: { extension: 'new-bytes' },
  };
  const result = preserveBaseline(changed, baseline);
  assert.deepEqual(result.statements.original, baseline.statements.original);
  assert.deepEqual(result.contexts.original, baseline.contexts.original);
  assert.equal(result.blobs.original, baseline.blobs.original);
  assert.deepEqual(result.statements.extension, changed.statements.extension);
  assert.throws(() => preserveBaseline({ ...changed, version: '2' }, baseline), /version mismatch/);
});

test('cleanup removes the session and other temporary directories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vbuild-cleanup-tests-'));
  try {
    const session = join(root, 'session');
    mkdirSync(join(session, 'statements'), { recursive: true, mode: 0o700 });
    writeFileSync(join(session, 'signer.json'), '{}', { mode: 0o600 });
    const baseline = join(root, 'baseline');
    mkdirSync(baseline);
    await removeTempDirs(session, false, [baseline, join(root, 'missing'), '']);
    assert.equal(existsSync(session), false);
    assert.equal(existsSync(baseline), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('exactly one of output and output-image is accepted, with a valid asset type', () => {
  const spec = (inputs) => readOutputSpec((name) => inputs[name] ?? '');
  assert.deepEqual(spec({ output: 'dist' }), {
    path: 'dist',
    image: undefined,
    assetType: undefined,
    metadataPath: undefined,
  });
  assert.deepEqual(
    spec({ 'output-image': 'app:ci', 'output-asset-type': 'Model', 'output-metadata': 'm.json' }),
    {
      path: undefined,
      image: 'app:ci',
      assetType: 'Model',
      metadataPath: 'm.json',
    }
  );
  assert.throws(() => spec({}), /exactly one/);
  assert.throws(() => spec({ output: 'dist', 'output-image': 'app:ci' }), /exactly one/);
  assert.throws(
    () => spec({ output: 'dist', 'output-asset-type': 'Not a type' }),
    /output-asset-type/
  );
});

test('an image is identified by its image ID alone, in fixed bytes', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  // vbuild-scan-action writes these exact bytes for the image it scans.
  assert.equal(imageDescriptor(digest), `{"imageId":"${digest}","type":"OCIImage"}`);
  assert.throws(() => imageDescriptor('sha256:abc'), /Invalid image ID/);
  assert.throws(() => imageDescriptor(''), /Invalid image ID/);
});

test('output metadata layers defaults, the metadata file and the asset type input', () => {
  const defaults = { name: 'Build Output', assetType: 'Dataset' };
  assert.deepEqual(buildOutputMetadata(defaults, undefined, undefined), defaults);
  assert.deepEqual(
    buildOutputMetadata(defaults, { name: 'Model weights', version: '2' }, 'Model'),
    {
      name: 'Model weights',
      assetType: 'Model',
      version: '2',
    }
  );
  assert.deepEqual(
    buildOutputMetadata(defaults, { assetType: 'Document' }, undefined).assetType,
    'Document'
  );
  assert.throws(
    () => buildOutputMetadata(defaults, ['not', 'an', 'object'], undefined),
    /JSON object/
  );
  assert.throws(
    () => buildOutputMetadata(defaults, { name: '' }, undefined),
    /non-empty string `name`/
  );
});
