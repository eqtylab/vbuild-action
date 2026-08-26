import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as path from 'path';
import * as fs from 'fs';

// Paths within the extracted nix store
// TODO: manage everything with app image better
export const GLIBC_STORE_PATH = 'nix/store/8p33is69mjdw3bi1wmi8v2zpsxir8nwd-glibc-2.40-66';
export const EQTY_CLI_STORE_PATH = 'nix/store/d0nkyqp3qbbs8kk6azj90s364f06xgy4-eqty-cli-0.0.0';

// URL of the vcomp-notary HTTP service running on the runner.
export const VCOMP_NOTARY_URL = 'http://127.0.0.1:8066';

/**
 * Create a wrapper function for running eqty-cli commands with logging.
 */
export function createEqtyCliRunner(
  squashfsPath: string,
  useSudo = false
): (args: string[]) => Promise<string> {
  return async (args: string[]): Promise<string> => {
    const command = useSudo ? 'sudo eqty-cli' : 'eqty-cli';
    core.info(`Running: ${command} ${args.join(' ')}...`);
    const output = await runEqtyCli(squashfsPath, args, useSudo);
    core.info(`done.`);
    return output;
  };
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
  throw new Error(
    `vcomp-notary not ready after ${timeoutMs / 1000}s (last: ${lastError})`
  );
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

/**
 * Run eqty-cli with the correct linker and library paths.
 *
 * AppImages normally use FUSE to mount themselves, but GitHub Actions runners
 * don't support FUSE or user namespaces. We work around this by:
 * 1. Extracting the AppImage using --appimage-extract
 * 2. Running the binary directly using the bundled glibc's dynamic linker
 *    with the library paths from the extracted nix store
 */
async function runEqtyCli(squashfsPath: string, args: string[], useSudo = false): Promise<string> {
  const linkerPath = path.join(squashfsPath, GLIBC_STORE_PATH, 'lib/ld-linux-x86-64.so.2');
  const binaryPath = path.join(squashfsPath, EQTY_CLI_STORE_PATH, 'bin/eqty-cli');
  const nixStorePath = path.join(squashfsPath, 'nix/store');

  const libPath = findLibPaths(nixStorePath);

  const fullArgs = ['--library-path', libPath, binaryPath, ...args];

  const result = useSudo
    ? await exec.getExecOutput('sudo', [linkerPath, ...fullArgs])
    : await exec.getExecOutput(linkerPath, fullArgs);
  if (result.exitCode !== 0) {
    throw new Error(`eqty-cli exited with code ${result.exitCode}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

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
