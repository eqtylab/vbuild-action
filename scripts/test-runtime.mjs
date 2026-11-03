#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const output = mkdtempSync(join(tmpdir(), 'vbuild-runtime-tests-'));
try {
  execFileSync(
    process.execPath,
    [
      require.resolve('@vercel/ncc/dist/ncc/cli.js'),
      'build',
      'src/common.ts',
      '-o',
      join(output, 'common'),
    ],
    { stdio: 'inherit' }
  );
  execFileSync(
    process.execPath,
    [
      require.resolve('@vercel/ncc/dist/ncc/cli.js'),
      'build',
      'src/sharedManifest.ts',
      '-o',
      join(output, 'shared'),
    ],
    { stdio: 'inherit' }
  );
  execFileSync(
    process.execPath,
    [
      require.resolve('@vercel/ncc/dist/ncc/cli.js'),
      'build',
      'src/cosign.ts',
      '-o',
      join(output, 'cosign'),
    ],
    { stdio: 'inherit' }
  );
  execFileSync(
    process.execPath,
    ['--test', 'tests/runtime.test.mjs', 'tests/shared-manifest.test.mjs', 'tests/cosign.test.mjs'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        VBUILD_TEST_COMMON: join(output, 'common/index.js'),
        VBUILD_TEST_SHARED: join(output, 'shared/index.js'),
        VBUILD_TEST_COSIGN: join(output, 'cosign/index.js'),
      },
    }
  );
} finally {
  rmSync(output, { recursive: true, force: true });
}
