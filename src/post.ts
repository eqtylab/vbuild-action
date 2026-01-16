import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as github from '@actions/github';
import * as path from 'path';
import * as fs from 'fs';
import * as zlib from 'zlib';
import AdmZip from 'adm-zip';
import { createEqtyCliRunner, getGitHubContext } from './common';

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
    const { repoOwner, repoName, repoRef, repoRev, ciWorkflow, ciJob } = getGitHubContext();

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

    // Fetch workflow logs from GitHub API
    core.info('Fetching workflow logs...');
    const logsFile = 'workflow-logs.txt';
    let logsCid: string | null = null;
    try {
      const token = core.getInput('github-token') || process.env.GITHUB_TOKEN;
      if (token) {
        const octokit = github.getOctokit(token);
        const runId = parseInt(process.env.GITHUB_RUN_ID || '0', 10);
        const [owner, repo] = (process.env.GITHUB_REPOSITORY || '').split('/');

        if (runId && owner && repo) {
          const response = await octokit.rest.actions.downloadWorkflowRunLogs({
            owner,
            repo,
            run_id: runId,
          });

          // The response is a zip archive containing log files
          const logsData = response.data as unknown as ArrayBuffer;
          const zipBuffer = Buffer.from(logsData);

          // Extract and concatenate all log files from the zip
          const zip = new AdmZip(zipBuffer);
          const zipEntries = zip.getEntries();
          let allLogs = '';
          for (const entry of zipEntries) {
            if (!entry.isDirectory) {
              allLogs += `\n=== ${entry.entryName} ===\n`;
              allLogs += entry.getData().toString('utf8');
            }
          }
          fs.writeFileSync(logsFile, allLogs);
          core.info('Workflow logs downloaded and extracted successfully.');

          // Compute CID for logs
          logsCid = await eqtyCli(['cid', 'compute', logsFile, '--store', 'true']);
          await eqtyCli(['integrity', 'add-data-statement', '--data-cid', logsCid]);

          const logsMetadata = {
            name: 'Workflow Logs',
            assetType: 'File',
          };
          const logsMetadataFile = 'logs-metadata.json';
          fs.writeFileSync(logsMetadataFile, JSON.stringify(logsMetadata));
          await eqtyCli([
            'integrity',
            'add-metadata-statement',
            '--subject',
            `urn:cid:${logsCid}`,
            '--metadata',
            logsMetadataFile,
          ]);
        }
      } else {
        core.warning('No GitHub token available. Skipping workflow logs capture.');
      }
    } catch (error) {
      core.warning(`Failed to fetch workflow logs: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }

    // Create computation statement for build (with logs CID if available)
    const outputCids = logsCid ? `${outputCid},${logsCid}` : outputCid;
    core.info(`Creating computation statement with outputs: ${outputCids}`);
    const computeUrn = await eqtyCli([
      'integrity',
      'add-computation-statement',
      '--input',
      inputCid,
      '--output',
      outputCids,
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
