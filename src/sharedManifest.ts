import * as core from '@actions/core';
import * as artifact from '@actions/artifact';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { isDeepStrictEqual } from 'util';
import { MANIFEST_FILE, OUTPUTS_FILE, ManifestEnvelope } from './common';

export const SHARED_MANIFEST_MAX_ATTEMPTS = 5;
const sleepRandom = (minMs: number, maxMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, minMs + Math.random() * (maxMs - minMs)));
const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function containsManifest(actual: ManifestEnvelope, required: ManifestEnvelope): boolean {
  if (actual.version !== required.version) return false;
  for (const section of ['statements', 'contexts', 'blobs'] as const) {
    for (const [key, value] of Object.entries(required[section] ?? {})) {
      if (!isDeepStrictEqual(actual[section]?.[key], value)) return false;
    }
  }
  return (required.anchors ?? []).every((anchor) =>
    (actual.anchors ?? []).some((candidate) => isDeepStrictEqual(candidate, anchor))
  );
}

// Newest first. Artifact IDs don't follow upload order across run attempts, so
// compare creation times and use the ID only when a time is missing.
function newestFirst(a: artifact.Artifact, b: artifact.Artifact): number {
  const byTime = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
  return byTime || b.id - a.id;
}

/**
 * The newest artifact named `name` in this run. A rerun job uploads its
 * per-job artifact again under the same name, and the copy from the failed
 * attempt stays listed beside it.
 */
export async function newestArtifact(
  client: artifact.ArtifactClient,
  name: string
): Promise<artifact.Artifact | undefined> {
  const { artifacts } = await client.listArtifacts();
  return artifacts.filter((a) => a.name === name).sort(newestFirst)[0];
}

/**
 * Remove from `merged` the records that only a superseded attempt's manifest
 * has. Records that a current manifest also has, such as a parent job's
 * statements imported by both attempts, stay.
 */
export function dropSuperseded(
  merged: ManifestEnvelope,
  superseded: ManifestEnvelope[],
  current: ManifestEnvelope[]
): ManifestEnvelope {
  const result: ManifestEnvelope = { ...merged };
  for (const section of ['statements', 'contexts', 'blobs'] as const) {
    const kept = { ...merged[section] };
    for (const old of superseded) {
      for (const key of Object.keys(old[section] ?? {})) {
        if (!current.some((manifest) => key in (manifest[section] ?? {}))) delete kept[key];
      }
    }
    result[section] = kept;
  }
  if (merged.anchors) {
    const has = (list: ManifestEnvelope[], anchor: unknown) =>
      list.some((manifest) => (manifest.anchors ?? []).some((a) => isDeepStrictEqual(a, anchor)));
    result.anchors = merged.anchors.filter(
      (anchor) => has(current, anchor) || !has(superseded, anchor)
    );
  }
  return result;
}

// Every artifact named `name` in this run, newest first. Concurrent uploads can leave more than one
// artifact with the same name.
async function listCopies(
  client: artifact.ArtifactClient,
  name: string
): Promise<artifact.Artifact[]> {
  const { artifacts } = await client.listArtifacts();
  return artifacts.filter((a) => a.name === name).sort(newestFirst);
}

const sameIds = (a: artifact.Artifact[], b: artifact.Artifact[]) =>
  a.length === b.length && a.every((copy, i) => copy.id === b[i].id);

// Candidate per-job artifacts of this family: `jobArtifactName(name, job)`, where
// job IDs are letters, digits, `_` and `-`. Another family's names can share
// the prefix, so the scope recorded inside each artifact is checked as well.
function isJobArtifactName(candidate: string, name: string): boolean {
  return (
    candidate.startsWith(`${name}-`) && /^[A-Za-z0-9_-]+$/.test(candidate.slice(name.length + 1))
  );
}

// Another job deleted the artifact between our listing it and downloading it.
class ArtifactGoneError extends Error {}

async function downloadManifest(
  client: artifact.ArtifactClient,
  found: artifact.Artifact,
  dir: string
): Promise<string | null> {
  try {
    await client.downloadArtifact(found.id, { path: dir, expectedHash: found.digest });
  } catch (err) {
    // Deleted before the download looked it up (ArtifactNotFoundError) or while
    // it was fetching the download URL (a 404).
    if (
      err instanceof artifact.ArtifactNotFoundError ||
      /\(404\)|not found/i.test(err instanceof Error ? err.message : String(err))
    ) {
      throw new ArtifactGoneError(`Artifact ${found.name} (${found.id}) is gone.`);
    }
    throw err;
  }
  const manifestPath = path.join(dir, MANIFEST_FILE);
  return fs.existsSync(manifestPath) ? manifestPath : null;
}

/**
 * Merge this job's manifest into the run-wide `artifact-name` artifact, so that
 * artifact always holds the union of every job's manifest in the run.
 *
 * Per-job artifacts are immutable recovery sources. Merge their records and
 * shared copies, retain everything observed across retries, and check that
 * every collected record survived publication. The mutable shared artifact
 * has no compare-and-swap; name-based deletion can remove a racing writer's
 * newer copy. Its immutable per-job artifact lets the retry recover that data.
 * Children always import the per-job artifacts.
 */
export async function publishSharedManifest(
  client: artifact.ArtifactClient,
  name: string,
  ownManifest: string,
  ownOutputs: Record<string, unknown>,
  sigstoreBundlePath: string | undefined,
  vbuildCli: (args: string[]) => Promise<string>,
  pause: (minMs: number, maxMs: number) => Promise<void> = sleepRandom,
  workRoot: string = fs.mkdtempSync(
    path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'vbuild-shared-')
  )
): Promise<string | null> {
  const accumulated = path.join(workRoot, 'accumulated.json');
  fs.copyFileSync(ownManifest, accumulated);
  const jobManifests = new Map<number, string | null>();

  for (let attempt = 1; attempt <= SHARED_MANIFEST_MAX_ATTEMPTS; attempt++) {
    const dir = fs.mkdtempSync(path.join(workRoot, 'attempt-'));
    let copies = await listCopies(client, name);
    if (copies.length === 0 && attempt > 1) {
      // Another job may be between deleting and re-uploading the shared artifact; don't
      // replace its union with our manifest alone.
      await pause(1000, 5000);
      copies = await listCopies(client, name);
    }

    const merged = path.join(dir, MANIFEST_FILE);
    fs.copyFileSync(accumulated, merged);
    const merge = async (source: string, label: string) => {
      const next = path.join(dir, `merged-${label}.json`);
      await vbuildCli(['manifest', 'merge', merged, source, '--out', next]);
      fs.renameSync(next, merged);
      // Retain everything observed, including across failed publication attempts.
      fs.copyFileSync(merged, accumulated);
    };

    // Per-job artifacts are immutable and are uploaded before shared publication.
    // Recover peer records even if a racing writer deleted their shared copy.
    // A rerun job leaves its failed attempt's artifact under the same name;
    // only the newest copy of each name is merged.
    const { artifacts } = await client.listArtifacts();
    const jobArtifacts = artifacts
      .filter((item) => isJobArtifactName(item.name, name))
      .sort(newestFirst);
    const seenNames = new Set<string>();
    const supersededIds = new Set<number>();
    for (const job of jobArtifacts) {
      if (seenNames.has(job.name)) supersededIds.add(job.id);
      seenNames.add(job.name);
    }
    for (const job of jobArtifacts) {
      if (!jobManifests.has(job.id)) {
        const jobDir = path.join(workRoot, `job-${job.id}`);
        let jobManifest: string | null;
        try {
          jobManifest = await downloadManifest(client, job, jobDir);
        } catch (err) {
          if (!(err instanceof ArtifactGoneError)) throw err;
          // Per-job artifacts are never deleted, so this was another family's
          // mutable shared artifact (e.g. `${name}-scan`); it isn't ours.
          jobManifests.set(job.id, null);
          continue;
        }
        const outputsPath = path.join(jobDir, OUTPUTS_FILE);
        const scope = fs.existsSync(outputsPath)
          ? JSON.parse(fs.readFileSync(outputsPath, 'utf8')).artifactName
          : null;
        // Distinguish similarly prefixed names belonging to another artifact family.
        jobManifests.set(job.id, scope === name ? jobManifest : null);
      }
      const jobManifest = jobManifests.get(job.id);
      if (jobManifest && !supersededIds.has(job.id)) await merge(jobManifest, `job-${job.id}`);
    }
    let copyGone = false;
    for (const copy of copies) {
      const copyDir = path.join(dir, `copy-${copy.id}`);
      let copyManifest: string | null;
      try {
        copyManifest = await downloadManifest(client, copy, copyDir);
      } catch (err) {
        if (!(err instanceof ArtifactGoneError)) throw err;
        copyGone = true;
        break;
      }
      if (copyManifest) {
        await merge(copyManifest, `copy-${copy.id}`);
      }
    }
    // Another job replaced the shared artifact while we were downloading it.
    if (copyGone) {
      core.info(`Shared manifest ${name} changed while downloading; retrying.`);
      await pause(1000, 5000);
      continue;
    }

    // The shared copies still hold what a failed attempt published; drop it.
    const readManifest = (file: string): ManifestEnvelope =>
      JSON.parse(fs.readFileSync(file, 'utf8'));
    const manifestsOf = (ids: number[]) =>
      ids.flatMap((id) => {
        const file = jobManifests.get(id);
        return file ? [readManifest(file)] : [];
      });
    const superseded = manifestsOf([...supersededIds]);
    if (superseded.length > 0) {
      const current = [
        readManifest(ownManifest),
        ...manifestsOf(jobArtifacts.filter((job) => !supersededIds.has(job.id)).map((j) => j.id)),
      ];
      const pruned = dropSuperseded(readManifest(merged), superseded, current);
      fs.writeFileSync(merged, JSON.stringify(pruned));
      fs.writeFileSync(accumulated, JSON.stringify(pruned));
    }

    const files = [merged];
    const outputs = path.join(dir, 'vbuild-outputs.json');
    const manifestCid = await vbuildCli(['cid', 'compute', merged]);
    fs.writeFileSync(outputs, JSON.stringify({ ...ownOutputs, manifestCid }));
    files.push(outputs);
    if (sigstoreBundlePath) {
      const bundle = path.join(dir, path.basename(sigstoreBundlePath));
      fs.copyFileSync(sigstoreBundlePath, bundle);
      files.push(bundle);
    }

    // Retry if another job replaced the shared artifact while we were merging.
    if (!sameIds(await listCopies(client, name), copies)) {
      core.info(`Shared manifest ${name} changed while merging; retrying.`);
      await pause(1000, 5000);
      continue;
    }

    // Delete every copy we merged (deleteArtifact removes the newest copy by name).
    const mergedIds = new Set(copies.map((copy) => copy.id));
    let deletedUnmerged = false;
    for (let i = 0; i < copies.length && !deletedUnmerged; i++) {
      const { id } = await client.deleteArtifact(name);
      deletedUnmerged = !mergedIds.has(id);
    }
    if (deletedUnmerged) {
      core.warning(`Deleted a shared manifest ${name} copy that was not merged; retrying.`);
      continue;
    }

    try {
      await client.uploadArtifact(name, files, dir);
    } catch (err) {
      core.info(`Upload of shared manifest ${name} failed (${describeError(err)}); retrying.`);
      await pause(1000, 5000);
      continue;
    }

    // Check that a concurrent job didn't overwrite our update or upload a second copy.
    await pause(2000, 5000);
    const published = await listCopies(client, name);
    if (published.length > 1) {
      core.info(`Found ${published.length} copies of shared manifest ${name}; merging them.`);
      continue;
    }
    // If it's already gone, another job replaced it: fall through and retry.
    const publishedManifest =
      published.length === 1
        ? await downloadManifest(client, published[0], path.join(dir, 'published')).catch((err) => {
            if (err instanceof ArtifactGoneError) return null;
            throw err;
          })
        : null;
    if (publishedManifest) {
      const required = JSON.parse(fs.readFileSync(merged, 'utf8'));
      const actual = JSON.parse(fs.readFileSync(publishedManifest, 'utf8'));
      if (containsManifest(actual, required)) {
        return publishedManifest;
      }
    }
    core.info(`Shared manifest ${name} was overwritten by another job; retrying.`);
  }

  return null;
}
