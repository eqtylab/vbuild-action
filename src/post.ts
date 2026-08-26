import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as path from 'path';
import * as fs from 'fs';
import * as zlib from 'zlib';
import { sign as sigstoreSign } from 'sigstore';
import {
  createDsseSlsaPredicateFromEnv,
  createEqtyCliRunner,
  getGitHubContext,
  waitForNotaryReady,
} from './common';

// Audience expected by the public-good Fulcio instance; also the default used
// by sigstore-js's CIContextProvider.
const OIDC_TOKEN_AUDIENCE = 'sigstore';
const OIDC_TOKEN_MAX_ATTEMPTS = 5;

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

function parseEmbeddedOutputBlobFilenames(input: string): Set<string> {
  return new Set(
    input
      .split(/\r?\n|,/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  );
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

    // Check if main step completed successfully
    if (!extractDir || !inputCid || !signer) {
      core.warning('Main step did not complete successfully. Skipping post step.');
      return;
    }

    // Get inputs
    const output = core.getInput('output', { required: true });
    const artifactName = core.getInput('artifact-name') || 'vbuild-manifest';
    const slsaProvenance = core.getBooleanInput('slsa-provenance');
    const sigstore = core.getBooleanInput('sigstore');
    const useSudo = core.getBooleanInput('sudo');
    const embeddedOutputBlobInput = core.getInput('embedded-output-blobs');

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
    const embeddedOutputBlobFilenames = parseEmbeddedOutputBlobFilenames(embeddedOutputBlobInput);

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
        // sigstore-js v4 hardcodes `fetchOnConflict: false`, so a Rekor 409
        // (which sigstore-js's own HTTP retry can trigger when the first
        // POST landed but the response was lost) bubbles up as a fatal
        // error. The entry exists in Rekor either way — skip our manifest
        // bundle registration and continue.
        let sigstoreBundle: unknown;
        try {
          sigstoreBundle = await sigstoreSign(slsaDsseBytes, { tlogUpload: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('equivalent entry already exists')) throw err;
          core.warning(
            `Sigstore signing reported a duplicate Rekor entry; skipping bundle registration. ${msg}`
          );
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
    const computeUrn = await eqtyCli([
      'integrity',
      'add-computation-statement',
      '--input',
      inputCid,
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
    const manifestFile = 'vbuild-manifest.json';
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

    // Also write a small companion file with these values and include it in the
    // uploaded artifact, so a downstream job (which receives the artifact, not
    // this post-step's outputs) can read them without parsing the manifest.
    const outputsFile = 'vbuild-outputs.json';
    fs.writeFileSync(
      outputsFile,
      JSON.stringify({
        manifestCid,
        rekorLogIndex: rekorLogIndex ?? null,
        rekorLogId: rekorLogId ?? null,
        sigstoreBundle: sigstoreBundlePath ?? null,
      })
    );

    // Generate viewer URL with base64-url-encoded gzipped manifest
    const manifestContent = fs.readFileSync(manifestFile);
    const gzipped = zlib.gzipSync(manifestContent);
    const base64Url = gzipped.toString('base64url');
    const viewerUrl = `https://vbuild-viewer.vercel.app#manifest=${base64Url}`;
    core.setOutput('viewer-url', viewerUrl);

    // Add link to workflow summary
    await core.summary
      .addHeading('VBuild Viewer', 3)
      .addRaw('Copy the URL below and paste it in your browser:')
      .addEOL()
      .addCodeBlock(viewerUrl)
      .write();

    // Upload manifest as artifact
    core.info('Uploading manifest artifact...');
    const artifactClient = new artifact.DefaultArtifactClient();
    const artifactFiles = [manifestFile, outputsFile];
    if (sigstoreBundlePath) artifactFiles.push(sigstoreBundlePath);
    await artifactClient.uploadArtifact(artifactName, artifactFiles, '.');
    core.info('Manifest uploaded successfully.');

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
