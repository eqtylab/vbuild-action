import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as path from 'path';
import * as fs from 'fs';
import * as zlib from 'zlib';
import { createDsseSlsaPredicateFromEnv, createEqtyCliRunner, getGitHubContext } from './common';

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

    const eqtyCli = createEqtyCliRunner(squashfsPath);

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
    const slsaDsseCid = await eqtyCli(['cid', 'compute', slsaDsseFile, '--store', 'true']);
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

    // Create computation statement for build
    core.info(`Creating computation statement with output: ${output}`);
    const computeUrn = await eqtyCli([
      'integrity',
      'add-computation-statement',
      '--input',
      inputCid,
      '--output',
      `${outputCid},${slsaDsseCid}`,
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

    // Add SLSA attestation blob to manifest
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
