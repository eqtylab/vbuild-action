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

/**
 * keyless: a Sigstore (Fulcio) certificate for the job's GitHub OIDC identity,
 * which names the repository and workflow. notary: this job's notary key,
 * which names the runner the job ran on.
 */
export type CosignSigner = 'keyless' | 'notary';

export interface CosignSpec {
  image: string;
  signer: CosignSigner;
  sign: boolean;
  attestations: Attestation[];
  tlogUpload: boolean;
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
  const cosignSigner = getInput('cosign-signer').trim().toLowerCase() || 'keyless';
  if (cosignSigner !== 'keyless' && cosignSigner !== 'notary') {
    throw new Error('`cosign-signer` must be keyless or notary.');
  }
  if (cosignSigner === 'notary' && signer !== 'vcomp-notary') {
    throw new Error(
      '`cosign-signer: notary` needs `signer: vcomp-notary`, which holds the signing key.'
    );
  }
  const sign = getInput('cosign-sign').trim().toLowerCase();
  if (sign !== 'true' && sign !== 'false') {
    throw new Error('`cosign-sign` must be true or false.');
  }
  // A keyless certificate expires minutes after it is issued, so a verifier
  // needs the Rekor entry to know the signature was made while it was valid.
  const tlog = getInput('cosign-tlog-upload').trim().toLowerCase();
  if (tlog !== '' && tlog !== 'true' && tlog !== 'false') {
    throw new Error('`cosign-tlog-upload` must be true or false.');
  }
  if (cosignSigner === 'keyless' && tlog === 'false') {
    throw new Error(
      '`cosign-signer: keyless` always uploads to Rekor; use `cosign-signer: notary` to sign without it.'
    );
  }
  return {
    image,
    signer: cosignSigner,
    sign: sign === 'true',
    attestations,
    tlogUpload: cosignSigner === 'keyless' || tlog === 'true',
  };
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

const MANIFEST_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];

export interface ImageRef {
  /** The reference as given, without its tag or digest. */
  name: string;
  /** Host the registry API is served from. */
  host: string;
  repository: string;
  /** Tag or digest. */
  reference: string;
}

/** Split an image reference the way docker does, defaulting to docker.io and `latest`. */
export function parseImageRef(ref: string): ImageRef {
  let rest = ref.trim();
  let reference = '';
  const at = rest.indexOf('@');
  if (at >= 0) {
    reference = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  const lastSlash = rest.lastIndexOf('/');
  const colon = rest.lastIndexOf(':');
  if (colon > lastSlash) {
    if (!reference) reference = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  if (!rest) throw new Error(`Invalid image reference ${JSON.stringify(ref)}`);
  const slash = rest.indexOf('/');
  const first = slash < 0 ? '' : rest.slice(0, slash);
  const hasDomain = first.includes('.') || first.includes(':') || first === 'localhost';
  let host = hasDomain ? first : 'docker.io';
  let repository = hasDomain ? rest.slice(slash + 1) : rest;
  if (host === 'docker.io') {
    host = 'registry-1.docker.io';
    if (!repository.includes('/')) repository = `library/${repository}`;
  }
  return { name: rest, host, repository, reference: reference || 'latest' };
}

/** Basic credentials for host from the docker config cosign also reads, if any. */
export function registryAuth(host: string, configFile?: string): string | undefined {
  const file =
    configFile ??
    path.join(
      process.env.DOCKER_CONFIG || path.join(process.env.HOME || '', '.docker'),
      'config.json'
    );
  let config: { auths?: Record<string, { auth?: string }> };
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  const keys =
    host === 'registry-1.docker.io'
      ? ['https://index.docker.io/v1/', 'index.docker.io', 'docker.io']
      : [host, `https://${host}`];
  for (const key of keys) {
    const auth = config.auths?.[key]?.auth;
    if (auth) return auth;
  }
  return undefined;
}

type Fetch = typeof fetch;

/** GET a registry URL, answering a Bearer or Basic challenge once. */
async function registryGet(
  url: string,
  accept: string,
  auth: string | undefined,
  fetchFn: Fetch
): Promise<Response> {
  const get = (authorization?: string) =>
    fetchFn(url, {
      headers: { Accept: accept, ...(authorization ? { Authorization: authorization } : {}) },
      signal: AbortSignal.timeout(60_000),
    });
  const first = await get();
  if (first.status !== 401) return first;
  const challenge = first.headers.get('www-authenticate') ?? '';
  if (/^basic/i.test(challenge)) {
    if (!auth) return first;
    return get(`Basic ${auth}`);
  }
  const params = Object.fromEntries(
    Array.from(challenge.matchAll(/(\w+)="([^"]*)"/g), (m) => [m[1], m[2]])
  );
  if (!/^bearer/i.test(challenge) || !params.realm) return first;
  const tokenUrl = new URL(params.realm);
  if (params.service) tokenUrl.searchParams.set('service', params.service);
  if (params.scope) tokenUrl.searchParams.set('scope', params.scope);
  const tokenRes = await fetchFn(tokenUrl, {
    headers: auth ? { Authorization: `Basic ${auth}` } : {},
    signal: AbortSignal.timeout(60_000),
  });
  if (!tokenRes.ok) {
    throw new Error(`Registry token request to ${tokenUrl.origin} failed: HTTP ${tokenRes.status}`);
  }
  const body = (await tokenRes.json()) as { token?: string; access_token?: string };
  const token = body.token ?? body.access_token;
  if (!token) throw new Error(`Registry token response from ${tokenUrl.origin} has no token`);
  return get(`Bearer ${token}`);
}

interface Manifest {
  digest: string;
  config?: string;
  children: string[];
}

async function fetchManifest(
  ref: ImageRef,
  reference: string,
  auth: string | undefined,
  fetchFn: Fetch
): Promise<Manifest> {
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(ref.host);
  const url = `${local ? 'http' : 'https'}://${ref.host}/v2/${ref.repository}/manifests/${reference}`;
  const res = await registryGet(url, MANIFEST_TYPES.join(', '), auth, fetchFn);
  if (!res.ok) throw new Error(`Fetching ${ref.name}:${reference} failed: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const digest = `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
  const body = JSON.parse(bytes.toString('utf8')) as {
    config?: { digest?: string };
    manifests?: { digest?: string }[];
  };
  return {
    digest,
    config: body.config?.digest,
    children: (body.manifests ?? []).flatMap((m) => (m.digest ? [m.digest] : [])),
  };
}

/**
 * Resolve an image reference to `name@digest` once, so every cosign call
 * signs the same manifest. With expectedImageId (the image ID vbuild recorded
 * for output-image), the registry image must be that image: its config
 * digest, a platform manifest's digest or config digest in an index, or the
 * index digest itself (Docker's containerd image store uses that as the image ID).
 */
export async function resolveImage(
  image: string,
  expectedImageId?: string,
  options: { fetch?: Fetch; dockerConfig?: string } = {}
): Promise<string> {
  const fetchFn = options.fetch ?? fetch;
  const ref = parseImageRef(image);
  const auth = registryAuth(ref.host, options.dockerConfig);
  const top = await fetchManifest(ref, ref.reference, auth, fetchFn);
  if (ref.reference.startsWith('sha256:') && ref.reference !== top.digest) {
    throw new Error(`Registry returned ${top.digest} for ${image}`);
  }
  if (expectedImageId) {
    let matches = top.config === expectedImageId || top.digest === expectedImageId;
    for (const child of matches ? [] : top.children) {
      if (
        child === expectedImageId ||
        (await fetchManifest(ref, child, auth, fetchFn)).config === expectedImageId
      ) {
        matches = true;
        break;
      }
    }
    if (!matches) {
      throw new Error(
        `${image} (${top.digest}${top.config ? `, config ${top.config}` : ''}) is not the image ` +
          `this job built (${expectedImageId}).`
      );
    }
  }
  return `${ref.name}@${top.digest}`;
}

/**
 * Sign the image (unless spec.sign is false) and attest the manifest and the
 * other predicates to it, keyless or with the notary's key. For keyless,
 * idToken gives a fresh GitHub OIDC token for each cosign call; it reaches
 * cosign through the environment, never the logged command line. Registry credentials come
 * from the job's docker config, as for any cosign run. A missing predicate
 * file is skipped with a warning: a scan that failed may not have written one.
 */
export async function cosignAttest(
  cosign: string,
  spec: CosignSpec,
  manifestFile: string,
  options: { imageId?: string; idToken?: () => Promise<string> } = {}
): Promise<void> {
  if (spec.signer === 'keyless' && !options.idToken) {
    throw new Error('Keyless cosign signing needs a GitHub OIDC token.');
  }
  const target = await resolveImage(spec.image, options.imageId);
  core.info(
    `${spec.sign ? 'Signing and attesting' : 'Attesting'} ${target} (${spec.signer})` +
      (options.imageId ? `, the image this job built (${options.imageId})` : '')
  );
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value;
  }
  const keyArgs: string[] = [];
  if (spec.signer === 'notary') {
    env.VAULT_ADDR = `${VCOMP_NOTARY_URL}/vault`;
    // The notary doesn't check it, but cosign won't run without one.
    env.VAULT_TOKEN = 'unused';
    keyArgs.push('--key', NOTARY_KEY);
  }
  const tlogArgs = spec.tlogUpload ? [] : ['--tlog-upload=false', '--use-signing-config=false'];
  const run = async (args: string[]) => {
    if (options.idToken) env.SIGSTORE_ID_TOKEN = await options.idToken();
    await exec.exec(cosign, [...args, ...keyArgs, '--yes', ...tlogArgs, target], { env });
  };

  if (spec.sign) {
    core.info('Signing the image with cosign...');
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
    core.info(`Attesting ${file} as ${type}...`);
    await run(['attest', '--predicate', file, '--type', type]);
  }
}
