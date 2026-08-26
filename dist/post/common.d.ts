export declare const GLIBC_STORE_PATH = "nix/store/8p33is69mjdw3bi1wmi8v2zpsxir8nwd-glibc-2.40-66";
export declare const EQTY_CLI_STORE_PATH = "nix/store/d0nkyqp3qbbs8kk6azj90s364f06xgy4-eqty-cli-0.0.0";
export declare const VCOMP_NOTARY_URL = "http://127.0.0.1:8066";
/**
 * Create a wrapper function for running eqty-cli commands with logging.
 */
export declare function createEqtyCliRunner(squashfsPath: string, useSudo?: boolean): (args: string[]) => Promise<string>;
/**
 * Poll the vcomp-notary /v1/isReady endpoint until it returns HTTP 200 or the
 * timeout is exceeded. Bubbles up the last error / status if the notary never
 * becomes ready.
 */
export declare function waitForNotaryReady(url?: string, timeoutMs?: number, intervalMs?: number): Promise<void>;
/**
 * Get common environment variables from GitHub Actions.
 */
export declare function getGitHubContext(): {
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
};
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
/**
 * Build the same SLSA v1.0 predicate JSON as generate-dsse-json.sh from env vars.
 */
export declare function createDsseSlsaPredicateFromEnv(env?: NodeJS.ProcessEnv): DsseSlsaPredicate;
