import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as exec from '@actions/exec';
import * as path from 'path';
import * as fs from 'fs';
import * as zlib from 'zlib';
import { sign as sigstoreSign } from 'sigstore';
import { createDsseSlsaPredicateFromEnv, createEqtyCliRunner, getGitHubContext } from './common';

async function attachManifestToOciImage(manifestPath: string, image: string): Promise<void> {
  const username = core.getInput('oci-registry-username');
  const password = core.getInput('oci-registry-password');
  const artifactType = core.getInput('oci-artifact-type');

  const args = ['attach', manifestPath, image];
  if (username) {
    args.push('--username', username);
  }
  if (password) {
    args.push('--password', password);
  }
  if (artifactType) {
    args.push('--artifact-type', artifactType);
  }

  core.info(`Attaching manifest to ${image} as an OCI referrer artifact...`);
  try {
    // `vbuild` is expected to be on PATH (true on vbuild runners; users on
    // other runners must install it themselves before this step runs).
    const result = await exec.getExecOutput('vbuild', args, {
      ignoreReturnCode: true,
      silent: false,
    });
    if (result.exitCode !== 0) {
      throw new Error(`vbuild attach exited with code ${result.exitCode}: ${result.stderr.trim()}`);
    }
  } catch (err) {
    if (err instanceof Error && /ENOENT|not found/i.test(err.message)) {
      throw new Error(
        '`vbuild` was not found on PATH. The OCI attach step requires the vbuild CLI to be installed on the runner.'
      );
    }
    throw err;
  }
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

        core.info('Signing SLSA DSSE with Sigstore and uploading to Rekor...');
        const sigstoreBundleFile = 'sigstore-bundle.json';
        const slsaDsseBytes = fs.readFileSync(slsaDsseFile);
        const sigstoreBundle = await sigstoreSign(slsaDsseBytes, { tlogUpload: true });
        fs.writeFileSync(sigstoreBundleFile, JSON.stringify(sigstoreBundle, null, 2));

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
      [outputCid, slsaDsseCid, sigstoreBundleCid]
        .filter((cid): cid is string => Boolean(cid))
        .join(','),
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

    // Generate viewer URL with base64-url-encoded gzipped manifest
    const manifestContent = fs.readFileSync(manifestFile);
    const gzipped = zlib.gzipSync(manifestContent);
    const base64Url = gzipped.toString('base64url');
    const viewerUrl = `https://vbuild-viewer.vercel.app#manifest=${base64Url}`;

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
    await artifactClient.uploadArtifact(artifactName, [manifestFile], '.');
    core.info('Manifest uploaded successfully.');

    // Expose the manifest path so downstream workflow steps can find it
    // without having to know where it lives on disk.
    const manifestAbsolutePath = path.resolve(manifestFile);
    core.setOutput('manifest', manifestAbsolutePath);

    // Optionally attach the manifest to an OCI image as a referrer artifact.
    const ociImage = core.getInput('oci-image');
    if (ociImage) {
      await attachManifestToOciImage(manifestAbsolutePath, ociImage);
    }

    core.info('Post step completed. Output and computation registered successfully.');
  } catch (error) {
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed('An unexpected error occurred');
    }
  }
}

run();
