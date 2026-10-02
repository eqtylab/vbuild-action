import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as zlib from 'zlib';
import { sign as sigstoreSign } from 'sigstore';
import {
  createDsseSlsaPredicateFromEnv,
  createEqtyCliRunner,
  getGitHubContext,
  LinkMode,
  MANIFEST_FILE,
  OUTPUTS_FILE,
  ParentLink,
  jobArtifactName,
  parseListInput,
  waitForNotaryReady,
} from './common';

// Audience expected by the public-good Fulcio instance; also the default used
// by sigstore-js's CIContextProvider.
const OIDC_TOKEN_AUDIENCE = 'sigstore';
const OIDC_TOKEN_MAX_ATTEMPTS = 5;

const SHARED_MANIFEST_MAX_ATTEMPTS = 5;
const VIEWER_URL = 'https://vbuild-viewer.vercel.app';
// GitHub drops a step summary larger than 1 MiB; leave room for the text around the link.
const MAX_SUMMARY_LINK_LENGTH = 1_000_000;

// Render an error and its full `cause` chain. sigstore-js wraps the real
// failure (e.g. the network error behind "error retrieving identity token") in
// a `cause`, which `error.message` alone drops, so failures show up in the log
// as an opaque one-liner. Use this anywhere we report a caught error.
function describeError(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  let description = err.stack ?? `${err.name}: ${err.message}`;
  let cause: unknown = (err as { cause?: unknown }).cause;
  while (cause !== undefined) {
    if (cause instanceof Error) {
      description += `\nCaused by: ${cause.stack ?? `${cause.name}: ${cause.message}`}`;
      cause = (cause as { cause?: unknown }).cause;
    } else {
      description += `\nCaused by: ${String(cause)}`;
      cause = undefined;
    }
  }
  return description;
}

// Fetch the GitHub OIDC identity token with our own retry loop so a transient
// failure doesn't crash the whole job. @actions/core's getIDToken surfaces a
// real error message (unlike sigstore-js, which masks it) and we retry on
// every failure with backoff, rather than the narrow set sigstore-js retries
// on internally.
async function fetchIdentityTokenWithRetry(): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= OIDC_TOKEN_MAX_ATTEMPTS; attempt++) {
    try {
      return await core.getIDToken(OIDC_TOKEN_AUDIENCE);
    } catch (err) {
      lastError = err;
      core.warning(
        `Failed to retrieve GitHub OIDC identity token (attempt ${attempt}/${OIDC_TOKEN_MAX_ATTEMPTS}): ${describeError(
          err
        )}`
      );
      if (attempt < OIDC_TOKEN_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  throw new Error(
    `Could not retrieve GitHub OIDC identity token for Sigstore signing after ${OIDC_TOKEN_MAX_ATTEMPTS} attempts: ${describeError(
      lastError
    )}`
  );
}

const REKOR_URL = 'https://rekor.sigstore.dev';

// sigstore-js v4 hardcodes `fetchOnConflict: false`, so when its own HTTP retry
// re-submits an entry whose first POST landed but whose response was lost,
// Rekor answers 409 with the existing entry's UUID and signing fails. That
// entry holds everything the bundle needs (our signature, certificate and
// inclusion proof), so fetch it and rebuild the bundle in the same format
// sigstore-js produces. Returns null if the entry can't be fetched or is not
// for these DSSE bytes.
async function recoverSigstoreBundle(conflict: string, dsseBytes: Buffer): Promise<unknown> {
  const uuid = conflict.match(/UUID ([0-9a-f]+)/)?.[1];
  if (!uuid) return null;

  let entries: Record<string, RekorEntry> | null = null;
  for (let attempt = 1; attempt <= 3 && !entries; attempt++) {
    try {
      const res = await fetch(`${REKOR_URL}/api/v1/log/entries/${uuid}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      entries = (await res.json()) as Record<string, RekorEntry>;
    } catch (err) {
      core.info(`Fetching Rekor entry ${uuid} failed (${describeError(err)}).`);
      if (attempt < 3) await sleepRandom(1000, 3000);
    }
  }
  const entry = entries ? Object.values(entries)[0] : undefined;
  if (!entry) return null;

  const body = JSON.parse(Buffer.from(entry.body, 'base64').toString('utf8')) as {
    apiVersion: string;
    kind: string;
    spec: {
      data: { hash: { algorithm: string; value: string } };
      signature: { content: string; publicKey: { content: string } };
    };
  };
  const dsseSha256 = crypto.createHash('sha256').update(dsseBytes).digest('hex');
  if (body.kind !== 'hashedrekord' || body.spec.data.hash.value !== dsseSha256) return null;

  const hexToBase64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64');
  const certificatePem = Buffer.from(body.spec.signature.publicKey.content, 'base64').toString();
  const proof = entry.verification.inclusionProof;
  return {
    mediaType: 'application/vnd.dev.sigstore.bundle+json;version=0.2',
    verificationMaterial: {
      x509CertificateChain: {
        certificates: [{ rawBytes: certificatePem.replace(/-----[A-Z ]+-----|\s/g, '') }],
      },
      tlogEntries: [
        {
          logIndex: String(entry.logIndex),
          logId: { keyId: hexToBase64(entry.logID) },
          kindVersion: { kind: body.kind, version: body.apiVersion },
          integratedTime: String(entry.integratedTime),
          inclusionPromise: { signedEntryTimestamp: entry.verification.signedEntryTimestamp },
          inclusionProof: {
            logIndex: String(proof.logIndex),
            rootHash: hexToBase64(proof.rootHash),
            treeSize: String(proof.treeSize),
            hashes: proof.hashes.map(hexToBase64),
            checkpoint: { envelope: proof.checkpoint },
          },
          canonicalizedBody: entry.body,
        },
      ],
      timestampVerificationData: {},
    },
    messageSignature: {
      messageDigest: { algorithm: 'SHA2_256', digest: hexToBase64(dsseSha256) },
      signature: body.spec.signature.content,
    },
  };
}

interface RekorEntry {
  body: string;
  integratedTime: number;
  logID: string;
  logIndex: number;
  verification: {
    signedEntryTimestamp: string;
    inclusionProof: {
      checkpoint: string;
      hashes: string[];
      logIndex: number;
      rootHash: string;
      treeSize: number;
    };
  };
}

function sleepRandom(minMs: number, maxMs: number): Promise<void> {
  const ms = minMs + Math.random() * (maxMs - minMs);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Every artifact named `name` in this run, newest first. Concurrent uploads can leave more than one
// artifact with the same name.
async function listCopies(
  client: artifact.ArtifactClient,
  name: string
): Promise<artifact.Artifact[]> {
  const { artifacts } = await client.listArtifacts();
  return artifacts.filter((a) => a.name === name).sort((a, b) => b.id - a.id);
}

const sameIds = (a: artifact.Artifact[], b: artifact.Artifact[]) =>
  a.length === b.length && a.every((copy, i) => copy.id === b[i].id);

// Another job deleted the artifact between our listing it and downloading it.
class ArtifactGoneError extends Error {}

async function downloadManifest(
  client: artifact.ArtifactClient,
  found: artifact.Artifact,
  dir: string
): Promise<string | null> {
  try {
    await client.downloadArtifact(found.id, { path: dir, expectedHash: found.digest });
  } catch (err) {
    // Deleted before the download looked it up (ArtifactNotFoundError) or while
    // it was fetching the download URL (a 404).
    if (
      err instanceof artifact.ArtifactNotFoundError ||
      /\(404\)|not found/i.test(err instanceof Error ? err.message : String(err))
    ) {
      throw new ArtifactGoneError(`Artifact ${found.name} (${found.id}) is gone.`);
    }
    throw err;
  }
  const manifestPath = path.join(dir, MANIFEST_FILE);
  return fs.existsSync(manifestPath) ? manifestPath : null;
}

function statementIds(manifestPath: string): string[] {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return Object.keys(manifest.statements ?? {});
}

/**
 * Merge this job's manifest into the run-wide `artifact-name` artifact, so that
 * artifact always holds the union of every job's manifest in the run.
 *
 * Artifacts are immutable, so this downloads the current shared manifest,
 * merges ours in, deletes the old artifact and uploads the merged one. There is
 * no atomic compare-and-swap, so concurrent jobs are handled optimistically:
 * retry if the shared artifact changed while merging or the upload collides,
 * then re-check after a random delay that our statements survived. Racing
 * uploads can briefly leave several copies of the shared artifact (or none,
 * between another job's delete and upload); every copy is merged in, so the
 * next attempt consolidates them into one. Children never read the shared
 * artifact (they use the per-job artifacts), so a lost update here only
 * affects the run-wide view.
 */
async function publishSharedManifest(
  client: artifact.ArtifactClient,
  name: string,
  ownManifest: string,
  ownOutputs: Record<string, unknown>,
  sigstoreBundlePath: string | undefined,
  eqtyCli: (args: string[]) => Promise<string>
): Promise<string | null> {
  const workRoot = fs.mkdtempSync(
    path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'vbuild-shared-')
  );
  const ownStatements = statementIds(ownManifest);

  for (let attempt = 1; attempt <= SHARED_MANIFEST_MAX_ATTEMPTS; attempt++) {
    const dir = fs.mkdtempSync(path.join(workRoot, 'attempt-'));
    let copies = await listCopies(client, name);
    if (copies.length === 0 && attempt > 1) {
      // Another job may be between deleting and re-uploading the shared artifact; don't
      // replace its union with our manifest alone.
      await sleepRandom(1000, 5000);
      copies = await listCopies(client, name);
    }

    const merged = path.join(dir, MANIFEST_FILE);
    fs.copyFileSync(ownManifest, merged);
    let copyGone = false;
    for (const copy of copies) {
      const copyDir = path.join(dir, `copy-${copy.id}`);
      let copyManifest: string | null;
      try {
        copyManifest = await downloadManifest(client, copy, copyDir);
      } catch (err) {
        if (!(err instanceof ArtifactGoneError)) throw err;
        copyGone = true;
        break;
      }
      if (copyManifest) {
        const next = path.join(dir, `merged-${copy.id}.json`);
        await eqtyCli(['manifest', 'merge', merged, copyManifest, '--out', next]);
        fs.renameSync(next, merged);
      }
    }
    // Another job replaced the shared artifact while we were downloading it.
    if (copyGone) {
      core.info(`Shared manifest ${name} changed while downloading; retrying.`);
      await sleepRandom(1000, 5000);
      continue;
    }

    const files = [merged];
    const outputs = path.join(dir, 'vbuild-outputs.json');
    const manifestCid = await eqtyCli(['cid', 'compute', merged]);
    fs.writeFileSync(outputs, JSON.stringify({ ...ownOutputs, manifestCid }));
    files.push(outputs);
    if (sigstoreBundlePath) {
      const bundle = path.join(dir, path.basename(sigstoreBundlePath));
      fs.copyFileSync(sigstoreBundlePath, bundle);
      files.push(bundle);
    }

    // Retry if another job replaced the shared artifact while we were merging.
    if (!sameIds(await listCopies(client, name), copies)) {
      core.info(`Shared manifest ${name} changed while merging; retrying.`);
      await sleepRandom(1000, 5000);
      continue;
    }

    // Delete every copy we merged (deleteArtifact removes the newest copy by name).
    const mergedIds = new Set(copies.map((copy) => copy.id));
    let deletedUnmerged = false;
    for (let i = 0; i < copies.length && !deletedUnmerged; i++) {
      const { id } = await client.deleteArtifact(name);
      deletedUnmerged = !mergedIds.has(id);
    }
    if (deletedUnmerged) {
      core.warning(`Deleted a shared manifest ${name} copy that was not merged; retrying.`);
      continue;
    }

    try {
      await client.uploadArtifact(name, files, dir);
    } catch (err) {
      core.info(`Upload of shared manifest ${name} failed (${describeError(err)}); retrying.`);
      await sleepRandom(1000, 5000);
      continue;
    }

    // Check that a concurrent job didn't overwrite our update or upload a second copy.
    await sleepRandom(2000, 5000);
    const published = await listCopies(client, name);
    if (published.length > 1) {
      core.info(`Found ${published.length} copies of shared manifest ${name}; merging them.`);
      continue;
    }
    // If it's already gone, another job replaced it: fall through and retry.
    const publishedManifest =
      published.length === 1
        ? await downloadManifest(client, published[0], path.join(dir, 'published')).catch((err) => {
            if (err instanceof ArtifactGoneError) return null;
            throw err;
          })
        : null;
    if (publishedManifest) {
      const publishedStatements = new Set(statementIds(publishedManifest));
      if (ownStatements.every((id) => publishedStatements.has(id))) {
        return publishedManifest;
      }
    }
    core.info(`Shared manifest ${name} was overwritten by another job; retrying.`);
  }

  return null;
}

// A cold first link can take the service a GitHub lookup and a Key Vault
// signature.
const LINK_SERVICE_TIMEOUT_MS = 30_000;
// The service answers 429 or 503 with Retry-After when it is busy; retry a
// couple of times, waiting no more than this in all.
const LINK_SERVICE_ATTEMPTS = 3;
const LINK_SERVICE_MAX_WAIT_S = 30;

// The audience the link service accepts OIDC tokens for.
const LINK_SERVICE_AUDIENCE = 'vbuild-link-service';

/**
 * Ask the cluster's link service for a short viewer link to the run-wide
 * manifest artifact `artifactName`. The job proves which repository and run it
 * is with a GitHub Actions OIDC token for the service's audience, so it needs
 * `permissions: id-token: write`; its GITHUB_TOKEN is never sent.
 * Returns null, with a warning, if there is no service or anything fails: the
 * caller then embeds the manifest in the link instead.
 */
async function createServiceLink(serviceUrl: string, artifactName: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(serviceUrl);
  } catch {
    core.warning(`Link service URL ${serviceUrl} is not a URL; embedding the manifest.`);
    return null;
  }
  // The token is only good for the link service, but still only send it over
  // HTTPS, or plain HTTP to a Service inside the cluster.
  const inCluster = /\.svc(\.cluster\.local)?$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && inCluster)) {
    core.warning(
      `Link service URL ${serviceUrl} must use https:// (or http:// to a cluster Service); ` +
        'embedding the manifest.'
    );
    return null;
  }
  let idToken: string;
  try {
    idToken = await core.getIDToken(LINK_SERVICE_AUDIENCE);
  } catch (err) {
    core.warning(
      `Could not get a GitHub OIDC token for the link service (${describeError(err)}). ` +
        'Short links need `permissions: id-token: write` on the job; embedding the manifest instead.'
    );
    return null;
  }
  try {
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${serviceUrl.replace(/\/+$/, '')}/v1/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ artifactName }),
        signal: AbortSignal.timeout(LINK_SERVICE_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
      const retryAfter = Math.min(Number(res.headers.get('Retry-After')) || 10, 30);
      if (
        (res.status === 429 || res.status === 503) &&
        attempt < LINK_SERVICE_ATTEMPTS &&
        waited + retryAfter <= LINK_SERVICE_MAX_WAIT_S
      ) {
        core.info(
          `Link service at ${serviceUrl} is busy (${res.status}); retrying in ${retryAfter}s.`
        );
        await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
        waited += retryAfter;
        continue;
      }
      if (res.ok && body.url) return body.url;
      core.warning(
        `Link service at ${serviceUrl} returned ${res.status}${body.message ? `: ${body.message}` : ''}; ` +
          'embedding the manifest in the link instead.'
      );
      return null;
    }
  } catch (err) {
    core.warning(
      `Could not reach the link service at ${serviceUrl} (${describeError(err)}); ` +
        'embedding the manifest in the link instead.'
    );
    return null;
  }
}

type Summary = typeof core.summary;

/** An embedded viewer link, in a code block to copy: some browsers don't follow links that long. */
function pasteLink(summary: Summary, url: string): void {
  summary.addRaw('Paste this into your browser:').addEOL().addCodeBlock(url);
}

/** A GitHub alert box (`> [!NOTE]`) under the link. `text` is Markdown on one line. */
function addAlert(summary: Summary, kind: 'NOTE' | 'WARNING', text: string): void {
  summary.addRaw(`\n\n> [!${kind}]\n> ${text}\n\n`);
}

/** url as an https URL safe to put in an HTML attribute, or null if it isn't one. */
function httpsHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.href.replace(/"/g, '%22') : null;
  } catch {
    return null;
  }
}

function findOutputFilesMatchingNames(outputPath: string, filenames: Set<string>): string[] {
  if (filenames.size === 0) {
    return [];
  }

  const outputStat = fs.lstatSync(outputPath);
  if (outputStat.isFile()) {
    return filenames.has(path.basename(outputPath)) ? [outputPath] : [];
  }

  const matches: string[] = [];
  const stack = [outputPath];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) {
      continue;
    }

    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && filenames.has(entry.name)) {
        matches.push(fullPath);
      }
    }
  }

  return matches;
}

async function run(): Promise<void> {
  try {
    // Retrieve state from main step
    const extractDir = core.getState('extractDir');
    const inputCid = core.getState('inputCid');
    const signer = core.getState('signer');
    const parentOutputCids: string[] = JSON.parse(core.getState('parentOutputCids') || '[]');
    const parentLinks: ParentLink[] = JSON.parse(core.getState('parentLinks') || '[]');

    // Check if main step completed successfully
    if (!extractDir || !inputCid || !signer) {
      core.warning('Main step did not complete successfully. Skipping post step.');
      return;
    }

    // Get inputs
    const output = core.getInput('output', { required: true });
    const artifactName = core.getInput('artifact-name') || 'vbuild-manifest';
    const parentJobs = parseListInput(core.getInput('parent-jobs'));
    const slsaProvenance = core.getBooleanInput('slsa-provenance');
    const sigstore = core.getBooleanInput('sigstore');
    const useSudo = core.getBooleanInput('sudo');
    const embeddedOutputBlobInput = core.getInput('embedded-output-blobs');
    // Resolved in the main step, before the job's own steps could change the
    // environment (a step can set VBUILD_LINK_SERVICE_URL through GITHUB_ENV,
    // and the service is sent the job's token).
    const linkServiceUrl = core.getState('linkServiceUrl');

    if (sigstore && !slsaProvenance) {
      throw new Error('Input `sigstore` requires `slsa-provenance` to be true.');
    }

    // Check if output exists
    if (!fs.existsSync(output)) {
      core.warning(`Build output not found at ${output}. Skipping post step.`);
      return;
    }

    const squashfsPath = path.join(extractDir, 'squashfs-root');
    const {
      repoOwner,
      repoName,
      repoRef,
      repoRev,
      ciWorkflow,
      ciJob,
      githubRunId,
      githubRunAttempt,
      ciRunUrl,
    } = getGitHubContext();

    const eqtyCli = createEqtyCliRunner(squashfsPath, useSudo);
    const embeddedOutputBlobFilenames = new Set(parseListInput(embeddedOutputBlobInput));

    if (signer === 'vcomp-notary') {
      await waitForNotaryReady();
    }

    // Set active DID (needed for signing in post step)
    core.info(`Setting active DID: ${signer}`);
    await eqtyCli(['did', 'set-active', signer]);

    // Register build output
    core.info(`Registering build output: ${output}`);
    const outputCid = await eqtyCli(['cid', 'compute', output]);
    await eqtyCli(['integrity', 'add-data-statement', '--data-cid', outputCid]);
    const outputIsDir = fs.lstatSync(output).isDirectory();
    const outputMetadata = {
      name: 'Build Output',
      assetType: outputIsDir ? 'Dataset' : 'File',
    };
    const outputMetadataFile = 'output-metadata.json';
    fs.writeFileSync(outputMetadataFile, JSON.stringify(outputMetadata));
    await eqtyCli([
      'integrity',
      'add-metadata-statement',
      '--subject',
      `urn:cid:${outputCid}`,
      '--metadata',
      outputMetadataFile,
    ]);

    let slsaDsseCid: string | undefined;
    let sigstoreBundleCid: string | undefined;
    let rekorLogIndex: string | undefined;
    let rekorLogId: string | undefined;
    let sigstoreBundlePath: string | undefined;

    if (slsaProvenance) {
      // Create SLSA attestation
      const slsaPredicate = createDsseSlsaPredicateFromEnv();
      const slsaPredicateFile = 'slsa-predicate.json';
      fs.writeFileSync(slsaPredicateFile, JSON.stringify(slsaPredicate));
      const slsaDsseFile = 'slsa-attestation.json';
      await eqtyCli([
        'in-toto-attestation',
        'sign',
        '--subject-name',
        'build_output',
        '--subject-cid',
        outputCid,
        '--predicate-type',
        'https://slsa.dev/provenance/v1',
        '--predicate',
        slsaPredicateFile,
        '--out',
        slsaDsseFile,
      ]);

      // Register SLSA attestation
      slsaDsseCid = await eqtyCli(['cid', 'compute', slsaDsseFile, '--store', 'true']);
      await eqtyCli(['integrity', 'add-data-statement', '--data-cid', slsaDsseCid]);
      const slsaAttestationMetadata = {
        name: 'SLSA Attestation',
        assetType: 'Attestation',
      };
      const slsaAttestationMetadataFile = 'slsa-attestation-metadata.json';
      fs.writeFileSync(slsaAttestationMetadataFile, JSON.stringify(slsaAttestationMetadata));
      await eqtyCli([
        'integrity',
        'add-metadata-statement',
        '--subject',
        `urn:cid:${slsaDsseCid}`,
        '--metadata',
        slsaAttestationMetadataFile,
      ]);

      if (sigstore) {
        // Sign and register SLSA DSSE with Sigstore/Rekor
        const hasGitHubOidcEnv =
          Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_URL) &&
          Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
        if (!hasGitHubOidcEnv && !process.env.SIGSTORE_ID_TOKEN) {
          throw new Error(
            'Sigstore signing requires OIDC token access. Ensure the workflow job grants `id-token: write`.'
          );
        }

        // Pre-fetch the OIDC token ourselves and hand it to sigstore-js via
        // SIGSTORE_ID_TOKEN. sigstore-js otherwise fetches it internally with
        // only two retries scoped to a narrow set of failures, so transient
        // OIDC issues (a momentary 401/403, a DNS blip, a malformed body)
        // would fail the run with an opaque "error retrieving identity token".
        if (hasGitHubOidcEnv && !process.env.SIGSTORE_ID_TOKEN) {
          process.env.SIGSTORE_ID_TOKEN = await fetchIdentityTokenWithRetry();
        }

        core.info('Signing SLSA DSSE with Sigstore and uploading to Rekor...');
        const sigstoreBundleFile = 'sigstore-bundle.json';
        const slsaDsseBytes = fs.readFileSync(slsaDsseFile);
        let sigstoreBundle: unknown;
        try {
          sigstoreBundle = await sigstoreSign(slsaDsseBytes, { tlogUpload: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('equivalent entry already exists')) throw err;
          core.info(`Sigstore signing reported a duplicate Rekor entry; recovering it. ${msg}`);
          sigstoreBundle = await recoverSigstoreBundle(msg, slsaDsseBytes);
          if (!sigstoreBundle) {
            core.warning(
              `Could not recover the existing Rekor entry; skipping bundle registration. ${msg}`
            );
          }
        }
        if (sigstoreBundle) {
          fs.writeFileSync(sigstoreBundleFile, JSON.stringify(sigstoreBundle, null, 2));
          // Keep the standalone bundle so it can be uploaded with the artifact
          // (enables `cosign verify-blob --bundle` against the transparency log).
          sigstoreBundlePath = sigstoreBundleFile;

          // Surface the Rekor transparency-log entry so callers can attach it
          // to published artifacts (e.g. as a repository property).
          const tlogEntry = (
            sigstoreBundle as {
              verificationMaterial?: {
                tlogEntries?: Array<{ logIndex?: string | number; logId?: { keyId?: string } }>;
              };
            }
          ).verificationMaterial?.tlogEntries?.[0];
          if (tlogEntry) {
            rekorLogIndex = String(tlogEntry.logIndex ?? '');
            core.setOutput('rekor-log-index', rekorLogIndex);
            if (tlogEntry.logId?.keyId) {
              rekorLogId = Buffer.from(tlogEntry.logId.keyId, 'base64').toString('hex');
              core.setOutput('rekor-log-id', rekorLogId);
            }
          }

          // Register Sigstore bundle
          sigstoreBundleCid = await eqtyCli([
            'cid',
            'compute',
            sigstoreBundleFile,
            '--store',
            'true',
          ]);
          await eqtyCli(['integrity', 'add-data-statement', '--data-cid', sigstoreBundleCid]);
          const sigstoreBundleMetadata = {
            name: 'Sigstore Bundle',
            assetType: 'Attestation',
          };
          const sigstoreBundleMetadataFile = 'sigstore-bundle-metadata.json';
          fs.writeFileSync(sigstoreBundleMetadataFile, JSON.stringify(sigstoreBundleMetadata));
          await eqtyCli([
            'integrity',
            'add-metadata-statement',
            '--subject',
            `urn:cid:${sigstoreBundleCid}`,
            '--metadata',
            sigstoreBundleMetadataFile,
          ]);
        }
      } else {
        core.info('Skipping Sigstore bundle creation and registration.');
      }
    } else {
      core.info('Skipping SLSA provenance DSSE creation and registration.');
    }

    if (embeddedOutputBlobFilenames.size > 0) {
      const matchingOutputFiles = findOutputFilesMatchingNames(output, embeddedOutputBlobFilenames);

      if (matchingOutputFiles.length === 0) {
        core.info(
          `No files matched embedded-output-blobs in output path ${output}: ${Array.from(
            embeddedOutputBlobFilenames
          ).join(', ')}`
        );
      } else {
        core.info(`Embedding ${matchingOutputFiles.length} output blob(s) in manifest.`);
        for (const matchingOutputFile of matchingOutputFiles) {
          await eqtyCli(['cid', 'compute', matchingOutputFile, '--store', 'true']);
        }
      }
    } else {
      core.info('No embedded output blobs requested.');
    }

    // Create computation statement for build
    core.info(`Creating computation statement with output: ${output}`);
    const computationInputs = Array.from(new Set([inputCid, ...parentOutputCids]));
    const computeUrn = await eqtyCli([
      'integrity',
      'add-computation-statement',
      '--input',
      computationInputs.join(','),
      '--output',
      outputCid,
    ]);
    const computationMetadata = {
      name: 'VBuild',
      description: `Build captured by vbuild-action`,
      repoOwner,
      repoName,
      repoRef,
      repoRev,
      ciWorkflow,
      ciJob,
      githubRunId,
      githubRunAttempt,
      ciRunUrl,
      ...(parentJobs.length > 0 ? { parentJobs } : {}),
    };
    const computationMetadataFile = 'computation-metadata.json';
    fs.writeFileSync(computationMetadataFile, JSON.stringify(computationMetadata));
    await eqtyCli([
      'integrity',
      'add-metadata-statement',
      '--subject',
      computeUrn,
      '--metadata',
      computationMetadataFile,
    ]);

    // Generate manifest
    const manifestFile = MANIFEST_FILE;
    core.info('Generating manifest...');
    await eqtyCli(['manifest', 'generate', '--file', manifestFile]);

    if (slsaDsseCid) {
      const tmpManifestFile = 'tmp-manifest.json';
      fs.renameSync(manifestFile, tmpManifestFile);
      await eqtyCli([
        'manifest',
        'add-stored-blob',
        slsaDsseCid,
        tmpManifestFile,
        '--file',
        manifestFile,
      ]);
      fs.unlinkSync(tmpManifestFile);
    }

    if (sigstoreBundleCid) {
      const tmpManifestFileWithSigstoreBundle = 'tmp-manifest-with-sigstore-bundle.json';
      fs.renameSync(manifestFile, tmpManifestFileWithSigstoreBundle);
      await eqtyCli([
        'manifest',
        'add-stored-blob',
        sigstoreBundleCid,
        tmpManifestFileWithSigstoreBundle,
        '--file',
        manifestFile,
      ]);
      fs.unlinkSync(tmpManifestFileWithSigstoreBundle);
    }

    // Surface the final manifest CID so callers can record it on published
    // artifacts (compute-only; the manifest itself is the uploaded artifact).
    const manifestCid = await eqtyCli(['cid', 'compute', manifestFile]);
    core.setOutput('manifest-cid', manifestCid);

    // Choose how the summary links to the viewer. The root job of a chain asks
    // the cluster's link service (when the runner has one) for a short link
    // to the run-wide manifest artifact, which shows every job in the chain as
    // it finishes. Later jobs follow what their parents did, so a chain posts
    // either one short link or a link per job with the manifest embedded.
    let linkMode: LinkMode = 'embedded';
    let serviceLink: string | null = null;
    if (parentJobs.length === 0) {
      if (linkServiceUrl) {
        serviceLink = await createServiceLink(linkServiceUrl, artifactName);
        if (serviceLink) linkMode = 'service';
      }
    } else if (
      parentLinks.length > 0 &&
      parentLinks.every((parent) => parent.linkMode === 'service' && parent.viewerUrl)
    ) {
      linkMode = 'service';
      serviceLink = parentLinks[0].viewerUrl;
    }

    // Also write a small companion file with these values and include it in the
    // uploaded artifact, so a downstream job (which receives the artifact, not
    // this post-step's outputs) can read them without parsing the manifest.
    const outputsFile = OUTPUTS_FILE;
    fs.writeFileSync(
      outputsFile,
      JSON.stringify({
        manifestCid,
        rekorLogIndex: rekorLogIndex ?? null,
        rekorLogId: rekorLogId ?? null,
        sigstoreBundle: sigstoreBundlePath ?? null,
        linkMode,
        viewerUrl: serviceLink,
      })
    );

    // Upload this job's manifest as its own artifact; downstream jobs import
    // it from here via `parent-jobs`.
    const jobArtifact = jobArtifactName(artifactName, ciJob);
    core.info(`Uploading manifest artifact ${jobArtifact}...`);
    const artifactClient = new artifact.DefaultArtifactClient();
    const artifactFiles = [manifestFile, outputsFile];
    if (sigstoreBundlePath) artifactFiles.push(sigstoreBundlePath);
    await artifactClient.uploadArtifact(jobArtifact, artifactFiles, '.');
    core.info('Manifest uploaded successfully.');

    // Merge it into the run-wide artifact. This job's own artifact is already
    // uploaded, so a failure here only warns.
    core.info(`Merging manifest into shared artifact ${artifactName}...`);
    let sharedManifest: string | null = null;
    try {
      sharedManifest = await publishSharedManifest(
        artifactClient,
        artifactName,
        manifestFile,
        JSON.parse(fs.readFileSync(outputsFile, 'utf8')),
        sigstoreBundlePath,
        eqtyCli
      );
      if (sharedManifest) {
        core.info('Shared manifest updated successfully.');
      } else {
        core.warning(
          `Could not update shared manifest artifact ${artifactName} after ` +
            `${SHARED_MANIFEST_MAX_ATTEMPTS} attempts; this job's manifest is in ${jobArtifact}.`
        );
      }
    } catch (err) {
      core.warning(
        `Could not update shared manifest artifact ${artifactName}: ${describeError(err)}. ` +
          `This job's manifest is in ${jobArtifact}.`
      );
    }

    if (linkMode === 'service' && serviceLink) {
      core.setOutput('viewer-url', serviceLink);
      // Later jobs rely on the root job's summary for the short link, so it
      // is written even if this job's own merge failed.
      if (parentJobs.length === 0) {
        const summary = core.summary.addHeading(`VBuild Viewer (${artifactName})`, 3);
        // A short link is short enough to click. It comes from the link
        // service, so it is only made a link once it parses as an https URL,
        // whose serialization escapes anything HTML-special.
        const href = httpsHref(serviceLink);
        if (href) {
          summary.addRaw(
            `<p><strong><a href="${href}">Open in the VBuild viewer</a></strong></p>`,
            true
          );
        } else {
          pasteLink(summary, serviceLink);
        }
        addAlert(
          summary,
          'NOTE',
          `Reads this run's \`${artifactName}\` artifact, which each VBuild job updates as it ` +
            'finishes. The link works for as long as the artifact is kept (around 90 days).'
        );
        await summary.write();
      } else if (sharedManifest) {
        core.info(
          `The root job's summary links to the run-wide manifest ${artifactName}, which now ` +
            'includes this job; not writing another summary.'
        );
      }
      // The short link only shows this job if it got into the run-wide
      // manifest. If it didn't, link this job's own manifest below too.
      if (sharedManifest) {
        core.info('Post step completed. Output and computation registered successfully.');
        return;
      }
    }

    // Link the summary to the merged manifest, which holds every vbuild job in
    // the run that finished before this one. GitHub drops a step summary over
    // 1 MiB, so fall back to this job's own manifest, then to no link at all.
    const viewerLink = (file: string) => {
      const url = `${VIEWER_URL}#manifest=${zlib.gzipSync(fs.readFileSync(file)).toString('base64url')}`;
      return url.length <= MAX_SUMMARY_LINK_LENGTH ? { file, url } : null;
    };
    const link = (sharedManifest ? viewerLink(sharedManifest) : null) ?? viewerLink(manifestFile);
    // In service mode this only runs when the merge failed, so the short link
    // doesn't show this job; point the output at this job's manifest instead.
    if (link) core.setOutput('viewer-url', link.url);

    // Each job writes its own summary, listed in the order jobs finished, so in
    // a run with several vbuild jobs only the last summary has every job.
    const jobCount = (file: string) =>
      Object.values(
        (
          JSON.parse(fs.readFileSync(file, 'utf8')) as {
            statements?: Record<string, { '@type'?: string }>;
          }
        ).statements ?? {}
      ).filter((statement) => statement['@type'] === 'ComputationRegistration').length;
    // Name the run-wide manifest, so independent chains (different
    // `artifact-name`s) in one run can be told apart.
    const heading = `VBuild Viewer (${artifactName})`;
    const summary = core.summary.addHeading(heading, 3);
    if (!link) {
      // Point to the merged artifact if this job got into it, else its own.
      const downloadArtifact = sharedManifest ? artifactName : jobArtifact;
      core.warning(
        `The manifest is too large for a viewer link in the job summary. Open ${MANIFEST_FILE} ` +
          `from the ${downloadArtifact} artifact in the VBuild Viewer instead.`
      );
      summary.addRaw(
        `<p><strong>The manifest is too large to put in a link</strong>, usually because the ` +
          `build's inputs or outputs include files it doesn't need, like <code>node_modules</code>, ` +
          `<code>dist</code> or <code>.cache</code>.</p>` +
          `<p>To view it:</p><ol>` +
          `<li>Download and unzip the <code>${downloadArtifact}</code> artifact from the ` +
          `Artifacts section at the bottom of this run's summary page.</li>` +
          `<li>Open the <a href="${VIEWER_URL}">VBuild Viewer</a>, choose Upload Manifest and ` +
          `select <code>${MANIFEST_FILE}</code>.</li></ol>`,
        true
      );
    } else {
      pasteLink(summary, link.url);
      const count = jobCount(link.file);
      if (linkMode !== 'service' && (parentJobs.length > 0 || count > 1)) {
        addAlert(
          summary,
          'NOTE',
          `Includes the ${count} job${count === 1 ? '' : 's'} finished so far. The last ` +
            `${heading} summary on this page has the whole run.`
        );
      }
    }
    if (linkMode === 'service') {
      addAlert(
        summary,
        'WARNING',
        link
          ? "This job couldn't be added to the run's short link, so this link has only this " +
              "job's manifest."
          : "This job couldn't be added to the run's short link, so the artifact above has " +
              "only this job's manifest."
      );
    }
    await summary.write();

    core.info('Post step completed. Output and computation registered successfully.');
  } catch (error) {
    // Log the full error (including any `cause` chain) so intermittent
    // failures are diagnosable, then fail with the concise message.
    core.error(describeError(error));
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed('An unexpected error occurred');
    }
  }
}

run();
