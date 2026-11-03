import * as crypto from 'crypto';
import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as path from 'path';
import * as fs from 'fs';
import {
  actionTempDir,
  createVbuildCliRunner,
  exposeVbuildCli,
  findTerminalOutputCids,
  getGitHubContext,
  MANIFEST_FILE,
  OUTPUTS_FILE,
  ParentLink,
  jobArtifactName,
  parseListInput,
  readOutputSpec,
  VCOMP_NOTARY_URL,
  waitForNotaryReady,
} from './common';
import { readCosignSpec } from './cosign';

/**
 * Download the manifest artifact published by each parent job in this run.
 * Returns the local path of each parent's manifest, keyed by job ID.
 */
async function downloadParentManifests(
  parentJobs: string[],
  artifactName: string
): Promise<{ downloadRoot: string; manifests: Map<string, string> }> {
  const downloadRoot = fs.mkdtempSync(path.join(actionTempDir(), 'vbuild-parents-'));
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

  return { downloadRoot, manifests };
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
    if (process.platform !== 'linux' || process.arch !== 'x64') {
      throw new Error('vbuild-action currently requires Linux x86_64.');
    }
    const binaryPath = path.resolve(__dirname, '..', 'cli', 'vbuild-cli');
    // The session holds the signing key. The post step removes it (and the
    // other directories listed in tempDirs), even when this step fails.
    const sessionPath = fs.mkdtempSync(path.join(actionTempDir(), 'vbuild-session-'));
    core.saveState('sessionPath', sessionPath);
    const tempDirs: string[] = [];
    const saveTempDirs = () => core.saveState('tempDirs', JSON.stringify(tempDirs));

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

    // Checked here so a bad combination fails before the build runs; the post
    // step reads the same inputs again.
    const outputSpec = readOutputSpec((name) => core.getInput(name));
    if (outputSpec.image && core.getInput('embedded-output-blobs').trim()) {
      throw new Error(
        '`embedded-output-blobs` applies to an `output` path, not to `output-image`.'
      );
    }

    if (signer !== 'soft-key' && signer !== 'vcomp-notary') {
      throw new Error(`Unsupported signer: ${signer}`);
    }
    // Checked now so a wrong input fails before the job's own steps run.
    readCosignSpec((name) => core.getInput(name), signer);
    const vbuildCli = createVbuildCliRunner(binaryPath, sessionPath, useSudo);
    if (signer === 'vcomp-notary') await waitForNotaryReady();
    const softKey = signer === 'soft-key' ? core.getInput('soft-key', { required: true }) : '';
    if (softKey) core.setSecret(softKey);
    await vbuildCli(
      ['init', '--signer', signer, '--notary-url', VCOMP_NOTARY_URL],
      softKey ? { VBUILD_SOFT_KEY: softKey } : {}
    );

    // Retain the action's existing CID ignore behavior.
    fs.writeFileSync(`${process.cwd()}/.cidignore`, '.git/\n.cidignore\n');

    // Register build input
    core.info('Registering build input...');
    const inputCid = await vbuildCli(['cid', 'compute', './']);
    await vbuildCli(['integrity', 'add-data-statement', '--data-cid', inputCid]);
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
    await vbuildCli([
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
      const { downloadRoot, manifests: downloaded } = await downloadParentManifests(
        parentJobs,
        artifactName
      );
      tempDirs.push(downloadRoot);
      saveTempDirs();
      for (const [job, manifestPath] of downloaded) {
        await vbuildCli(['manifest', 'import', '--file', manifestPath]);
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

    // Snapshot the original evidence before exposing the append-only interface.
    const baselineDir = fs.mkdtempSync(path.join(actionTempDir(), 'vbuild-baseline-'));
    tempDirs.push(baselineDir);
    saveTempDirs();
    const baselinePath = path.join(baselineDir, MANIFEST_FILE);
    await vbuildCli(['manifest', 'generate', '--file', baselinePath]);
    core.saveState('baselinePath', baselinePath);
    core.saveState(
      'baselineDigest',
      crypto.createHash('sha256').update(fs.readFileSync(baselinePath)).digest('hex')
    );

    // Save state for post step
    core.saveState('binaryPath', binaryPath);
    tempDirs.push(path.dirname(exposeVbuildCli(binaryPath, sessionPath, useSudo)));
    saveTempDirs();
    core.setOutput('input-cid', inputCid);
    core.exportVariable('VBUILD_INPUT_CID', inputCid);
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
