import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// URL of the vcomp-notary HTTP service running on the runner.
export const VCOMP_NOTARY_URL = 'http://127.0.0.1:8066';

/** Run the invocation-scoped CLI; stdout contains only command results. */
export function createVbuildCliRunner(
  binaryPath: string,
  sessionPath: string,
  useSudo = false
): (args: string[], env?: Record<string, string>) => Promise<string> {
  return async (args, env = {}): Promise<string> => {
    core.info(`Running vbuild-cli ${args[0]} ${args[1] ?? ''}...`);
    const fullArgs = ['--session', sessionPath, ...args];
    const inheritedEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined) inheritedEnv[name] = value;
    }
    const result = await exec.getExecOutput(
      useSudo ? 'sudo' : binaryPath,
      useSudo ? ['--preserve-env=VBUILD_SOFT_KEY', binaryPath, ...fullArgs] : fullArgs,
      { env: { ...inheritedEnv, ...env }, silent: true, ignoreReturnCode: true }
    );
    if (result.stderr) core.info(result.stderr.trim());
    if (result.exitCode !== 0) {
      throw new Error(`vbuild-cli exited with code ${result.exitCode}: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
}

/** Directory for the action's temporary files; the runner empties it after each job. */
export function actionTempDir(): string {
  return process.env.RUNNER_TEMP || os.tmpdir();
}

/**
 * Remove the session (which holds the signing key) and the action's other
 * temporary directories. A sudo session is root-owned, so it is removed with
 * sudo. Failures only warn: cleanup must not mask the step's own result.
 */
export async function removeTempDirs(
  sessionPath: string,
  useSudo: boolean,
  otherDirs: string[] = []
): Promise<void> {
  for (const dir of [sessionPath, ...otherDirs]) {
    if (!dir) continue;
    try {
      if (dir === sessionPath && useSudo) {
        const exitCode = await exec.exec('sudo', ['rm', '-rf', '--', dir], {
          silent: true,
          ignoreReturnCode: true,
        });
        if (exitCode !== 0) throw new Error(`sudo rm exited with code ${exitCode}`);
      } else {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch (err) {
      core.warning(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

/** Publish a session-bound wrapper for later steps, including composite actions. */
export function exposeVbuildCli(binaryPath: string, sessionPath: string, useSudo: boolean): string {
  // Keep the wrapper outside the session: with sudo, `init` makes the session
  // root-owned and private, and later steps reach it only through this wrapper.
  const binDir = fs.mkdtempSync(path.join(path.dirname(sessionPath), 'vbuild-bin-'));
  const wrapper = path.join(binDir, 'vbuild-cli');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nexec ${useSudo ? 'sudo ' : ''}${shellQuote(binaryPath)} --session ${shellQuote(sessionPath)} --append-only "$@"\n`,
    { mode: 0o755 }
  );
  core.addPath(binDir);
  core.exportVariable('VBUILD_SESSION', sessionPath);
  core.setOutput('vbuild-cli', wrapper);
  return wrapper;
}

/**
 * Poll the vcomp-notary /v1/isReady endpoint until it returns HTTP 200 or the
 * timeout is exceeded. Bubbles up the last error / status if the notary never
 * becomes ready.
 */
export async function waitForNotaryReady(
  url = `${VCOMP_NOTARY_URL}/v1/isReady`,
  timeoutMs = 120_000,
  intervalMs = 1_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: string = 'unknown';
  core.info(`Waiting for vcomp-notary at ${url} to be ready...`);
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        core.info('vcomp-notary is ready.');
        return;
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`vcomp-notary not ready after ${timeoutMs / 1000}s (last: ${lastError})`);
}

/**
 * Get common environment variables from GitHub Actions.
 */
export function getGitHubContext(): {
  repoOwner: string;
  repoName: string;
  repoRef: string;
  repoRev: string;
  ciWorkflow: string;
  ciJob: string;
  githubRunId: string;
  githubRunAttempt: string;
  repoUrl: string;
  ciRunUrl: string;
} {
  const repoOwner = process.env.GITHUB_REPOSITORY?.split('/')[0] || 'unknown-owner';
  const repoName = process.env.GITHUB_REPOSITORY?.split('/')[1] || 'unknown-repo';
  const repoRef = process.env.GITHUB_REF || 'unknown-branch';
  const repoRev = process.env.GITHUB_SHA || 'unknown-sha';
  const ciWorkflow = process.env.GITHUB_WORKFLOW || 'unknown-workflow';
  const ciJob = process.env.GITHUB_JOB || 'unknown-job';
  const githubRunId = process.env.GITHUB_RUN_ID || 'unknown-run-id';
  const githubRunAttempt = process.env.GITHUB_RUN_ATTEMPT || 'unknown-run-attempt';

  const repoUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`;
  const ciRunUrl = `${repoUrl}/actions/runs/${githubRunId}/attempts/${githubRunAttempt}`;

  return {
    repoOwner,
    repoName,
    repoRef,
    repoRev,
    ciWorkflow,
    ciJob,
    githubRunId,
    githubRunAttempt,
    repoUrl,
    ciRunUrl,
  };
}

export interface DsseSlsaPredicate {
  buildDefinition: {
    buildType: string;
    externalParameters: {
      workflow: {
        ref: string;
        repository: string;
        path: string;
      };
    };
    internalParameters: {
      github: {
        event_name: string;
        repository_id: string;
        repository_owner_id: string;
        runner_environment: string;
      };
    };
    resolvedDependencies: Array<{
      uri: string;
      digest: {
        gitCommit: string;
      };
    }>;
  };
  runDetails: {
    builder: {
      id: string;
    };
    metadata: {
      invocationId: string;
    };
  };
}

function getRequiredEnv(name: string, env: NodeJS.ProcessEnv): string {
  const value = env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function parseWorkflowPath(githubWorkflowRef: string, githubRepository: string): string {
  const repoPrefix = `${githubRepository}/`;
  const workflowRefTail = githubWorkflowRef.startsWith(repoPrefix)
    ? githubWorkflowRef.slice(repoPrefix.length)
    : githubWorkflowRef;
  const atIndex = workflowRefTail.lastIndexOf('@');
  const workflowPath = atIndex >= 0 ? workflowRefTail.slice(0, atIndex) : workflowRefTail;

  if (workflowPath === githubWorkflowRef || workflowPath.length === 0) {
    throw new Error(`could not parse workflow path from GITHUB_WORKFLOW_REF=${githubWorkflowRef}`);
  }

  return workflowPath;
}

/**
 * Build the same SLSA v1.0 predicate JSON as generate-dsse-json.sh from env vars.
 */
export function createDsseSlsaPredicateFromEnv(
  env: NodeJS.ProcessEnv = process.env
): DsseSlsaPredicate {
  const githubServerUrl = getRequiredEnv('GITHUB_SERVER_URL', env);
  const githubRepository = getRequiredEnv('GITHUB_REPOSITORY', env);
  const githubRef = getRequiredEnv('GITHUB_REF', env);
  const githubSha = getRequiredEnv('GITHUB_SHA', env);
  const githubEventName = getRequiredEnv('GITHUB_EVENT_NAME', env);
  const githubRepositoryId = getRequiredEnv('GITHUB_REPOSITORY_ID', env);
  const githubRepositoryOwnerId = getRequiredEnv('GITHUB_REPOSITORY_OWNER_ID', env);
  const runnerEnvironment = getRequiredEnv('RUNNER_ENVIRONMENT', env);
  const githubRunId = getRequiredEnv('GITHUB_RUN_ID', env);
  const githubRunAttempt = getRequiredEnv('GITHUB_RUN_ATTEMPT', env);
  const githubWorkflowRef = getRequiredEnv('GITHUB_WORKFLOW_REF', env);

  const workflowPath = parseWorkflowPath(githubWorkflowRef, githubRepository);
  const repositoryUrl = `${githubServerUrl}/${githubRepository}`;
  const dependencyUri = `git+${repositoryUrl}@${githubRef}`;
  const builderId = `${repositoryUrl}/${workflowPath}@${githubRef}`;
  const invocationId = `${repositoryUrl}/actions/runs/${githubRunId}/attempts/${githubRunAttempt}`;

  return {
    buildDefinition: {
      buildType: 'https://actions.github.io/buildtypes/workflow/v1',
      externalParameters: {
        workflow: {
          ref: githubRef,
          repository: repositoryUrl,
          path: workflowPath,
        },
      },
      internalParameters: {
        github: {
          event_name: githubEventName,
          repository_id: githubRepositoryId,
          repository_owner_id: githubRepositoryOwnerId,
          runner_environment: runnerEnvironment,
        },
      },
      resolvedDependencies: [
        {
          uri: dependencyUri,
          digest: {
            gitCommit: githubSha,
          },
        },
      ],
    },
    runDetails: {
      builder: {
        id: builderId,
      },
      metadata: {
        invocationId,
      },
    },
  };
}

// Name of the manifest file inside the uploaded artifact.
export const MANIFEST_FILE = 'vbuild-manifest.json';

// Companion file in the uploaded artifact with values downstream jobs read.
export const OUTPUTS_FILE = 'vbuild-outputs.json';

/**
 * How a job's summary links to the viewer:
 * - `service`: a short link through the cluster's link service to the run's
 *   merged manifest artifact. Only the root job posts it; it shows every job
 *   as it finishes.
 * - `embedded`: the manifest itself, gzipped in the link (one per job).
 */
export type LinkMode = 'service' | 'embedded';

export interface ParentLink {
  linkMode: LinkMode;
  viewerUrl: string | null;
}

/**
 * Parse a comma/newline-separated list input into trimmed, non-empty,
 * de-duplicated values (order preserved).
 */
export function parseListInput(input: string): string[] {
  return Array.from(
    new Set(
      input
        .split(/\r?\n|,/)
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
    )
  );
}

/**
 * Name of the per-job manifest artifact: `artifact-name` suffixed with the job
 * ID, so every job in a run gets a unique name and downstream jobs can find it
 * via `parent-jobs`.
 */
export function jobArtifactName(artifactName: string, job: string): string {
  return `${artifactName}-${job}`;
}

function toCidList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return values
    .filter((v): v is string => typeof v === 'string')
    .map((v) => (v.startsWith('urn:cid:') ? v.slice('urn:cid:'.length) : v));
}

/**
 * Return the terminal outputs of a manifest: outputs of ComputationRegistration
 * statements that no other computation in the same manifest consumes. These are
 * what a downstream job builds on; earlier ancestors stay reachable through the
 * imported graph.
 */
export function findTerminalOutputCids(manifest: unknown): string[] {
  const statements = Object.values(
    (manifest as { statements?: Record<string, unknown> })?.statements ?? {}
  ) as Array<{ '@type'?: string; input?: unknown; output?: unknown }>;
  const computations = statements.filter((s) => s['@type'] === 'ComputationRegistration');

  const consumed = new Set(computations.flatMap((s) => toCidList(s.input)));
  const outputs = new Set(computations.flatMap((s) => toCidList(s.output)));
  return Array.from(outputs).filter((cid) => !consumed.has(cid));
}

/** Retain the main step's exact statements, contexts and blobs during finalization. */
export interface ManifestEnvelope {
  version: string;
  statements: Record<string, unknown>;
  contexts: Record<string, unknown>;
  blobs: Record<string, unknown>;
  anchors?: unknown[];
  [key: string]: unknown;
}

export function preserveBaseline(
  current: ManifestEnvelope,
  baseline: ManifestEnvelope
): ManifestEnvelope {
  if (current.version !== baseline.version) throw new Error('Manifest baseline version mismatch');
  return {
    ...current,
    statements: { ...current.statements, ...baseline.statements },
    contexts: { ...current.contexts, ...baseline.contexts },
    blobs: { ...current.blobs, ...baseline.blobs },
    ...(current.anchors || baseline.anchors
      ? { anchors: [...(current.anchors || []), ...(baseline.anchors || [])] }
      : {}),
  };
}

/** What the job registers as its build output: a path, or a local container image. */
export interface OutputSpec {
  path?: string;
  image?: string;
  assetType?: string;
  metadataPath?: string;
}

/**
 * Read and check the output inputs. Exactly one of `output` and `output-image`
 * is set; `output-metadata` is a path to a JSON file read when the post step
 * runs, so it can hold values the job computes after the main step.
 */
export function readOutputSpec(getInput: (name: string) => string): OutputSpec {
  const outputPath = getInput('output').trim();
  const image = getInput('output-image').trim();
  const assetType = getInput('output-asset-type').trim();
  const metadataPath = getInput('output-metadata').trim();
  if (Boolean(outputPath) === Boolean(image)) {
    throw new Error(
      'Set exactly one of `output` (a file or directory) and `output-image` (a local image).'
    );
  }
  if (assetType && !/^[A-Za-z][A-Za-z0-9]*$/.test(assetType)) {
    throw new Error(
      `Invalid \`output-asset-type\` ${JSON.stringify(assetType)}: use a type name such as Binary or Dataset.`
    );
  }
  return {
    path: outputPath || undefined,
    image: image || undefined,
    assetType: assetType || undefined,
    metadataPath: metadataPath || undefined,
  };
}

/**
 * The bytes that identify a container image in a manifest: its image ID and
 * nothing else, compact with fixed key order. The image ID is what the engine
 * and Trivy both report for a local image (the config digest on podman and
 * classic Docker, the index digest on Docker's containerd image store), and it
 * does not change when the image is tagged, so vbuild-scan-action writes these
 * same bytes for the image it scans and both get the same CID.
 */
export function imageDescriptor(imageId: string): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) {
    throw new Error(`Invalid image ID ${JSON.stringify(imageId)}`);
  }
  return JSON.stringify({ imageId, type: 'OCIImage' });
}

/**
 * Metadata for the build output: the defaults, then the fields of the
 * `output-metadata` file, then `output-asset-type`, each overriding the last.
 */
export function buildOutputMetadata(
  defaults: Record<string, unknown>,
  fileMetadata: unknown,
  assetType: string | undefined
): Record<string, unknown> {
  if (
    fileMetadata !== undefined &&
    (typeof fileMetadata !== 'object' || fileMetadata === null || Array.isArray(fileMetadata))
  ) {
    throw new Error('`output-metadata` must be a JSON object.');
  }
  const metadata: Record<string, unknown> = {
    ...defaults,
    ...((fileMetadata as Record<string, unknown> | undefined) ?? {}),
    ...(assetType ? { assetType } : {}),
  };
  for (const key of ['name', 'assetType']) {
    if (typeof metadata[key] !== 'string' || !(metadata[key] as string).trim()) {
      throw new Error(`Build output metadata needs a non-empty string \`${key}\`.`);
    }
  }
  return metadata;
}
