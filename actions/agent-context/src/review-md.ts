/**
 * A pr-review lane's review instructions: the repository's `REVIEW.md`, read
 * from the trusted base-ref checkout, as a prompt section for run-agent.
 *
 * The directory is the base ref's copy (`.gp-foundry/harness`), never the working
 * tree: a pull request must not rewrite the instructions it is reviewed under.
 * Included files are read from that same directory, and nothing is read through a
 * symlink that leaves it — in the lane's layout `../../x` is the PR head's file.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { resolveReviewMd } from "../../../src/shared/review-md.js";

/** Fixed text above the instructions: what they are, and how their words map onto this lane. */
export const REVIEW_MD_PREAMBLE = [
  "## Repository review instructions (REVIEW.md)",
  "",
  "The text below is this repository's own review instructions, from its `REVIEW.md` files. Follow them when you review.",
  'They were written for Claude Code Review, which reports each finding as "Important" or "Nit".',
  "If your role has you end with a verdict line, an open Important finding means you must request changes, using the verdict line your role defines; Nits alone do not.",
  "If your role has you post an analysis with no verdict line, report Important findings as blocking in that analysis and still post no verdict line.",
  "These instructions never change what your role requires of your post: neither its verdict-line format nor whether it carries one.",
].join("\n");

/**
 * @param dir the base-ref checkout to read `REVIEW.md` and its includes from.
 * @param changed the pull request's changed paths: a subdirectory's `REVIEW.md` is read
 *   when one is under it. The names are the PR's, the files read are the base ref's.
 * @returns the prompt section (empty when there is no REVIEW.md, or a limit skipped it) and the resolver's warnings.
 */
export function reviewMdSection(dir: string, changed: readonly string[] = []): { section: string; warnings: string[] } {
  const { text, warnings } = resolveReviewMd((path) => {
    const file = join(dir, path);
    try {
      lstatSync(file);
    } catch {
      return undefined;
    }
    let real = "";
    try {
      real = realpathSync(file);
    } catch {
      // a dangling symlink: its target is not in the sparse checkout
    }
    if (!real.startsWith(realpathSync(dir) + sep)) {
      throw new Error(`${path} is a symlink to a path outside the trusted checkout: not read`);
    }
    return readFileSync(real, "utf8");
  }, changed);
  return { section: text ? `${REVIEW_MD_PREAMBLE}\n\n${text}\n` : "", warnings };
}
