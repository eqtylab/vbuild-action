import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as exec from '@actions/exec';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import {
  createEqtyCliRunner,
  findTerminalOutputCids,
  getGitHubContext,
  MANIFEST_FILE,
  OUTPUTS_FILE,
  ParentLink,
  jobArtifactName,
  parseListInput,
  VCOMP_NOTARY_URL,
  waitForNotaryReady,
} from './common';

/**
 * Download the manifest artifact published by each parent job in this run.
 * Returns the local path of each parent's manifest, keyed by job ID.
 */
async function downloadParentManifests(
  parentJobs: string[],
  artifactName: string
): Promise<Map<string, string>> {
  const downloadRoot = fs.mkdtempSync(
    path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'vbuild-parents-')
  );
  const artifactClient = new artifact.DefaultArtifactClient();
  const manifests = new Map<string, string>();

  for (const job of parentJobs) {
    const name = jobArtifactName(artifactName, job);
    core.info(`Downloading manifest artifact ${name} from parent job ${job}...`);

    let parentArtifact: artifact.Artifact;
    try {
      ({ artifact: parentArtifact } = await artifactClient.getArtifact(name));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not find manifest artifact ${name} for parent job ${job}. Ensure ${job} is listed in ` +
          `this job's \`needs:\`, runs vbuild-action, and uses the same \`artifact-name\`. (${msg})`
      );
    }

    if (!parentArtifact.digest) {
      core.warning(`Manifest artifact ${name} has no digest; skipping download integrity check.`);
    }

    const downloadPath = path.join(downloadRoot, job);
    const { digestMismatch } = await artifactClient.downloadArtifact(parentArtifact.id, {
      path: downloadPath,
      expectedHash: parentArtifact.digest,
    });
    if (digestMismatch) {
      throw new Error(`Digest mismatch downloading manifest artifact ${name}.`);
    }

    const manifestPath = path.join(downloadPath, MANIFEST_FILE);
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Manifest artifact ${name} does not contain ${MANIFEST_FILE}.`);
    }
    manifests.set(job, manifestPath);
  }

  return manifests;
}

/**
 * How a parent job linked its summary to the viewer, from the
 * `vbuild-outputs.json` in its manifest artifact. Older parents have no
 * `linkMode`, which counts as embedded.
 */
function readParentLink(dir: string): ParentLink {
  try {
    const outputs = JSON.parse(fs.readFileSync(path.join(dir, OUTPUTS_FILE), 'utf8'));
    return { linkMode: outputs.linkMode ?? 'embedded', viewerUrl: outputs.viewerUrl ?? null };
  } catch {
    return { linkMode: 'embedded', viewerUrl: null };
  }
}

async function run(): Promise<void> {
  try {
    const appImagePath = path.resolve(__dirname, '..', '..', 'eqty-cli.AppImage');
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqty-cli-'));
    const squashfsPath = path.join(extractDir, 'squashfs-root');

    const { repoOwner, repoName, repoRef, repoRev } = getGitHubContext();

    // Get inputs
    const signer = core.getInput('signer', { required: true });
    const slsaProvenance = core.getBooleanInput('slsa-provenance');
    const sigstore = core.getBooleanInput('sigstore');
    const useSudo = core.getBooleanInput('sudo');
    const artifactName = core.getInput('artifact-name') || 'vbuild-manifest';
    const parentJobs = parseListInput(core.getInput('parent-jobs'));

    if (sigstore && !slsaProvenance) {
      throw new Error('Input `sigstore` requires `slsa-provenance` to be true.');
    }

    const invalidParentJobs = parentJobs.filter((job) => !/^[A-Za-z0-9_-]+$/.test(job));
    if (invalidParentJobs.length > 0) {
      throw new Error(
        `Invalid job ID(s) in \`parent-jobs\`: ${invalidParentJobs.join(', ')}. ` +
          'Job IDs may only contain letters, digits, `_` and `-`; separate them with commas or newlines.'
      );
    }

    // Setup eqty-cli
    core.info('Setting up eqty-cli...');

    // Make AppImage executable
    fs.chmodSync(appImagePath, '755');

    // Extract AppImage to temp directory
    core.info(`Extracting AppImage to ${extractDir}...`);
    await exec.exec(appImagePath, ['--appimage-extract'], {
      cwd: extractDir,
    });

    const eqtyCli = createEqtyCliRunner(squashfsPath, useSudo);

    // Include dot files and direcories when computing CID
    await eqtyCli(['config', 'set', 'cid_ignore.include_hidden_files', 'true']);

    // Ignore .git directory when computing CID
    fs.writeFileSync(`${process.cwd()}/.cidignore`, '.git/\n.cidignore\n');

    if (signer === 'vcomp-notary') {
      await waitForNotaryReady();
      core.info('Creating vcomp-notary DID...');
      await eqtyCli([
        'did',
        'add',
        'v-comp-notary',
        '--url',
        VCOMP_NOTARY_URL,
        '--type',
        'secp256r1',
        signer,
      ]);
    }

    if (signer === 'soft-key') {
      const softKey = core.getInput('soft-key', { required: true });
      core.info('Importing soft-key DID from provided private key...');
      await eqtyCli([
        'did',
        'add',
        'import',
        '--type',
        'secp256r1',
        '--format',
        'hex',
        'soft-key',
        softKey,
      ]);
    }

    // Set active DID
    core.info(`Setting active DID: ${signer}`);
    await eqtyCli(['did', 'set-active', signer]);

    // Register build input
    core.info('Registering build input...');
    const inputCid = await eqtyCli(['cid', 'compute', './']);
    await eqtyCli(['integrity', 'add-data-statement', '--data-cid', inputCid]);
    const inputMetadata = {
      name: 'GitHub Repo',
      assetType: 'Code',
      repoOwner,
      repoName,
      repoRef,
      repoRev,
    };
    const inputMetadataFile = 'input-metadata.json';
    fs.writeFileSync(inputMetadataFile, JSON.stringify(inputMetadata));
    await eqtyCli([
      'integrity',
      'add-metadata-statement',
      '--subject',
      `urn:cid:${inputCid}`,
      '--metadata',
      inputMetadataFile,
    ]);

    // Import parent job manifests so their statements and blobs are carried
    // into this job's generated manifest, and record their terminal outputs as inputs to this
    // job's computation.
    const parentOutputCids: string[] = [];
    const parentLinks: ParentLink[] = [];
    if (parentJobs.length > 0) {
      const downloaded = await downloadParentManifests(parentJobs, artifactName);
      for (const [job, manifestPath] of downloaded) {
        await eqtyCli(['manifest', 'import', '--file', manifestPath]);
        const outputCids = findTerminalOutputCids(
          JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        );
        if (outputCids.length === 0) {
          throw new Error(`Manifest from parent job ${job} has no computation outputs to link.`);
        }
        core.info(`Linking outputs of parent job ${job}: ${outputCids.join(', ')}`);
        parentOutputCids.push(...outputCids);
        parentLinks.push(readParentLink(path.dirname(manifestPath)));
      }
    }

    // Save state for post step
    core.saveState('extractDir', extractDir);
    core.saveState('inputCid', inputCid);
    core.saveState('signer', signer);
    core.saveState('parentOutputCids', JSON.stringify(parentOutputCids));
    core.saveState('parentLinks', JSON.stringify(parentLinks));
    // The link service URL is read here, not in the post step: steps between
    // the two can set environment variables for the rest of the job.
    const linkServiceInput = core.getInput('link-service-url');
    core.saveState(
      'linkServiceUrl',
      linkServiceInput === 'off'
        ? ''
        : linkServiceInput || process.env.VBUILD_LINK_SERVICE_URL || ''
    );

    core.info('Main step completed. Input registered successfully.');
  } catch (error) {
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed('An unexpected error occurred');
    }
  }
}

run();
