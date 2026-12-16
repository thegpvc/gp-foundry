/**
 * One run per check, for every reader that judges a head by its check runs: the merge
 * gate's CI rollup and the check list an agent is shown.
 *
 * A head can carry several copies of one check: a re-run, or one workflow run per
 * event of a `pull_request` workflow (opened, then each label change) where only one
 * run executes its jobs and the rest are skipped. A skipped copy is often the newest,
 * so "newest wins" alone lets it hide the real result: a failed run reads as skipped,
 * and skipped passes. So a skipped run never replaces a run that was not skipped; the
 * newest skipped run stands only when every copy was skipped.
 *
 * A workflow deliberately skipped on a later event, after an earlier real run, keeps
 * the earlier result. That is the safe direction: a real result outranks "did not run".
 *
 * Pure and dependency-free: the merge-gate and agent-context actions bundle it.
 */

export function isSkippedRun(run: { conclusion?: string | null }): boolean {
  return run.conclusion === "skipped";
}

/**
 * The run to keep for each `keyOf` key. `isNewer(a, b)` says whether `a` is a later
 * attempt than `b`; among runs that were not skipped (or when all were), the newest
 * wins. Keys keep the order they first appear in.
 */
export function latestRunPerCheck<T extends { conclusion?: string | null }>(
  runs: T[],
  keyOf: (run: T) => string,
  isNewer: (a: T, b: T) => boolean,
): T[] {
  const kept = new Map<string, T>();
  for (const run of runs) {
    const key = keyOf(run);
    const prev = kept.get(key);
    if (!prev) {
      kept.set(key, run);
      continue;
    }
    const runSkipped = isSkippedRun(run);
    const prevSkipped = isSkippedRun(prev);
    if (runSkipped !== prevSkipped) {
      if (prevSkipped) kept.set(key, run);
      continue;
    }
    if (isNewer(run, prev)) kept.set(key, run);
  }
  return [...kept.values()];
}
