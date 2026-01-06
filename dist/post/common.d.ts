export declare const GLIBC_STORE_PATH = "nix/store/8p33is69mjdw3bi1wmi8v2zpsxir8nwd-glibc-2.40-66";
export declare const EQTY_CLI_STORE_PATH = "nix/store/7bxbkmddjw7zm9346azvi7ry05c7qkbk-eqty-cli-0.0.0";
/**
 * Create a wrapper function for running eqty-cli commands with logging.
 */
export declare function createEqtyCliRunner(squashfsPath: string): (args: string[]) => Promise<string>;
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
};
