import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as artifact from '@actions/artifact';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// Paths within the extracted nix store
// TODO: manage everything with app image better
const GLIBC_STORE_PATH = 'nix/store/8p33is69mjdw3bi1wmi8v2zpsxir8nwd-glibc-2.40-66';
const EQTY_CLI_STORE_PATH = 'nix/store/7bxbkmddjw7zm9346azvi7ry05c7qkbk-eqty-cli-0.0.0';

/**
 * Find all 'lib' directories in the nix store for library path resolution.
 */
function findLibPaths(nixStorePath: string): string {
  const libPaths: string[] = [];

  function searchDir(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const fullPath = path.join(dir, entry.name);
        if (entry.name === 'lib') {
          libPaths.push(fullPath);
        }
        // Continue searching subdirectories
        try {
          searchDir(fullPath);
        } catch {
          // Ignore permission errors
        }
      }
    }
  }

  searchDir(nixStorePath);
  return libPaths.join(':');
}

/**
 * Run eqty-cli with the correct linker and library paths.
 *
 * AppImages normally use FUSE to mount themselves, but GitHub Actions runners
 * don't support FUSE or user namespaces. We work around this by:
 * 1. Extracting the AppImage using --appimage-extract
 * 2. Running the binary directly using the bundled glibc's dynamic linker
 *    with the library paths from the extracted nix store
 */
async function runEqtyCli(squashfsPath: string, args: string[]): Promise<string> {
  const linkerPath = path.join(squashfsPath, GLIBC_STORE_PATH, 'lib/ld-linux-x86-64.so.2');
  const binaryPath = path.join(squashfsPath, EQTY_CLI_STORE_PATH, 'bin/eqty-cli');
  const nixStorePath = path.join(squashfsPath, 'nix/store');

  const libPath = findLibPaths(nixStorePath);

  const fullArgs = ['--library-path', libPath, binaryPath, ...args];

  const result = await exec.getExecOutput(linkerPath, fullArgs);
  if (result.exitCode !== 0) {
    throw new Error(`eqty-cli exited with code ${result.exitCode}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function run(): Promise<void> {
  try {
    const actionPath = path.resolve(__dirname, '..');
    const appImagePath = path.join(actionPath, 'eqty-cli.AppImage');
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eqty-cli-'));
    const squashfsPath = path.join(extractDir, 'squashfs-root');

    const repoOwner = process.env.GITHUB_REPOSITORY?.split('/')[0] || 'unknown-owner';
    const repoName = process.env.GITHUB_REPOSITORY?.split('/')[1] || 'unknown-repo';
    const repoRef = process.env.GITHUB_REF || 'unknown-branch';
    const repoRev = process.env.GITHUB_SHA || 'unknown-commit';

    const ciWorkflow = process.env.GITHUB_WORKFLOW || 'unknown-workflow';
    const ciJob = process.env.GITHUB_JOB || 'unknown-job';

    // Get inputs
    const output = core.getInput('output', { required: true });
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

    const eqtyCli = async (args: string[]): Promise<string> => {
      core.info(`Running: eqty-cli ${args.join(' ')}...`);
      const output = await runEqtyCli(squashfsPath, args);
      core.info(`done.`);
      return output;
    };

    // Create DID if specified
    if (createDid) {
      core.info(`Creating DID: ${createDid}`);
      await eqtyCli(['did', 'add', 'new', '--type', 'secp256r1', createDid]);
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

    // Upload manifest as artifact
    core.info('Uploading manifest artifact...');
    const artifactClient = new artifact.DefaultArtifactClient();
    await artifactClient.uploadArtifact('vbuild-manifest', [manifestFile], '.');
    core.info('Manifest uploaded successfully.');
  } catch (error) {
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed('An unexpected error occurred');
    }
  }
}

run();
