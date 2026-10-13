#!/usr/bin/env node
// Release/build refs carry dist/cli, never a checked-in binary on source branches.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cwd = join(root, 'cli');
if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('The bundled action runtime currently targets Linux x86_64.');
}
execFileSync('cargo', ['build', '--release', '--locked'], { cwd, stdio: 'inherit' });
const metadata = JSON.parse(
  execFileSync('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'], { cwd })
);
const binary = join(metadata.target_directory, 'release', 'vbuild-cli');
const dest = join(root, 'dist', 'cli');
// Replace only the generated CLI bundle, preserving the TypeScript bundles.
rmSync(dest, { recursive: true, force: true });
mkdirSync(join(dest, 'bin'), { recursive: true });
mkdirSync(join(dest, 'lib'), { recursive: true });
copyFileSync(binary, join(dest, 'bin', 'vbuild-cli'));
chmodSync(join(dest, 'bin', 'vbuild-cli'), 0o755);

// Bundle the ELF interpreter and all dynamic libraries to work on older TEE
// runners too, without Nix paths or a host-glibc version assumption.
const headers = execFileSync('readelf', ['-l', binary], { encoding: 'utf8' });
const interpreter = headers.match(/Requesting program interpreter: ([^\]]+)/)?.[1];
if (!interpreter) throw new Error('Expected a dynamically linked Linux CLI.');
copyFileSync(interpreter, join(dest, 'lib', 'ld-linux-x86-64.so.2'));
const libraries = execFileSync('ldd', [binary], { encoding: 'utf8' });
if (libraries.includes('not found')) throw new Error(`Unresolved CLI libraries:\n${libraries}`);
for (const line of libraries.split('\n')) {
  const match = line.match(/^\s*(\S+) => (\/\S+) \(/);
  if (match) copyFileSync(match[2], join(dest, 'lib', match[1]));
}
const launcher = join(dest, 'vbuild-cli');
writeFileSync(
  launcher,
  '#!/bin/sh\nset -eu\nruntime=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n' +
    'exec "$runtime/lib/ld-linux-x86-64.so.2" --library-path "$runtime/lib" "$runtime/bin/vbuild-cli" "$@"\n',
  { mode: 0o755 }
);
execFileSync(launcher, ['--help'], { stdio: 'inherit' });
