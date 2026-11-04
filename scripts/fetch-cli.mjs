#!/usr/bin/env node
// Copies the vbuild CLI bundle pinned by `vbuildCli` in package.json into
// dist/cli/. eqtylab/vbuild builds and publishes it (cli/package.sh, the cli
// workflow) as an image FROM scratch with the bundle at /vbuild. Pulling it
// needs `docker login ghcr.io`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { vbuildCli: image } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (!/^ghcr\.io\/eqtylab\/vbuild-cli(:[\w.-]+)?@sha256:[0-9a-f]{64}$/.test(image ?? '')) {
  throw new Error(
    `package.json vbuildCli must pin ghcr.io/eqtylab/vbuild-cli by digest, got ${image}`
  );
}

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const dest = join(root, 'dist', 'cli');
// The command is never run: a scratch image needs one to create a container.
const container = docker('create', '--platform', 'linux/amd64', image, '/vbuild/vbuild');
try {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  docker('cp', `${container}:/vbuild`, dest);
} finally {
  docker('rm', container);
}
execFileSync(join(dest, 'vbuild'), ['--version'], { stdio: 'inherit' });
