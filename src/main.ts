import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { createEqtyCliRunner, getGitHubContext } from './common';

async function run(): Promise<void> {
  try {
    const appImagePath = path.resolve(__dirname, '..', '..', 'eqty-cli.AppImage');
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqty-cli-'));
    const squashfsPath = path.join(extractDir, 'squashfs-root');

    const { repoOwner, repoName, repoRef, repoRev } = getGitHubContext();

    // Get inputs
    const signerDid = core.getInput('signer_did', { required: true });
    const createDid = core.getInput('create_did');

    // Setup eqty-cli
    core.info('Setting up eqty-cli...');

    // Make AppImage executable
    fs.chmodSync(appImagePath, '755');

    // Extract AppImage to temp directory
    core.info(`Extracting AppImage to ${extractDir}...`);
    await exec.exec(appImagePath, ['--appimage-extract'], {
      cwd: extractDir,
    });

    const eqtyCli = createEqtyCliRunner(squashfsPath);

    // Create DID if specified
    if (createDid) {
      core.info(`Creating DID: ${createDid}`);
      await eqtyCli(['did', 'add', 'new', '--type', 'secp256r1', createDid]);
    }

    if (signerDid === 'vcomp-notary') {
      core.info('Creating vcomp-notary DID...');
      await eqtyCli([
        'did',
        'add',
        'v-comp-notary',
        '--url',
        'http://127.0.0.1:8066',
        '--type',
        'secp256r1',
        signerDid,
      ]);
    }

    if (signerDid === 'soft-key') {
      const softKey = core.getInput('soft_key', { required: true });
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
    core.info(`Setting active DID: ${signerDid}`);
    await eqtyCli(['did', 'set-active', signerDid]);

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
    core.saveState('signerDid', signerDid);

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
