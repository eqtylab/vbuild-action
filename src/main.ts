import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import {
  createEqtyCliRunner,
  getGitHubContext,
  VCOMP_NOTARY_URL,
  waitForNotaryReady,
} from './common';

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

    if (sigstore && !slsaProvenance) {
      throw new Error('Input `sigstore` requires `slsa-provenance` to be true.');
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

    // Save state for post step
    core.saveState('extractDir', extractDir);
    core.saveState('inputCid', inputCid);
    core.saveState('signer', signer);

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
