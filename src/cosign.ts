import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { VCOMP_NOTARY_URL } from './common';

export const COSIGN_VERSION = 'v3.1.4';
// From the release's cosign_checksums.txt.
const COSIGN_SHA256: Record<string, string> = {
  x64: '424e2c97d0b45fd7a6b608a87f090f35633f4c23ece5f092d48bba11aaf4bbfa',
  arm64: 'ade83b7aac62e131cacfe96d958948b2150cc9efec46a570a2649b8e27dedad2',
};
const COSIGN_ARCH: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };

// The notary's Vault Transit-compatible key. Despite the name, on VBuild
// runners it signs with this job's container key, the `registeredBy` DID of
// the job's manifest (only a notary in system-only mode uses the system key).
const NOTARY_KEY = 'hashivault://SYSTEM_KEY';

export const MANIFEST_TYPE = 'https://eqtylab.io/vbuild/manifest/v1';

export interface Attestation {
  type: string;
  path: string;
}

export interface CosignSpec {
  image: string;
  sign: boolean;
  attestations: Attestation[];
}

/** Parse `cosign-attestations`: one `<predicate type>=<file>` per line. */
export function parseAttestations(input: string): Attestation[] {
  const attestations: Attestation[] = [];
  for (const raw of input.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf('=');
    const type = at < 0 ? '' : line.slice(0, at).trim();
    const file = at < 0 ? '' : line.slice(at + 1).trim();
    if (!type || !file) {
      throw new Error(
        `Invalid \`cosign-attestations\` line ${JSON.stringify(line)}: use <predicate type>=<file>.`
      );
    }
    attestations.push({ type, path: file });
  }
  return attestations;
}

/** The cosign inputs, or undefined when `cosign-image` is not set. */
export function readCosignSpec(
  getInput: (name: string) => string,
  signer: string
): CosignSpec | undefined {
  const image = getInput('cosign-image').trim();
  const attestations = parseAttestations(getInput('cosign-attestations'));
  if (!image) {
    if (attestations.length > 0) {
      throw new Error('`cosign-attestations` needs `cosign-image`.');
    }
    return undefined;
  }
  if (signer !== 'vcomp-notary') {
    throw new Error('`cosign-image` needs `signer: vcomp-notary`, which holds the signing key.');
  }
  const sign = getInput('cosign-sign').trim().toLowerCase();
  if (sign !== 'true' && sign !== 'false') {
    throw new Error('`cosign-sign` must be true or false.');
  }
  return { image, sign: sign === 'true', attestations };
}

/** Download the pinned cosign release into dir and check it against its published checksum. */
export async function installCosign(dir: string): Promise<string> {
  const arch = COSIGN_ARCH[process.arch];
  if (process.platform !== 'linux' || !arch) {
    throw new Error(
      `cosign attestation runs on Linux x64 or arm64, not ${process.platform} ${process.arch}.`
    );
  }
  const url = `https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/cosign-linux-${arch}`;
  core.info(`Downloading cosign ${COSIGN_VERSION}...`);
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`Downloading ${url} failed: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (digest !== COSIGN_SHA256[process.arch]) {
    throw new Error(
      `cosign download has sha256 ${digest}, expected ${COSIGN_SHA256[process.arch]}.`
    );
  }
  const binary = path.join(dir, 'cosign');
  fs.writeFileSync(binary, bytes, { mode: 0o755 });
  return binary;
}

/**
 * Sign the image (unless spec.sign is false) and attest the manifest and the
 * other predicates to it with the notary's key. Registry credentials come
 * from the job's docker config, as for any cosign run. A missing predicate
 * file is skipped with a warning: a scan that failed may not have written one.
 */
export async function cosignAttest(
  cosign: string,
  spec: CosignSpec,
  manifestFile: string,
  options: { notaryUrl?: string; tlogUpload?: boolean } = {}
): Promise<void> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value;
  }
  env.VAULT_ADDR = `${options.notaryUrl ?? VCOMP_NOTARY_URL}/vault`;
  // The notary doesn't check it, but cosign won't run without one.
  env.VAULT_TOKEN = 'unused';
  const tlogArgs =
    options.tlogUpload === false ? ['--tlog-upload=false', '--use-signing-config=false'] : [];
  const run = (args: string[]) =>
    exec.exec(cosign, [...args, '--key', NOTARY_KEY, '--yes', ...tlogArgs, spec.image], { env });

  if (spec.sign) {
    core.info(`Signing ${spec.image} with cosign...`);
    await run(['sign']);
  }
  for (const { type, path: file } of [
    { type: MANIFEST_TYPE, path: manifestFile },
    ...spec.attestations,
  ]) {
    if (!fs.existsSync(file)) {
      core.warning(`Not attesting ${type}: ${file} does not exist.`);
      continue;
    }
    core.info(`Attesting ${file} to ${spec.image} as ${type}...`);
    await run(['attest', '--predicate', file, '--type', type]);
  }
}
