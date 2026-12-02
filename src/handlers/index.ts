/**
 * B4 — Node-type handlers. One `emit` per NodeType → a WorkflowJobFragment.
 * The job-level `if:` guard is applied later by the assembler (from wiring);
 * handlers own permissions, steps, environment, and timeout.
 */
import type {
  EmitContext,
  Harness,
  HarnessNode,
  NodeType,
  Permission,
  StepSpec,
  WorkflowJobFragment,
} from "../ir/types.js";
import type { GateSpec } from "./attrs.js";
import { parseVerdictWords } from "../shared/verdicts.js";
import { parseRollout } from "../shared/scope.js";
import { SCRATCH_GLOBS } from "../shared/scratch.js";
import type { MergeSetting } from "./attrs.js";
import { postDispatchTargets, postReviewStep, reviewOutputContract } from "./post-review.js";
import {
  dispatchTargetsOf,
  explainedGatesOf,
  noChangesCommentOf,
  nudgedGatesOf,
  quietVerdictsOf,
  verdictChecksOf,
  rereviewLabelOf,
  authorsOf,
  diffMarkerPrefix,
  gatesOf,
  hasSkipGuard,
  isEvaluateGate,
  mergeSettingOf,
  isSweep,
  postsReview,
  optInLabelOf,
  parseEvaluateCheckName,
  preJobId,
  sweepStartEventsOf,
  sweepOwnJobNames,
  gatePrExpr,
  laneFeedJobId,
  skipOf,
  sweepJobNamePrefix,
  botPassJobIds,
  botPassJobNamePrefix,
  rolloutOf,
  mergeBotsOf,
} from "./attrs.js";
import {
  analystPersistsCredentials,
  appTokenStep,
  checkoutStep,
  contextStep,
  gitIdentityStep,
  harnessCheckout,
  harnessFromBase,
  resolveFile,
  runAgentStep,
  runStep,
  setupStep,
  tokenExpr,
} from "./steps.js";

type Perms = Record<string, Permission>;

/**
 * Per-node `permissions="id-token: write, packages: read"` — extra GitHub token
 * scopes merged into the job's `permissions:` block (the attr wins on conflict).
 * Deliberately generic: the compiler learns nothing about WHY a lane wants a
 * scope. The motivating case is `id-token: write`, which lets a consumer-owned
 * setup step mint a GitHub OIDC token and federate into a cloud provider — the
 * provider specifics live in consumer-owned composites, never in gp-foundry.
 * The shape is strict (kebab-case scope, read|write|none) so an attr value can
 * never smuggle arbitrary YAML into the workflow.
 */
export function parsePermissionsAttr(node: HarnessNode): Perms {
  const raw = node.attrs.permissions;
  if (raw === undefined) return {};
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`node '${node.id}': permissions= must be a non-empty string like "id-token: write"`);
  }
  const out: Perms = {};
  // Whitespace-only entries (a trailing comma) are tolerated, matching secrets=.
  const entries = raw.split(",").filter((e) => e.trim());
  if (!entries.length) {
    throw new Error(`node '${node.id}': permissions= has no entries — expected e.g. "id-token: write"`);
  }
  for (const entry of entries) {
    const m = /^\s*([a-z](?:[a-z-]*[a-z])?)\s*:\s*(read|write|none)\s*$/.exec(entry);
    if (!m) {
      throw new Error(
        `node '${node.id}': bad permissions= entry '${entry.trim()}' — expected '<scope>: read|write|none', e.g. "id-token: write"`,
      );
    }
    // Both groups are mandatory in the pattern, so a successful match has them.
    out[m[1]!] = m[2] as Permission;
  }
  return out;
}

/** Merge the node's `permissions=` attr over the handler's defaults. */
function withNodePermissions(node: HarnessNode, fragment: WorkflowJobFragment): WorkflowJobFragment {
  let extra: Perms;
  try {
    extra = parsePermissionsAttr(node);
  } catch {
    // A malformed attr is validate()'s to report (node.bad-permissions, an error
    // diagnostic the CLI refuses to write on). Assemble must stay non-throwing so
    // that diagnostic actually reaches the user; emit the fragment unchanged —
    // fail-closed, no extra scopes granted.
    return fragment;
  }
  if (!Object.keys(extra).length) return fragment;
  return { ...fragment, permissions: { ...fragment.permissions, ...extra } };
}

const ISSUE_NUMBER = "${{ github.event.issue.number }}";
const PR_NUMBER = "${{ github.event.pull_request.number }}";
const PR_HEAD_SHA = "${{ github.event.pull_request.head.sha }}";
const PR_HEAD_REF = "${{ github.event.pull_request.head.ref }}";
const PR_BASE_REF = "${{ github.event.pull_request.base.ref }}";

/**
 * What a lane's App token is narrowed to: the handler's own needs plus whatever
 * the node's `permissions=` attr adds (appTokenStep keeps only the names that
 * are App permissions). A malformed attr adds nothing — validate() reports it.
 */
function appScope(node: HarnessNode, base: Perms): Perms {
  try {
    return { ...base, ...parsePermissionsAttr(node) };
  } catch {
    return base;
  }
}

function timeoutOf(node: HarnessNode, dflt: number): number {
  const t = node.attrs.timeout;
  return typeof t === "number" ? t : dflt;
}

// The agent step gets a timeout below the job's own, so an over-running agent
// fails its STEP — leaving the job un-cancelled — instead of tripping the job
// timeout, which cancels the job and skips the `!cancelled()` salvage that
// pushes the work already done (#12545). The margin must clear TWO things the step
// cap does not: the `Setup agent toolchain` step that runs BEFORE the agent (a
// cold-cache toolchain install is ~7 min) and the commit/push/open-PR salvage
// AFTER it. If the margin is smaller than a cold setup, the agent step can never
// reach its own cap before the JOB cap fires — the job is cancelled mid-agent and
// the salvage is skipped (#12611: sentry_sweeper cancelled at 1/3 on a cold run).
// 10 min covers a ~7-min cold setup with ~3 min of salvage headroom. The lane
// defaults below were each raised by this same +5 so that, after the wider margin,
// every derived step cap is unchanged from the old 5-min-margin behavior.
const AGENT_STEP_FALLBACK_MARGIN = 10;
function agentStepTimeout(jobTimeout: number): number {
  return Math.max(1, jobTimeout - AGENT_STEP_FALLBACK_MARGIN);
}

function preamble(ctx: EmitContext, checkout?: Parameters<typeof checkoutStep>[1], scope?: Perms): StepSpec[] {
  const steps: StepSpec[] = [];
  const app = appTokenStep(ctx, scope && appScope(ctx.node, scope));
  if (app) steps.push(app);
  steps.push(checkoutStep(ctx, checkout));
  steps.push(gitIdentityStep(ctx));
  return steps;
}

// ── analyst / issue-agent / pr-review: read-and-advise (no code write) ──
function emitAnalyst(ctxIn: EmitContext): WorkflowJobFragment {
  let ctx = ctxIn;
  const node = ctx.node;
  const context = node.context ?? "issue";
  const isPr = context === "pr-diff" || context === "pr-review";
  // `checks: read` on a PR lane: the context step reads the head's check-run
  // conclusions with GITHUB_TOKEN (a fine-grained PAT cannot hold the scope).
  const permissions: Perms = isPr
    ? { contents: "read", "pull-requests": "write", checks: "read" }
    : { contents: "read", issues: "write" };

  // select="sweep": the lane is not reacting to one PR's event, so there is no
  // event payload to read the PR from — the selector job hands each chosen head
  // to this job as a matrix entry instead.
  const sweep = isSweep(node);
  // The lane's bot pass (rollout.bot_authors): its PRs come from a matrix too,
  // from the bot-pass select job, but the lane is otherwise the event one.
  const botPass = !!ctx.botPass;
  const fromMatrix = sweep || botPass;
  const skipGuard = !sweep && hasSkipGuard(node, ctx.config);
  // A sweep's heads come from its select job, or (rule_verdicts=) from the rules job after it.
  const pre = botPass ? botPassJobIds(node).select : sweep ? laneFeedJobId(node, ctx.nodes ?? [], ctx.config) : preJobId(node);
  const prNumber = fromMatrix ? "${{ matrix.pr.number }}" : PR_NUMBER;
  const prHeadSha = fromMatrix ? "${{ matrix.pr.sha }}" : PR_HEAD_SHA;
  // Which PRs may be a bot's own (rollout.bot_authors): their matrix entries say so.
  const botAuthors = !!rolloutOf(ctx.config)?.botAuthors?.length;

  const steps: StepSpec[] = [];
  // quiet_verdicts=: the post step delivers such a verdict as a check run, which
  // the App token must be allowed to write (the job's own token is untouched).
  const quiet = quietVerdictsOf(node, ctx.config);
  const app = appTokenStep(ctx, appScope(node, quiet ? { ...permissions, checks: "write" } : permissions));
  // …and nudges the gate with the job's own token, which may start a workflow by
  // dispatch (and needs no new App permission).
  if (postDispatchTargets(ctx).length) permissions.actions = "write";
  if (app) steps.push(app);

  // Checkout FIRST: in vendored mode the wait-for-checks gate below is a LOCAL
  // action (./.github/actions/…) that cannot resolve before checkout. An analyst
  // never pushes, so the checkout leaves no credential in .git/config.
  const persistCredentials = analystPersistsCredentials(node);
  steps.push(
    checkoutStep(ctx, isPr ? { ref: prHeadSha, fetchDepth: 0, persistCredentials } : { persistCredentials }),
  );
  // From here on the harness files (role, scope, setup composite, vendored
  // actions) come from the base ref, not from the PR under review.
  if (isPr && harnessFromBase(node)) {
    const h = harnessCheckout(ctx, fromMatrix ? "${{ matrix.pr.base }}" : PR_BASE_REF);
    steps.push(...h.steps);
    ctx = h.ctx;
  }

  // pr-review waits for named CI gates before reviewing. An entry naming a
  // workflow file waits on that workflow's runs; any other entry is a check-run
  // name — the only way to gate on a check GitHub Actions did not produce (an
  // external CI, a required status app) or on one job of a larger workflow.
  const gateSpecs = isPr ? gatesOf(node) : [];
  const gates = gateSpecs.map((g) => g.name);
  const gateIds = gates.map((wf, i) => stepId(`gate-${wf}`, i, gates));
  gateSpecs.forEach((g, i) => {
    steps.push({
      uses: ctx.actionRef("wait-for-checks"),
      id: gateIds[i],
      name: `Wait for ${g.name}`,
      with: {
        sha: prHeadSha,
        ...(g.kind === "workflow"
          ? { "workflow-name": g.name, token: tokenExpr(ctx) }
          : // Check-runs are read with GITHUB_TOKEN (see `checks: read` below): the
            // Checks permission has no fine-grained-PAT equivalent, so the harness
            // token would 403 in the default `pat` auth mode.
            { "check-name": g.name, token: "${{ github.token }}" }),
        // `?N`: how long to wait for the target to APPEAR before calling it
        // `skipped` — for a check that only runs on some heads.
        ...(g.graceSeconds !== undefined ? { "missing-grace-seconds": g.graceSeconds } : {}),
      },
    });
  });

  steps.push(setupStep(ctx));
  const ctxType = context === "pr-diff" ? "pr-diff" : context === "pr-review" ? "pr-review" : "issue";
  // An analyst re-reading its own earlier review is looking at a baseline, not
  // at instructions: only the fixer treats the bot's posts as its work item.
  steps.push(contextStep(ctx, ctxType, isPr ? prNumber : ISSUE_NUMBER, { framing: "baseline", checks: isPr }));
  // rollout.bot_authors: the update's semver level, where the matrix carries it
  // (a bot's own PR), as context.
  if (isPr && fromMatrix && botAuthors) steps.push(bumpContextStep());
  // Waiting for a gate is not the same as reading it: wait-for-checks never fails
  // the step, so a red or timed-out gate used to be indistinguishable from a green
  // one. Put every conclusion in front of the reviewer and say what a non-success
  // means, so a broken build cannot be reviewed as if CI had passed.
  if (gateSpecs.length) steps.push(gateResultsStep(gateSpecs, gateIds));
  // Each wait-for-checks step budgets 15 minutes by default; a job timeout that
  // ignored them would kill the review mid-wait and stall the PR with no verdict.
  // A gate-less analyst defaults to 25 so the step cap below leaves the agent 15
  // minutes; the old 15-minute job default would have capped it at 5.
  const jobTimeout = timeoutOf(node, gates.length ? 15 + 15 * gates.length : 25);
  // post="review": the agent prints its review and the step below posts it.
  const posts = postsReview(node);
  const agent = runAgentStep(ctx, { withContext: true, ...(posts ? { outputContract: reviewOutputContract(ctx, sweep) } : {}) });
  // Without gates, the same job − margin step cap as every other agent lane, so an
  // overrun fails its step instead of the job cap cancelling the run mid-turn (a
  // cancelled planner left no plan and no failure to notice). With gates the waits
  // spend an unknown share of the job budget, so a fixed step cap could starve the
  // review; that case stays on the job cap alone.
  steps.push(gates.length ? agent : { ...agent, timeoutMinutes: agentStepTimeout(jobTimeout) });
  // A sweep lane's review is its verdict, so the post step holds it to the verdict grammar.
  if (posts) steps.push(postReviewStep(ctx, { prNumber, headSha: prHeadSha, verdictLane: sweep }));

  const fragment: WorkflowJobFragment = {
    jobId: node.id,
    name: node.id,
    permissions,
    timeoutMinutes: jobTimeout,
    steps,
  };
  if (botPass) {
    fragment.jobId = botPassJobIds(node).lane;
    fragment.name = `${node.id} bots`;
    fragment.needs = [pre];
    // Named per PR: the mark job reads this run's jobs to learn which heads it reviewed.
    fragment.displayName = `${botPassJobNamePrefix(node)}\${{ matrix.pr.number }}`;
    fragment.if = `needs.${pre}.outputs.count != '0'`;
    fragment.strategy = { "fail-fast": false, matrix: { pr: `\${{ fromJSON(needs.${pre}.outputs.prs) }}` } };
    if (skipOf(node).some((c) => c.kind === "unchanged-diff")) {
      steps.push(
        diffStampStep(ctx, {
          when: "matrix.pr.diff_hash != ''",
          pr: "${{ matrix.pr.number }}",
          headSha: "${{ matrix.pr.sha }}",
          diffHash: "${{ matrix.pr.diff_hash }}",
          startedAt: "${{ matrix.pr.started_at }}",
        }),
      );
    }
  } else if (sweep) {
    fragment.needs = [pre];
    // Named per PR: the mark job reads this run's jobs to learn which heads
    // the lane actually finished, and a matrix job's default name is not stable.
    fragment.displayName = `${sweepJobNamePrefix(node)}\${{ matrix.pr.number }}`;
    // An empty matrix is a workflow error, so an empty sweep skips the job outright.
    fragment.if = `needs.${pre}.outputs.count != '0'`;
    fragment.strategy = {
      // One PR's failed review must not cancel the others'.
      "fail-fast": false,
      matrix: { pr: `\${{ fromJSON(needs.${pre}.outputs.prs) }}` },
    };
  } else if (skipGuard) {
    fragment.needs = [pre];
    fragment.if = `needs.${pre}.outputs.run == 'true'`;
    if (skipOf(node).some((c) => c.kind === "unchanged-diff")) {
      steps.push(
        diffStampStep(ctx, {
          when: `needs.${pre}.outputs.diff_hash != ''`,
          pr: PR_NUMBER,
          headSha: `\${{ needs.${pre}.outputs.head_sha }}`,
          diffHash: `\${{ needs.${pre}.outputs.diff_hash }}`,
          startedAt: `\${{ needs.${pre}.outputs.started_at }}`,
        }),
      );
    }
  }
  return fragment;
}

/**
 * rollout.bot_authors: what the select job read from the bot's commits and the
 * title, appended to the agent's context — the update's semver level (patch,
 * minor or major) and each dependency's versions. Either may be missing: no
 * level when a dependency could not be classified, no list when a version is
 * not named. Nothing at all when both are.
 */
function bumpContextStep(): StepSpec {
  return runStep({
    name: "Note the dependency update's level",
    env: { CONTEXT_FILE: "${{ steps.ctx.outputs.context-file }}", BUMP: "${{ matrix.pr.bump }}", UPDATES: "${{ matrix.pr.updates }}" },
    run: [
      `case "$BUMP" in patch|minor|major) ;; *) BUMP="" ;; esac`,
      `[ -n "$BUMP$UPDATES" ] || exit 0`,
      `[ -n "$CONTEXT_FILE" ] || exit 0`,
      `{`,
      `  printf '\\n## Dependency update\\n\\n'`,
      `  if [ -n "$BUMP" ]; then`,
      `    printf 'Highest semver level among the updated dependencies (from the commits'"'"' updated-dependencies metadata and the PR title): **%s**.\\n' "$BUMP"`,
      `  else`,
      `    printf 'The semver level of this update could not be determined: at least one dependency has no readable MAJOR.MINOR.PATCH versions.\\n'`,
      `  fi`,
      `  if [ -n "$UPDATES" ]; then`,
      `    printf '\\nDependencies updated (from the commit messages):\\n\\n'`,
      `    IFS=',' read -ra ALL <<< "$UPDATES"`,
      `    for U in "\${ALL[@]}"; do`,
      `      IFS='>' read -r NAME FROM TO <<< "$U"`,
      `      printf -- '- %s: %s → %s\\n' "$NAME" "$FROM" "$TO"`,
      `    done`,
      `  fi`,
      `} >> "$CONTEXT_FILE"`,
    ].join("\n"),
  });
}

/**
 * skip="unchanged-diff", the writing half: after the review is posted, append
 * the hash of the diff it covered to the review body as an HTML comment. The
 * guard job reads it back on the next event. Stamped by the workflow rather than
 * asked of the agent, so the marker cannot be forgotten, mistyped or invented —
 * and only onto a review of the exact head the guard hashed.
 */
function diffStampStep(
  ctx: EmitContext,
  src: { when: string; pr: string; headSha: string; diffHash: string; startedAt: string },
): StepSpec {
  return runStep({
    name: "Stamp the review with the diff hash",
    // success(): a failed or timed-out agent reviewed nothing worth remembering.
    if: `\${{ success() && ${src.when} }}`,
    env: {
      GH_TOKEN: tokenExpr(ctx),
      PR: src.pr,
      HEAD_SHA: src.headSha,
      DIFF_HASH: src.diffHash,
      BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
      MARKER_PREFIX: diffMarkerPrefix(ctx.node),
      STARTED_AT: src.startedAt,
    },
    run: [
      `# Best-effort: a missing stamp only means the next event is reviewed again.`,
      `# Only a review THIS run posted (submitted after the guard ran): another lane`,
      `# posting as the same bot — an approver's verdict on this head — is not this`,
      `# lane's review, and stamping it would make the guard compare against, and`,
      `# mark, someone else's review.`,
      `ID=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews" --paginate --jq '`,
      `  .[] | select(.user.login == env.BOT_LOGIN and .commit_id == env.HEAD_SHA)`,
      `  | select((.submitted_at // "") >= env.STARTED_AT)`,
      `  | select((.body // "") | contains(env.MARKER_PREFIX) | not) | .id' 2>/dev/null | tail -n 1) || ID=""`,
      `if [ -z "$ID" ]; then`,
      `  echo "no unstamped review by $BOT_LOGIN on $HEAD_SHA posted since $STARTED_AT — nothing to stamp"`,
      `  exit 0`,
      `fi`,
      `BODY=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews/$ID" --jq '.body // ""') || exit 0`,
      `gh api --method PUT "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews/$ID" \\`,
      `  -f body="$(printf '%s\\n\\n%s%s -->' "$BODY" "$MARKER_PREFIX" "$DIFF_HASH")" >/dev/null \\`,
      `  || echo "::warning::could not stamp review $ID with the diff hash"`,
    ].join("\n"),
  });
}

/** A workflow name → a valid, unique GitHub step id. */
function stepId(raw: string, index: number, all: string[]): string {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const base = slug(raw) || `gate-${index + 1}`;
  const collides = all.filter((o, i) => i !== index && slug(`gate-${o}`) === base).length > 0;
  return collides ? `${base}-${index + 1}` : base;
}

/** Append each gate's conclusion to the context file the reviewer is handed. */
function gateResultsStep(gates: GateSpec[], gateIds: string[]): StepSpec {
  const env: Record<string, string> = { CONTEXT_FILE: "${{ steps.ctx.outputs.context-file }}" };
  const lines = [`{`, `  echo ""`, `  echo "=== CI GATES ==="`];
  const line = (i: number) => `  echo "$GATE_${i + 1}_NAME: $GATE_${i + 1}_RESULT"`;
  gates.forEach((g, i) => {
    env[`GATE_${i + 1}_NAME`] = g.name;
    env[`GATE_${i + 1}_RESULT`] = `\${{ steps.${gateIds[i]}.outputs.conclusion }}`;
  });
  // Blocking and informational gates are told apart for the reader: the rule
  // "anything but success blocks" is right for CI and wrong for an advisory
  // check (a review bot), where `skipped` just means it had nothing to say.
  const blocking = gates.map((g, i) => ({ g, i })).filter(({ g }) => !g.info);
  const info = gates.map((g, i) => ({ g, i })).filter(({ g }) => g.info);
  if (blocking.length) {
    blocking.forEach(({ i }) => lines.push(line(i)));
    lines.push(
      `  echo ""`,
      `  echo "A gate whose result is not 'success' is a blocking finding: say which one"`,
      `  echo "failed and request changes. 'timeout' or 'skipped' means CI never gave an"`,
      `  echo "answer — treat it as unverified, not as a pass."`,
    );
  }
  if (info.length) {
    if (blocking.length) lines.push(`  echo ""`);
    lines.push(`  echo "Informational checks (advisory — never blocking on their own):"`);
    info.forEach(({ i }) => lines.push(line(i)));
    lines.push(
      `  echo ""`,
      `  echo "'skipped', 'neutral' or 'timeout' here means the check did not run or had"`,
      `  echo "nothing to report on this head — that is normal and is not a finding. A"`,
      `  echo "'failure' is input to weigh alongside your own review, not a verdict."`,
    );
  }
  lines.push(`} >> "$CONTEXT_FILE"`);
  return runStep({ name: "Record CI gate results in the context", env, run: lines.join("\n") });
}

// ── producer: author a committed change → new PR ──
function emitProducer(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const cfg = ctx.config;
  const steps: StepSpec[] = preamble(ctx, undefined, {
    contents: "write",
    "pull-requests": "write",
    issues: "write",
  });
  steps.push(
    runStep({
      id: "branch",
      name: "Create branch",
      env: {
        ISSUE_NUMBER,
        ISSUE_TITLE: "${{ github.event.issue.title }}",
        PREFIX: cfg.repo.branch_prefix,
      },
      run: [
        `SLUG=$(printf '%s' "$ISSUE_TITLE" | tr '[:upper:]' '[:lower:]' | tr ' ' '-' | tr -cd 'a-z0-9-' | cut -c1-50 | sed 's/-$//')`,
        `BRANCH="$PREFIX$ISSUE_NUMBER-$SLUG"`,
        `git checkout -b "$BRANCH"`,
        `echo "branch=$BRANCH" >> "$GITHUB_OUTPUT"`,
      ].join("\n"),
    }),
  );
  const jobTimeout = timeoutOf(node, 35);
  steps.push(setupStep(ctx));
  steps.push(contextStep(ctx, "issue", ISSUE_NUMBER));
  steps.push({ ...runAgentStep(ctx, { withContext: true }), timeoutMinutes: agentStepTimeout(jobTimeout) });
  steps.push({
    uses: ctx.actionRef("agent-fallback"),
    name: "Fallback: commit / push / PR",
    // Salvage committed work even when the agent step failed (job still reports red).
    if: "${{ !cancelled() }}",
    with: {
      branch: "${{ steps.branch.outputs.branch }}",
      token: tokenExpr(ctx),
      "agent-name": node.id,
      "base-branch": cfg.repo.base_branch,
      "issue-number": ISSUE_NUMBER,
      // Meaningful title from the issue; the agent normally opens its own PR with a
      // fuller body — this fires only as a safety net if it didn't.
      "pr-title": "${{ github.event.issue.title }}",
      "pr-body": `### 🛠️ Auto-created (fallback)\n\nThe agent finished but didn't open a PR itself, so one was created automatically. See the commits and the linked issue for context.\n\nCloses #${ISSUE_NUMBER}`,
      // no_changes_comment=: a run that committed nothing says so, rather than
      // leaving the issue without a trace.
      ...(noChangesCommentOf(node)
        ? { "no-changes-comment": noChangesCommentOf(node)!.body, "comment-target": noChangesCommentOf(node)!.target }
        : {}),
    },
  });

  return {
    jobId: node.id,
    name: node.id,
    permissions: { contents: "write", "pull-requests": "write", issues: "write" },
    timeoutMinutes: jobTimeout,
    steps,
  };
}

// ── pr-fix: amend an existing PR ──
function emitPrFix(ctxIn: EmitContext): WorkflowJobFragment {
  let ctx = ctxIn;
  const node = ctx.node;
  const steps: StepSpec[] = preamble(
    ctx,
    { ref: PR_HEAD_REF, fetchDepth: 0 },
    { contents: "write", "pull-requests": "write", checks: "read" },
  );
  // The Fixer edits the PR head but is briefed from the base ref's harness files.
  if (harnessFromBase(node)) {
    const h = harnessCheckout(ctx, PR_BASE_REF);
    steps.push(...h.steps);
    ctx = h.ctx;
  }
  // Make `max_attempts` REAL: count how many times the reviewer has asked for
  // changes on this PR and stop at the limit instead of looping forever. (The
  // graph's `attempts>=N` escape edge is the declaration; this is the mechanism.)
  //
  // The count comes from SUBMITTED REVIEWS, not from marker comments: comments can
  // be deleted, and deleting them used to reset the budget — so the declared bound
  // was not monotonic and the fix↔review loop could be driven past it. A submitted
  // review cannot be deleted through the API, only dismissed, so this ratchets.
  const maxAttempts = typeof node.attrs.max_attempts === "number" ? node.attrs.max_attempts : 3;
  const marker = `<!-- gp-foundry:attempt:${node.id} -->`;
  const needsHuman = ctx.config.labels?.["needs-human"] ?? "needs-human";
  const botLogin = ctx.config.identity?.bot_login ?? "";
  steps.push(
    runStep({
      id: "attempts",
      name: `Enforce attempt budget (max ${maxAttempts})`,
      env: {
        GH_TOKEN: tokenExpr(ctx),
        PR: PR_NUMBER,
        MARKER: marker,
        MAX: String(maxAttempts),
        BOT_LOGIN: botLogin,
      },
      run: [
        `# One request-changes verdict = one attempt. The jq filter reads the bot`,
        `# login from the environment (never interpolated into the script), and an`,
        `# empty BOT_LOGIN counts any reviewer's request-changes.`,
        `# (--paginate emits one count per page, so the counts are summed.)`,
        `COUNT=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews" --paginate --jq '`,
        `  [ .[]`,
        `    | select(env.BOT_LOGIN == "" or .user.login == env.BOT_LOGIN)`,
        `    | select(.state == "CHANGES_REQUESTED" or ((.body // "") | test("Verdict.*REQUEST_CHANGES")))`,
        `  ] | length' 2>/dev/null | awk '{s+=$1} END {print s+0}')`,
        `[ -n "$COUNT" ] || COUNT=0`,
        `echo "attempts so far: $COUNT / $MAX"`,
        `# The label and the comments are the visible record, not the control flow:`,
        `# a failure to write one (a token without the scope, a transient API error)`,
        `# is a warning, and the decision — stop, or run the attempt — still stands.`,
        `if [ "$COUNT" -gt "$MAX" ]; then`,
        `  echo "exhausted=true" >> "$GITHUB_OUTPUT"`,
        `  gh pr edit "$PR" --add-label "${needsHuman}" 2>/dev/null \\`,
        `    || gh api --method POST "repos/$GITHUB_REPOSITORY/issues/$PR/labels" -f 'labels[]=${needsHuman}' >/dev/null \\`,
        `    || echo "::warning::could not label #$PR '${needsHuman}' — the attempt budget is exhausted all the same"`,
        `  gh pr comment "$PR" --body "$(printf '## ⛔ Attempt budget (${node.id})\\n\\nExhausted (%s/%s requested-changes rounds) — labeling \`${needsHuman}\` and stopping. A human should take this over.\\n\\n%s' "$COUNT" "$MAX" "$MARKER")" >/dev/null \\`,
        `    || echo "::warning::could not post the exhaustion notice on #$PR"`,
        `else`,
        `  echo "exhausted=false" >> "$GITHUB_OUTPUT"`,
        `  gh pr comment "$PR" --body "$(printf '%s attempt %s of %s' "$MARKER" "$COUNT" "$MAX")" >/dev/null \\`,
        `    || echo "::warning::could not post the attempt marker on #$PR (attempt $COUNT/$MAX is counted all the same; the count comes from the reviews)"`,
        `fi`,
      ].join("\n"),
    }),
  );
  const notExhausted = "steps.attempts.outputs.exhausted != 'true'";
  steps.push({ ...setupStep(ctx), if: notExhausted });
  // The Fixer needs the review feedback — and for it the bot's review IS the work item.
  steps.push({ ...contextStep(ctx, "pr-review", PR_NUMBER, { framing: "work-item", checks: true }), if: notExhausted });
  // Step timeout below the job's keeps the commit/push epilogue reachable when a
  // slow Fixer would otherwise trip the job timeout and be cancelled (#12545).
  steps.push({
    ...runAgentStep(ctx, { withContext: true }),
    if: notExhausted,
    timeoutMinutes: agentStepTimeout(timeoutOf(node, 35)),
  });
  steps.push(
    runStep({
      name: "Commit and push fixes",
      // Push committed work even if the agent step failed mid-run (job stays red).
      if: `${notExhausted} && !cancelled()`,
      env: { BRANCH: PR_HEAD_REF },
      run: [
        `# An untracked scratch draft at the root (a PR body or reply written for`,
        `# --body-file) is not part of the fix: drop it rather than commit it.`,
        `while IFS= read -r f; do`,
        `  case "$f" in`,
        `    */*) ;;`,
        `    ${SCRATCH_GLOBS.join("|")})`,
        `      echo "::warning::'$f' looks like an agent's scratch file — not committing it"`,
        `      rm -f -- "$f" ;;`,
        `  esac`,
        `done < <(git ls-files --others --exclude-standard)`,
        `# Commit anything the agent left uncommitted...`,
        `if [ -n "$(git status --porcelain)" ]; then`,
        `  git add -A`,
        `  git commit -m "agent fix: ${node.id}"`,
        `fi`,
        `# ...then push if HEAD is ahead of the remote (the agent may have committed itself).`,
        `git fetch origin "$BRANCH" --quiet 2>/dev/null || true`,
        `if [ "$(git rev-parse HEAD)" != "$(git rev-parse "origin/$BRANCH" 2>/dev/null || echo none)" ]; then`,
        `  git push origin "HEAD:$BRANCH"`,
        `  echo "pushed fix to $BRANCH"`,
        `else`,
        `  echo "no changes to push"`,
        `fi`,
      ].join("\n"),
    }),
  );
  return {
    jobId: node.id,
    name: node.id,
    permissions: { contents: "write", "pull-requests": "write", checks: "read" },
    timeoutMinutes: timeoutOf(node, 35),
    steps,
    // A hybrid harness lets the Fixer push only to PRs the pipeline wrote: its
    // guard job runs the agent-written test, and the Fixer runs behind it.
    ...(hasSkipGuard(node, ctx.config)
      ? { needs: [preJobId(node)], if: `needs.${preJobId(node)}.outputs.run == 'true'` }
      : {}),
  };
}

/**
 * The check-run a human-gate publishes on the PR head after its Environment
 * approval — and the name the merge gate requires. Both sides derive it from the
 * node, so the two workflows cannot drift apart.
 */
export function humanGateCheckName(node: HarnessNode): string {
  return `gp-foundry/human-approval (${String(node.attrs.environment ?? "production")})`;
}

/**
 * The app slug that must have CREATED the approval check for the merge gate to
 * believe it. A check-run is only as trustworthy as its author: matching on the
 * name alone lets anything that can write checks publish its own approval.
 *
 * The human-gate publishes with GITHUB_TOKEN, so the check is attributed to
 * `github-actions`, and GITHUB_TOKEN is bounded by each job's `permissions:` —
 * no agent lane declares `checks: write`. The App installation token the agents
 * carry is NOT bounded that way, which is exactly why the gate must not accept a
 * check that token could have written.
 */
export const HUMAN_GATE_CHECK_APP = "github-actions";

/** `<check-name>@<app-slug>` — the form merge-gate's `required-checks` parses. */
export function humanGateRequiredCheck(node: HarnessNode): string {
  return `${humanGateCheckName(node)}@${HUMAN_GATE_CHECK_APP}`;
}

/**
 * The configured verdict words for the merge gate's `verdicts` input, so the
 * gate's approval / rejection / escalation markers come from the same list the
 * sweep reads. Omitted at the defaults (and when malformed: validate reports it).
 */
function verdictsInput(ctx: EmitContext): string | undefined {
  if (ctx.config.verdicts === undefined) return undefined;
  try {
    const w = parseVerdictWords(ctx.config.verdicts);
    return [w.approve, w.requestChanges, w.escalate].join(",");
  } catch {
    return undefined;
  }
}

// ── merge-gate: policy decision (no agent) ──
function emitMergeGate(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  // A human-gate feeding this gate is a PRECONDITION, not a suggestion: require
  // its approval check on the exact head SHA. Before this, the human-gate job ran
  // on its own and the merge gate never looked at it — approval blocked a merge
  // only incidentally, via the pending check-run its waiting job happened to
  // create, and not at all when the approval arrived by another route.
  const humanGates = ctx.inEdges
    .map((e) => ctx.nodeById?.(e.from))
    .filter((n): n is HarnessNode => !!n && n.type === "human-gate");
  // `<name>@<app>` — the check must also have been WRITTEN by the app the
  // human-gate publishes as, or a name is all an impostor needs.
  const requiredChecks = humanGates.map(humanGateRequiredCheck);
  const merge = mergeSettingOf(node);
  if (merge) return emitSingleGate(ctx, merge, requiredChecks);
  if (isEvaluateGate(node)) return emitEvaluateGate(ctx, requiredChecks);
  const steps: StepSpec[] = preamble(ctx, { fetchDepth: 0 });
  steps.push({
    uses: ctx.actionRef("merge-gate"),
    name: "Evaluate merge gate",
    with: {
      token: tokenExpr(ctx),
      // Reading check-runs needs the Checks permission, which is a GitHub App
      // permission with no fine-grained-PAT equivalent — GitHub's permission list
      // has no Checks entry to grant. GITHUB_TOKEN is an App installation token,
      // so it does that one read (see the job's `checks: read`) while the merge
      // keeps the harness token, which is what makes it attributable and cascade.
      "checks-token": "${{ github.token }}",
      "policy-path": resolveFile(ctx, node.files.policy),
      "base-branch": ctx.config.repo.base_branch,
      ...verdictCheckInputs(ctx),
      "branch-prefix": ctx.config.repo.branch_prefix,
      ...(ctx.config.identity?.bot_login ? { "bot-login": ctx.config.identity.bot_login } : {}),
      ...(verdictsInput(ctx) ? { verdicts: verdictsInput(ctx)! } : {}),
      ...(requiredChecks.length ? { "required-checks": requiredChecks.join(",") } : {}),
    },
  });
  return {
    jobId: node.id,
    name: node.id,
    // `checks: read` is what makes GITHUB_TOKEN able to read the CI rollup above.
    // (`actions: read`, only with lane-checks: which workflow a lane-named job belongs to.)
    permissions: { contents: "write", "pull-requests": "write", issues: "write", checks: "read", ...(eventStartedSweeps(ctx).length ? { actions: "read" as const } : {}) },
    timeoutMinutes: timeoutOf(node, 10),
    steps,
  };
}

/**
 * mode="evaluate": the same policy, evaluated every tick for every open PR in
 * scope, published as one check run per head — never a merge, never a label.
 * Gate state (CI, open threads, review requests) changes without a push, so a
 * verdict posted once per head goes stale; this check is re-derived each tick
 * at no model cost, and can be made a required check.
 *
 * Everything runs on GITHUB_TOKEN: it is the token the Checks API accepts for a
 * write, and the one a job's `permissions:` block bounds, so this job can read
 * the PRs and write checks but cannot push or merge. No harness token, no App
 * token, no git identity: nothing here commits.
 */
/**
 * merge="off" | "agent-only": the single gate. Every tick it judges every PR the
 * rollout dial puts in scope, publishes the result as a check on the head, and —
 * with "agent-only" — merges the PRs the pipeline wrote when they are ready.
 *
 * Who publishes the check matters once it can be a required check. With
 * GITHUB_TOKEN it is published as `github-actions`, which is every workflow in
 * the repo: any of them could publish a passing check under the same name. Under
 * App auth the gate publishes with the harness's own App token instead, and
 * adopts only runs that App wrote. (A fine-grained PAT cannot write checks at
 * all, so the other auth modes stay on GITHUB_TOKEN.)
 */
/**
 * The period of a cron schedule, in seconds, for the common shapes: every N
 * minutes, hourly at a minute, daily at a time. Anything else: 300. Only used to
 * advance the gate pass's window once per tick.
 */
export function cronPeriodSeconds(cron: string): number {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return 300;
  const [min, hour, dom, mon, dow] = f;
  const rest = [dom, mon, dow].every((x) => x === "*");
  const every = /^\*\/(\d+)$/;
  if (rest && hour === "*" && every.test(min!)) return Number(every.exec(min!)![1]) * 60;
  if (rest && hour === "*" && /^\d+$/.test(min!)) return 3600;
  if (rest && /^\d+$/.test(min!) && every.test(hour!)) return Number(every.exec(hour!)![1]) * 3600;
  if (rest && /^\d+$/.test(min!) && /^\d+$/.test(hour!)) return 86400;
  return 300;
}

/** quiet_verdicts= anywhere in the graph: the checks the gate reads as verdicts. Off: nothing. */
/** The sweeps a pull_request event starts: their jobs sit on PR heads as check runs. */
function eventStartedSweeps(ctx: EmitContext): HarnessNode[] {
  return (ctx.nodes ?? []).filter((n) => sweepStartEventsOf(n, (ctx.edges ?? []).filter((e) => e.to === n.id)).length > 0);
}

function verdictCheckInputs(ctx: EmitContext): Record<string, string> {
  const v = verdictChecksOf(ctx.nodes ?? [], ctx.config);
  // The jobs of every sweep an event starts sit on the PR's head as check runs:
  // they are the pipeline, not the PR's CI, and the gate leaves them out.
  const started = eventStartedSweeps(ctx);
  const lanes = started.flatMap((n) => [...sweepOwnJobNames(n), `${sweepJobNamePrefix(n)}*`]);
  return {
    ...(v ? { "verdict-checks": v.checks.join("\n"), "verdict-app": v.app } : {}),
    // …and only as jobs of those lanes' own workflow files: a CI job may share a name.
    ...(lanes.length ? { "lane-checks": lanes.join("\n"), "lane-workflows": started.map((n) => `.github/workflows/${n.id}.yml`).join("\n") } : {}),
  };
}

function emitSingleGate(ctx: EmitContext, merge: MergeSetting, requiredChecks: string[]): WorkflowJobFragment {
  const node = ctx.node;
  // merge_bots=: the gate also merges these bots' own PRs — a separate grant.
  const mergeBots = mergeBotsOf(node);
  const merging = merge === "agent-only" || mergeBots.length > 0;
  let checkName: string;
  try {
    checkName = parseEvaluateCheckName(node);
  } catch {
    checkName = `gp-foundry/approval (${node.id})`; // malformed: validate() reports it
  }
  // The dial, already parsed and label-resolved. Malformed is validate()'s to
  // report — and must not compile to "everyone": it admits nobody by name.
  let rollout: string | undefined;
  try {
    const parsed = parseRollout(ctx.config.rollout, ctx.config.labels);
    rollout = parsed && Object.keys(parsed).length ? JSON.stringify(parsed) : undefined;
  } catch {
    rollout = JSON.stringify({ authors: [] });
  }

  const steps: StepSpec[] = [];
  // "off" needs to read PRs and write checks, nothing more. A merging gate is left
  // on the App's own permissions, like the original merge gate: what a merge
  // needs is open-ended (a PR that touches workflows needs `workflows`).
  // With a re-review label the gate also removes that label when a fresh verdict
  // arrives, which needs write on issues.
  const rereview = rereviewLabelOf(ctx.config);
  const app = appTokenStep(
    ctx,
    merging ? undefined : { contents: "read", "pull-requests": "read", checks: "write", ...(rereview ? { issues: "write" as const } : {}) },
  );
  if (app) steps.push(app);
  // Only the policy file is read from the tree; no credential is left behind. It
  // is read from the BASE branch on every trigger: an event run on a pull request
  // would otherwise check out the PR's merge ref, and a PR could loosen the policy
  // that judges it.
  const checkout = checkoutStep(ctx, { persistCredentials: false, ref: ctx.config.repo.base_branch });
  checkout.with = { ...checkout.with, token: "${{ github.token }}" };
  steps.push(checkout);
  // dispatch= on the gate: wake these workflows for each PR whose result changed.
  const targets = dispatchTargetsOf(node, ctx.nodes ?? []);
  steps.push({
    ...(targets.length ? { id: "gate" } : {}),
    uses: ctx.actionRef("merge-gate"),
    name: !merging
      ? "Evaluate merge gate (publish check, never merge)"
      : !mergeBots.length
        ? "Evaluate merge gate (publish check, merge agent-written PRs)"
        : merge === "agent-only"
          ? "Evaluate merge gate (publish check, merge agent-written and named bots' PRs)"
          : "Evaluate merge gate (publish check, merge named bots' PRs)",
    with: {
      merge,
      ...(mergeBots.length ? { "merge-bots": mergeBots.join(",") } : {}),
      "check-name": checkName,
      // This job's own check run is on the PR's head during an event run; it is
      // not CI. The job is named after its node, like every lane's, so its check
      // groups with theirs — and a CI job may share that name, so the gate also
      // checks that a run of this name is of its own workflow file.
      "job-check-name": node.id,
      "gate-workflow": `.github/workflows/${node.id}.yml`,
      // Merging (and its labels) goes out under the harness identity so it is
      // attributable and its events cascade; a gate that never merges only reads.
      token: merging || app ? tokenExpr(ctx) : "${{ github.token }}",
      "checks-token": app ? tokenExpr(ctx) : "${{ github.token }}",
      ...(app ? { "check-app": "${{ steps.app-token.outputs.app-slug }}" } : {}),
      "policy-path": resolveFile(ctx, node.files.policy),
      "base-branch": ctx.config.repo.base_branch,
      ...verdictCheckInputs(ctx),
      // A quiet verdict lane with no reviewer lane ahead of it (#66 D): its PRs
      // carry no bot review, so the scheduled pass also looks for the verdict check.
      ...((ctx.nodes ?? []).some((n) => quietVerdictsOf(n, ctx.config) && n.attrs.requires_review !== true) ? { "verdict-scan": "true" } : {}),
      ...(ctx.config.identity?.bot_login ? { "bot-login": ctx.config.identity.bot_login } : {}),
      ...(verdictsInput(ctx) ? { verdicts: verdictsInput(ctx)! } : {}),
      ...(requiredChecks.length ? { "required-checks": requiredChecks.join(",") } : {}),
      ...(rollout ? { rollout } : {}),
      ...(rereview ? { "rereview-label": rereview } : {}),
      // An event run evaluates the one PR it is about; a scheduled run (empty
      // here) is the bounded pass over every PR in scope.
      // A nudged gate (quiet verdicts in the graph) also takes the PR as a dispatch input.
      // With recheck_on=, the PR of the workflow run that just completed.
      "pr-number": `\${{ ${gatePrExpr(node, nudgedGatesOf(ctx.nodes ?? [], ctx.config).some((g) => g.id === node.id))} }}`,
      // explain_on= (#52): a sweep's reason for a head it is not deciding yet.
      ...(explainedGatesOf(ctx.nodes ?? []).some((g) => g.id === node.id)
        ? { "waiting-title": "${{ inputs.reason }}", "waiting-sha": "${{ inputs.reason_sha }}" }
        : {}),
      // The schedule's period: the pass's window moves once per period.
      "rotation-period-seconds": String(cronPeriodSeconds(String(node.attrs.schedule ?? ""))),
      // Leave the job two minutes to finish the PR it is on and exit cleanly.
      "time-budget-seconds": String(Math.max(60, (timeoutOf(node, 10) - 2) * 60)),
    },
  });
  if (targets.length) {
    steps.push(
      runStep({
        name: "Wake downstream workflows",
        // After the gate published: each target hears of each PR whose result changed.
        if: "${{ !cancelled() && steps.gate.outputs.published-prs != '' }}",
        env: {
          GH_TOKEN: "${{ github.token }}",
          PRS: "${{ steps.gate.outputs.published-prs }}",
          DISPATCH_TARGETS: targets.map((t) => `${t.workflow} ${t.sweep ? "sweep" : t.withPr ? "pr" : "-"}`).join("\n"),
          BASE_BRANCH: ctx.config.repo.base_branch,
        },
        run: [
          `# dispatch=: start each target now rather than at its next scheduled run, with`,
          `# the job's own GITHUB_TOKEN (workflow_dispatch is the one event it can start).`,
          `# A "pr" target runs once per PR, with the PR as its \`pr\` input; any other once.`,
          `# A sweep runs for the PR when one changed, and as one full sweep when several`,
          `# did (a scheduled pass): one run of its own LIMIT, not a run per PR.`,
          `# Best effort: a failed dispatch is a warning.`,
          `ERR=$(mktemp)`,
          `start() { # <workflow> [pr]`,
          `  local ARGS=(-f ref="$BASE_BRANCH")`,
          `  if [ -n "\${2:-}" ]; then ARGS+=(-f "inputs[pr]=$2"); fi`,
          `  if gh api --method POST "repos/$GITHUB_REPOSITORY/actions/workflows/$1/dispatches" "\${ARGS[@]}" > /dev/null 2> "$ERR"; then`,
          `    echo "started $1\${2:+ for #$2}"`,
          `  else`,
          `    echo "::warning::could not start $1\${2:+ for #$2} ($(head -c 200 "$ERR" | tr '\\n\\r' '  ')) — its own schedule will run it"`,
          `  fi`,
          `}`,
          `while read -r WF WITH; do`,
          `  [ -n "$WF" ] || continue`,
          `  read -r -a CHANGED <<< "\${PRS//,/ }"`,
          `  case "$WITH" in`,
          `    pr) for N in "\${CHANGED[@]}"; do start "$WF" "$N"; done ;;`,
          `    sweep) if [ "\${#CHANGED[@]}" -eq 1 ]; then start "$WF" "\${CHANGED[0]}"; else start "$WF"; fi ;;`,
          `    *) start "$WF" ;;`,
          `  esac`,
          `done <<< "$DISPATCH_TARGETS"`,
        ].join("\n"),
      }),
    );
  }
  // read: to tell its own earlier runs from a CI job of the same name; write: to dispatch.
  const actionsPerm = targets.length ? ("write" as const) : ("read" as const);
  return {
    jobId: node.id,
    name: node.id,
    // Under App auth the App token does everything the gate does — reads the PRs,
    // writes the check, merges — so the job's GITHUB_TOKEN is left with the one
    // thing it is used for: checking out the policy file.
    // `actions: read`: the job's own token reads which workflow a run named like
    // the gate's job belongs to (gate-workflow) — no App permission needed.
    permissions: app
      ? { contents: "read", actions: actionsPerm }
      : merging
        ? { contents: "write", "pull-requests": "write", issues: "write", checks: "write", actions: actionsPerm }
        : { contents: "read", "pull-requests": "read", checks: "write", actions: actionsPerm, ...(rereview ? { issues: "write" as const } : {}) },
    timeoutMinutes: timeoutOf(node, 10),
    steps,
  };
}

function emitEvaluateGate(ctx: EmitContext, requiredChecks: string[]): WorkflowJobFragment {
  const node = ctx.node;
  const checkout = checkoutStep(ctx, { persistCredentials: false });
  checkout.with = { ...checkout.with, token: "${{ github.token }}" };
  let checkName: string;
  try {
    checkName = parseEvaluateCheckName(node);
  } catch {
    checkName = `gp-foundry/approval (${node.id})`; // malformed: validate() reports it
  }
  // PR selection beyond branch prefix + not-draft: the same author allowlist,
  // opt-in label and skip= exclusions a PR lane honours.
  const authors = authorsOf(node, ctx.config);
  const optIn = optInLabelOf(node, ctx.config);
  const conds = skipOf(node);
  const skipLabels = conds.flatMap((c) => (c.kind === "label" ? [ctx.config.labels?.[c.label] ?? c.label] : []));
  const skipBots = conds.some((c) => c.kind === "bot-author");
  return {
    jobId: node.id,
    name: node.id,
    permissions: { contents: "read", "pull-requests": "read", checks: "write", ...(eventStartedSweeps(ctx).length ? { actions: "read" as const } : {}) },
    timeoutMinutes: timeoutOf(node, 10),
    steps: [
      checkout,
      {
        uses: ctx.actionRef("merge-gate"),
        name: "Evaluate merge gate (publish check, never merge)",
        with: {
          mode: "evaluate",
          "check-name": checkName,
          token: "${{ github.token }}",
          "checks-token": "${{ github.token }}",
          "policy-path": resolveFile(ctx, node.files.policy),
          "base-branch": ctx.config.repo.base_branch,
      ...verdictCheckInputs(ctx),
          "branch-prefix": ctx.config.repo.branch_prefix,
          ...(ctx.config.identity?.bot_login ? { "bot-login": ctx.config.identity.bot_login } : {}),
          ...(verdictsInput(ctx) ? { verdicts: verdictsInput(ctx)! } : {}),
          ...(requiredChecks.length ? { "required-checks": requiredChecks.join(",") } : {}),
          ...(authors ? { authors: authors.join(",") } : {}),
          ...(authors && optIn ? { "opt-in-label": optIn } : {}),
          ...(skipLabels.length ? { "skip-labels": skipLabels.join(",") } : {}),
          ...(skipBots ? { "skip-bot-authors": "true" } : {}),
        },
      },
    ],
  };
}

// ── human-gate: a GitHub Environment approval ──
function emitHumanGate(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const env = String(node.attrs.environment ?? "production");
  return {
    jobId: node.id,
    name: node.id,
    // checks:write publishes the approval below; the merge gate requires it.
    permissions: { checks: "write" },
    environment: env,
    steps: [
      runStep({
        name: "Record the approval on the head commit",
        // The Environment approval is what gates this job. Its only durable trace
        // used to be an `echo`, which no other workflow could observe — so the
        // merge gate had nothing to require. Publishing a check-run on the exact
        // head SHA makes the approval a fact about THIS commit: push again, and
        // the new head carries no approval.
        env: {
          // GITHUB_TOKEN, deliberately — not the harness token. Two reasons, both
          // load-bearing: the Checks API only accepts a GitHub App (a PAT is
          // rejected outright, and `pat` is the shipped default), and GITHUB_TOKEN
          // is the one token a job's `permissions:` block actually constrains, so
          // only a job that declares `checks: write` — this one — can write the
          // approval. The merge gate pins the resulting `github-actions` author.
          GH_TOKEN: "${{ github.token }}",
          CHECK_NAME: humanGateCheckName(node),
          HEAD_SHA: PR_HEAD_SHA,
          ENVIRONMENT: env,
        },
        run: [
          `if ! gh api --method POST "repos/$GITHUB_REPOSITORY/check-runs" \\`,
          `  -f name="$CHECK_NAME" \\`,
          `  -f head_sha="$HEAD_SHA" \\`,
          `  -f status=completed \\`,
          `  -f conclusion=success \\`,
          `  -f 'output[title]=Approved' \\`,
          `  -f "output[summary]=Environment \\"$ENVIRONMENT\\" was approved by a human for $HEAD_SHA."; then`,
          `  echo "::error::Approved for $ENVIRONMENT, but publishing the approval check failed."`,
          `  echo "::error::The merge gate requires \\"$CHECK_NAME\\" on $HEAD_SHA, so this PR will not merge until it is published."`,
          `  exit 1`,
          `fi`,
          `echo "Approved for $ENVIRONMENT."`,
        ].join("\n"),
      }),
    ],
  };
}

// ── scheduled-agent: a maintenance agent on schedule/dispatch (Scribe, Gardener, …) ──
function emitScheduledAgent(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const cfg = ctx.config;
  const steps: StepSpec[] = preamble(ctx, { fetchDepth: 0 }); // app-token, checkout, git identity
  // How this lane persists its output, via the `commit=` node attr:
  //   direct (default) — commit straight to the base branch (no PR, no gate). The
  //                      original maintenance model; kept for back-compat.
  //   pr               — commit to a fresh agent branch and open a PR, so the output
  //                      goes through the reviewer + human gate + merge gate like any
  //                      change. Use when the base branch is protected against direct push.
  //   none             — no commit or push at all: a read-only lane whose only effects
  //                      are gh/API side effects (labels, comments, issues, external APIs).
  const commit = typeof node.attrs.commit === "string" ? node.attrs.commit : "direct";
  const allowedPaths = typeof node.attrs.paths === "string" ? node.attrs.paths : "";
  if (commit === "pr") {
    // A fresh branch per run so concurrent runs never collide.
    steps.push(
      runStep({
        id: "branch",
        name: "Create branch",
        env: { PREFIX: cfg.repo.branch_prefix, NODE: node.id, RUN_ID: "${{ github.run_id }}" },
        run: ['BRANCH="$PREFIX$NODE-$RUN_ID"', 'git checkout -b "$BRANCH"', 'echo "branch=$BRANCH" >> "$GITHUB_OUTPUT"'].join("\n"),
      }),
    );
  }
  steps.push(setupStep(ctx));
  // No triggering issue/PR: the role uses gh to gather what it needs (e.g. [learning] issues).
  steps.push({ ...runAgentStep(ctx, { withContext: false }), id: "agent", timeoutMinutes: agentStepTimeout(timeoutOf(node, 20)) });
  if (commit === "pr") {
    // Output lands on the agent branch and opens a PR — reviewed and gated, never a
    // direct base-branch write. `!cancelled()` salvages partial work behind the review.
    steps.push({
      uses: ctx.actionRef("agent-fallback"),
      name: "Commit, push branch, open PR",
      if: "${{ !cancelled() }}",
      with: {
        branch: "${{ steps.branch.outputs.branch }}",
        "base-branch": cfg.repo.base_branch,
        token: tokenExpr(ctx),
        "agent-name": node.id,
        "scope-path": resolveFile(ctx, "agents/scope.yaml"),
        "pr-title": `${node.id}: scheduled update`,
        "pr-body": `Scheduled output from the \`${node.id}\` lane — review and merge like any agent PR.`,
        ...(allowedPaths ? { "allowed-paths": allowedPaths } : {}),
      },
    });
  } else if (commit === "direct") {
    // Original model: commit straight to the base branch. It's the one path where an
    // agent could edit the gate definitions themselves, so it runs the SAME immutable-path
    // strip the producer lane does (plus an optional per-lane allowlist) first. No
    // `!cancelled()`: a half-failed run must publish nothing to the base branch.
    // Recover failed runs separately, on a branch requiring human review.
    steps.push({
      uses: ctx.actionRef("agent-fallback"),
      name: "Strip protected paths, commit, push",
      with: {
        branch: cfg.repo.base_branch,
        "base-branch": cfg.repo.base_branch,
        token: tokenExpr(ctx),
        "agent-name": node.id,
        "scope-path": resolveFile(ctx, "agents/scope.yaml"),
        "commit-message": `chore(${node.id}): scheduled update`,
        ...(allowedPaths ? { "allowed-paths": allowedPaths } : {}),
      },
    });
    steps.push(runStep({
      id: "recovery",
      name: "Create recovery branch",
      if: "${{ !cancelled() && steps.agent.outcome == 'failure' }}",
      env: { PREFIX: cfg.repo.branch_prefix, NODE: node.id, RUN_ID: "${{ github.run_id }}", RUN_ATTEMPT: "${{ github.run_attempt }}" },
      run: [
        'BRANCH="$PREFIX$NODE-recovery-$RUN_ID-$RUN_ATTEMPT"',
        'git checkout -b "$BRANCH"',
        'echo "branch=$BRANCH" >> "$GITHUB_OUTPUT"',
      ].join("\n"),
    }));
    steps.push({
      uses: ctx.actionRef("agent-fallback"),
      name: "Preserve failed agent output for review",
      if: "${{ !cancelled() && steps.agent.outcome == 'failure' && steps.recovery.outcome == 'success' }}",
      with: {
        branch: "${{ steps.recovery.outputs.branch }}",
        "base-branch": cfg.repo.base_branch,
        token: tokenExpr(ctx),
        "agent-name": node.id,
        "scope-path": resolveFile(ctx, "agents/scope.yaml"),
        "pr-title": `${node.id}: recover incomplete scheduled output`,
        "pr-body": `Partial output from a failed \`${node.id}\` run. Review for completeness before merging. Run: \${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}`,
        "pr-label": ctx.config.labels?.["needs-human"] ?? "needs-human",
        ...(allowedPaths ? { "allowed-paths": allowedPaths } : {}),
      },
    });
  }
  // commit === "none": no epilogue at all — nothing committed or pushed.
  return {
    jobId: node.id,
    name: node.id,
    // `actions: write` lets maintenance roles inspect and re-run workflow runs
    // (the supervisor's `gh run list` / `gh run rerun` re-drive path).
    permissions: { contents: "write", issues: "write", "pull-requests": "write", actions: "write" },
    timeoutMinutes: timeoutOf(node, 20),
    steps,
  };
}

// ── fan_in: the join job of a parallel diamond (native `needs:` on the leg jobs) ──
export function emitFanIn(ctxIn: EmitContext, legIds: string[], prScoped: boolean): WorkflowJobFragment {
  let ctx = ctxIn;
  const node = ctx.node;
  const permissions: Perms = prScoped
    ? { contents: "read", "pull-requests": "write", issues: "write", checks: "read" }
    : { contents: "read", issues: "write" };
  const steps: StepSpec[] = [];
  const app = appTokenStep(ctx, appScope(node, permissions));
  if (app) steps.push(app);
  // The join reads and synthesizes; like an analyst it never pushes.
  steps.push(
    checkoutStep(
      ctx,
      prScoped ? { ref: PR_HEAD_SHA, fetchDepth: 0, persistCredentials: false } : { persistCredentials: false },
    ),
  );
  if (harnessFromBase(node, prScoped)) {
    const h = harnessCheckout(ctx, PR_BASE_REF);
    steps.push(...h.steps);
    ctx = h.ctx;
  }
  steps.push(setupStep(ctx));
  // The thread context contains every lane's posted analysis — that's the join input.
  steps.push(
    contextStep(ctx, prScoped ? "pr-review" : "issue", prScoped ? PR_NUMBER : ISSUE_NUMBER, {
      framing: "baseline",
      checks: prScoped,
    }),
  );
  if (node.files.role) steps.push(runAgentStep(ctx, { withContext: true }));
  // Optional completion label (resolved through config.labels) — cascades the next
  // stage via the existing label guards.
  const rawLabel = node.attrs.on_complete_label;
  if (typeof rawLabel === "string" && rawLabel) {
    const label = ctx.config.labels?.[rawLabel] ?? rawLabel;
    steps.push(
      runStep({
        name: "Apply completion label",
        env: { GH_TOKEN: tokenExpr(ctx), NUM: prScoped ? PR_NUMBER : ISSUE_NUMBER },
        run: `gh api --method POST "repos/$GITHUB_REPOSITORY/issues/$NUM/labels" -f 'labels[]=${label}'`,
      }),
    );
  }
  return withNodePermissions(node, {
    jobId: node.id,
    name: node.id,
    needs: legIds,
    permissions,
    timeoutMinutes: timeoutOf(node, 15),
    steps,
  });
}

export type EmitFn = (ctx: EmitContext) => WorkflowJobFragment | null;

export const HANDLERS: Partial<Record<NodeType, EmitFn>> = {
  analyst: emitAnalyst,
  "issue-agent": emitAnalyst,
  "pr-review": emitAnalyst,
  producer: emitProducer,
  "pr-fix": emitPrFix,
  "merge-gate": emitMergeGate,
  "human-gate": emitHumanGate,
  "scheduled-agent": emitScheduledAgent,
  // start / exit / parallel / fan_in are virtual (no generated job) for v1
  start: () => null,
  exit: () => null,
};

export function emitNode(node: HarnessNode, ir: Harness, ctx: EmitContext): WorkflowJobFragment | null {
  const fn = HANDLERS[node.type];
  if (!fn) return null;
  const fragment = fn(ctx);
  return fragment && withNodePermissions(node, fragment);
}
