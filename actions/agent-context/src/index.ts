import * as core from "@actions/core";
import * as github from "@actions/github";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fetchContext } from "./fetchers.js";
import { reviewMdSection } from "./review-md.js";
import {
  formatContext,
  TRUSTED_FRAMINGS,
  type ContextType,
  type SanitizeStats,
  type TrustedFraming,
} from "./formatters.js";

const VALID_TYPES: ContextType[] = ["issue", "pr-diff", "pr-review", "pr-full"];

function isContextType(value: string): value is ContextType {
  return (VALID_TYPES as string[]).includes(value);
}

function isTrustedFraming(value: string): value is TrustedFraming {
  return (TRUSTED_FRAMINGS as string[]).includes(value);
}

async function run(): Promise<void> {
  try {
    const type = core.getInput("type", { required: true });
    if (!isContextType(type)) {
      throw new Error(
        `Invalid type "${type}". Must be one of: ${VALID_TYPES.join(", ")}`
      );
    }

    const number = parseInt(core.getInput("number", { required: true }), 10);
    if (Number.isNaN(number)) {
      throw new Error(`Invalid number "${core.getInput("number")}".`);
    }

    const token = core.getInput("token", { required: true });
    const includeDiff = core.getInput("include-diff") !== "false";
    const triggeringComment = core.getInput("triggering-comment");
    // base-branch is optional; when supplied it is surfaced in the log so the
    // caller can confirm the comparison base, and is available for downstream
    // steps. The diff itself is always relative to the PR's own base ref.
    const baseBranch = core.getInput("base-branch");
    // Validated before any API call: a typo here would otherwise fall back to
    // the default framing silently, and the framing decides whether the agent
    // obeys the bot's earlier post or merely compares against it.
    const trustedFraming = core.getInput("trusted-framing") || "work-item";
    if (!isTrustedFraming(trustedFraming)) {
      throw new Error(
        `Invalid trusted-framing "${trustedFraming}". Must be one of: ${TRUSTED_FRAMINGS.join(", ")}`
      );
    }

    const octokit = github.getOctokit(token);
    // Check runs are read with their own token: the Checks permission has no
    // fine-grained-PAT equivalent, so the harness token cannot see them and the
    // caller passes GITHUB_TOKEN here instead. Empty means "no checks section".
    const checksToken = core.getInput("checks-token");
    const checksOctokit = checksToken ? github.getOctokit(checksToken) : undefined;
    const { owner, repo } = github.context.repo;

    const data = await fetchContext(octokit, {
      owner,
      repo,
      number,
      type,
      includeDiff,
      checksOctokit,
      ...verdictChecksInput(),
    });
    // Best-effort fetches that degraded. The context file says so in its own
    // words; the detail (API error text) belongs in the log, not the prompt.
    for (const warning of data.fetchWarnings ?? []) {
      core.warning(`agent-context: ${warning}`);
    }
    if (data.diffTooLarge) {
      core.warning(
        "agent-context: the diff was too large for the GitHub API; the context carries a truncated per-file fallback.",
      );
    }
    // Untrusted prose is fenced and neutralized before it can reach the prompt.
    // Opt-out exists for a consumer that sanitizes in its own way; there is no
    // reason to use it otherwise — run-agent appends this file verbatim.
    const sanitizeInput = core.getInput("sanitize") !== "false";
    const trustedAuthors = core
      .getInput("trusted-authors")
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean);
    const stats: SanitizeStats = { injectionHits: 0, secretHits: 0, truncated: 0 };
    const formatted = formatContext(data, {
      type,
      number,
      triggeringComment,
      sanitize: sanitizeInput,
      trustedAuthors,
      trustedFraming,
      stats,
    });
    if (!sanitizeInput) {
      core.warning(
        "agent-context: sanitize=false — untrusted issue/PR text reaches the agent prompt verbatim.",
      );
    }
    if (stats.injectionHits > 0) {
      core.warning(
        `agent-context: neutralized ${stats.injectionHits} suspected prompt-injection marker(s) in this context.`,
      );
    }
    if (stats.secretHits > 0) {
      core.warning(`agent-context: masked ${stats.secretHits} secret-looking string(s).`);
    }

    const runnerTemp = process.env.RUNNER_TEMP || tmpdir();
    const outPath = join(runnerTemp, "agent-context.txt");
    writeFileSync(outPath, formatted);
    core.setOutput("context-file", outPath);
    // review-md-dir: the base ref's REVIEW.md, and the REVIEW.md of each subdirectory
    // this PR changes a file under, as a prompt section. A rename counts under both
    // names. No output when there is nothing to append, so run-agent adds nothing.
    const reviewMdDir = core.getInput("review-md-dir");
    if (reviewMdDir) {
      const { section, warnings } = reviewMdSection(
        reviewMdDir,
        (data.files ?? []).flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])),
      );
      for (const warning of warnings) core.warning(`agent-context: ${warning}`);
      if (section) {
        const reviewPath = join(runnerTemp, "agent-review-md.txt");
        writeFileSync(reviewPath, section);
        core.setOutput("review-md-file", reviewPath);
      }
    }
    core.info(
      `Context written to ${outPath} (${Buffer.byteLength(formatted, "utf8")} bytes)` +
        (baseBranch ? ` [base: ${baseBranch}]` : "")
    );
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}

run();

/** `verdict-checks` / `verdict-app`: quiet verdict checks to list with the reviews. */
function verdictChecksInput(): { verdictChecks?: { checks: string[]; app: string } } {
  const checks = core.getInput("verdict-checks").split("\n").map((s) => s.trim()).filter(Boolean);
  const app = core.getInput("verdict-app").trim();
  return checks.length && app ? { verdictChecks: { checks, app } } : {};
}
