/**
 * Pre-jobs: the deterministic (agent-less) job that runs ahead of a review lane
 * and decides whether — or for which pull requests — the lane's own job runs.
 *
 *   skip="…"        → `<node>_guard`:  one PR, from the triggering event; outputs
 *                     run=true|false (+ the diff hash the review is stamped with).
 *   select="sweep"  → `<node>_select`: every open PR, on the node's cron; outputs
 *                     the list of heads that are ready for a decision.
 *
 * Both read with GITHUB_TOKEN under an explicit read-only `permissions:` block:
 * they need no write, and check-runs cannot be read with a fine-grained PAT at all.
 * Untrusted values never reach the script text — everything arrives via `env:`.
 */
import { QUIET_CHECK_JQ } from "../shared/verdicts.js";
import { WAITING_ON_CI, WAITING_TITLE_MAX } from "../shared/explain.js";
import type { EmitContext, StepSpec, WorkflowJobFragment } from "../ir/types.js";
import {
  quietVerdictsOf,
  rereviewLabelOf,
  isHybrid,
  parseEvaluateCheckName,
  publishesCheck,
  isWritingPrLane,
  rolloutOf,
  ALSO_HEAD_ANY_NODE_PATTERN,
  IS_VERDICT_JQ,
  alsoHeadMarkerPrefix,
  authorsOf,
  diffMarkerPrefix,
  hasSkipGuard,
  isSweep,
  optInLabelOf,
  preJobId,
  skipOf,
  sweepFailedCheckName,
  sweepIdleCheckName,
  sweepRequiresReview,
  sweepHoldsOnReviewRequests,
  dispatchedSweepsOf,
  sweepStartEventsOf,
  sweepOwnJobNames,
  laneFeedJobId,
  waitForOf,
  WAIT_FOR_SECONDS,
  explainGateOf,
  dispatchRaw,
  botAppSlug,
  sweepJobNamePrefix,
  sweptCheckName,
  verdictLinesOf,
  botPassJobIds,
  botPassJobNamePrefix,
  listensToDispatch,
  POSTED_MARKER_PREFIX,
  postsReview,
} from "./attrs.js";
import { appTokenStep, runStep, tokenExpr } from "./steps.js";
import { MARK_APP } from "../shared/candidates.js";
import { emitSweepRules } from "./rule-verdicts.js";
import { emitSweepCarry } from "./carry-verdicts.js";
import { resolveAuth } from "../auth/auth.js";

const PR_NUMBER = "${{ github.event.pull_request.number }}";

/** How many PRs one sweep hands to the lane; the rest are picked up next tick. */
export const SWEEP_LIMIT = 10;

/** Failed lane runs on one head before the sweep stops handing it to the agent. */
export const SWEEP_MAX_FAILURES = 3;

/**
 * Successful lane runs that leave NO verdict on a head before the sweep stops
 * handing it to the agent. A run can legitimately have nothing to decide yet
 * (the head moved after selection, a check restarted), so one such run must not
 * retire the head — but neither may a role that never posts a verdict (a shadow
 * run, an abstention, a verdict the filter does not recognize) be re-run on
 * every tick forever, posting a fresh review each time.
 */
export const SWEEP_MAX_IDLE = 3;

/**
 * How long a head with NO check-runs at all is left alone. "Every check has
 * concluded" is vacuously true in the seconds after a push, before CI has
 * registered a single run — and a decision made then is made without CI.
 */
export const SWEEP_SETTLE_SECONDS = 600;

export function emitPreJob(ctx: EmitContext): WorkflowJobFragment | null {
  if (isSweep(ctx.node)) return emitSweepSelect(ctx);
  if (hasSkipGuard(ctx.node, ctx.config)) return isHybrid(ctx.config) ? emitHybridGuard(ctx) : emitSkipGuard(ctx);
  return null;
}

/**
 * The jobs that run beside or AFTER the node's own: a sweep's record of the
 * heads it covered, and (explain_on=) its reasons handed to the gate.
 */
/**
 * The jobs between a sweep's select job and the lane: rule_verdicts=' job, which
 * posts the verdicts the merge policy already decides and hands the lane the rest.
 */
export function emitMidJobs(ctx: EmitContext): WorkflowJobFragment[] {
  if (!isSweep(ctx.node)) return [];
  // Rules first: a head the policy hands to a person is not one to carry a verdict to.
  const rules = emitSweepRules(ctx);
  const carry = emitSweepCarry(ctx);
  return [...(rules ? [rules] : []), ...(carry ? [carry] : [])];
}

export function emitPostJobs(ctx: EmitContext): WorkflowJobFragment[] {
  if (!isSweep(ctx.node)) return [];
  const explain = emitSweepExplain(ctx);
  return [emitSweepMark(ctx), ...(explain ? [explain] : [])];
}

/**
 * `<node>_explain` (explain_on=, #52): hand the gate each waiting head's reason,
 * when it differs from what the gate's check on that head already says. The
 * gate writes it — only on a head with no verdict, held in progress — so the
 * gate stays the one writer of its check. A separate job from the select job,
 * which stays read-only: this one needs `actions: write` to dispatch, and reads
 * the gate's check with `checks: read`. Best effort: the next sweep tries again.
 */
function emitSweepExplain(ctx: EmitContext): WorkflowJobFragment | undefined {
  const node = ctx.node;
  const gate = explainGateOf(node, ctx.nodes ?? []);
  if (!gate) return undefined;
  let gateCheck: string;
  try {
    gateCheck = parseEvaluateCheckName(gate);
  } catch {
    gateCheck = `gp-foundry/approval (${gate.id})`;
  }
  // The gate's check is App-owned under App auth (its runs are adopted by app),
  // GITHUB_TOKEN's otherwise. Unknown: any app's newest run of that name.
  const gateApp = resolveAuth(ctx.config).mode === "app" ? (botAppSlug(ctx.config) ?? "") : "github-actions";
  const select = preJobId(node);
  return {
    jobId: `${node.id}_explain`,
    name: `${node.id} sweep explain`,
    displayName: `${node.id} explain`,
    needs: [select],
    if: `\${{ needs.${select}.result == 'success' && needs.${select}.outputs.waiting != '' && needs.${select}.outputs.waiting != '[]' }}`,
    permissions: { checks: "read", actions: "write" },
    timeoutMinutes: 5,
    steps: [
      runStep({
        name: `Show on ${gate.id}'s check why each head is waiting`,
        env: {
          GH_TOKEN: "${{ github.token }}",
          WAITING: `\${{ needs.${select}.outputs.waiting }}`,
          GATE_WORKFLOW: `${gate.id}.yml`,
          GATE_CHECK: gateCheck,
          GATE_APP: gateApp,
          BASE_BRANCH: ctx.config.repo.base_branch,
        },
        run: [
          `# Only a changed reason starts a gate run: the check already saying it, or a`,
          `# result already on the head (the gate decides that), and nothing is sent.`,
          `# (A head held for a re-review gets no reason from the select job.)`,
          `ERR=$(mktemp)`,
          `CHECK_Q=$(jq -rn --arg n "$GATE_CHECK" '$n | @uri')`,
          `while IFS=$'\\t' read -r NUM SHA TITLE; do`,
          `  [ -n "$NUM" ] || continue`,
          `  CUR=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?check_name=$CHECK_Q&filter=all&per_page=100" --jq '`,
          `    [.check_runs[] | select(env.GATE_APP == "" or .app.slug == env.GATE_APP)] | sort_by(.id) | last`,
          `    | if . == null then "none\\t" else "\\(.status)\\t\\(.output.title // "")" end') || {`,
          `    echo "::warning::#$NUM: could not read $GATE_CHECK on $SHA — left for the next sweep"`,
          `    continue`,
          `  }`,
          `  STATE=\${CUR%%$'\\t'*}`,
          `  SHOWN=\${CUR#*$'\\t'}`,
          `  if [ "$STATE" = "completed" ]; then echo "#$NUM: $GATE_CHECK has a result on $SHA — the gate's to change"; continue; fi`,
          `  if [ "$SHOWN" = "$TITLE" ]; then echo "#$NUM: already shows: $TITLE"; continue; fi`,
          `  if gh api --method POST "repos/$GITHUB_REPOSITORY/actions/workflows/$GATE_WORKFLOW/dispatches" \\`,
          `      -f ref="$BASE_BRANCH" -f "inputs[pr]=$NUM" -f "inputs[reason]=$TITLE" -f "inputs[reason_sha]=$SHA" > /dev/null 2> "$ERR"; then`,
          `    echo "#$NUM: $TITLE"`,
          `  else`,
          `    echo "::warning::#$NUM: could not start $GATE_WORKFLOW ($(head -c 200 "$ERR" | tr '\\n\\r' '  ')) — the next sweep tries again"`,
          `  fi`,
          `done < <(jq -r '.[] | [.number, .sha, .title] | @tsv' <<< "$WAITING")`,
        ].join("\n"),
      }),
    ],
  };
}

/**
 * jq filter over a reviews array: the verdict reviews on head `env.SHA` by the
 * bot. A verdict is the LAST line of the review as a reader sees it — a
 * substring match would let a lane posting as the same bot decide a head just
 * by quoting the marker.
 *
 * "As a reader sees it" is load-bearing. The harness itself appends HTML
 * comments after the verdict line (the unchanged-diff stamp, the also-head
 * marker), and a model will leave trailing spaces or indent the line; a test on
 * the raw last line calls every one of those reviews "not a verdict", and a head
 * whose verdict goes unrecognized is swept again. So: HTML comments are removed,
 * each line is trimmed, blank lines are dropped — then the last line must start
 * with the marker. A quoted marker (`> **Verdict:**`) or one mid-body still does
 * not count. The merge gate applies the same rule (visibleBody in gate.ts).
 * The regexes are written to mean the same under Oniguruma (jq) and RE2 (gh's gojq).
 *
 * Shared by the select job ("decided") and the mark job ("the lane delivered").
 */
const BY_BOT_JQ = `(env.BOT_LOGIN == "" or .user.login == env.BOT_LOGIN)`;
// A re-review request (src/shared/rereview.ts): with env.SINCE set, a review
// from before the request was made does not count — neither as a verdict nor as
// the review an approver acts on. Unset or empty: every review counts.
const FRESH_JQ = `select((env.SINCE // "") == "" or (.submitted_at // "") > env.SINCE)`;
const VERDICT_REVIEWS_JQ = [
  `[ .[] | select(.commit_id == env.SHA)`,
  `  | select(${BY_BOT_JQ}) | ${FRESH_JQ}`,
  `  | select(${IS_VERDICT_JQ}) ] | length`,
];

/**
 * The select job's one read of a head's reviews, as "<decided> <reviewed>" per
 * page: verdict reviews by the bot on the head (as above), and the bot's
 * non-verdict reviews that cover the head — submitted on it, or marked
 * `also-head` for it by a guard that skipped it as an unchanged diff.
 */
const SELECT_REVIEWS_JQ = [
  `[ .[] | select(${BY_BOT_JQ}) | ${FRESH_JQ} | ${IS_VERDICT_JQ} as $verdict`,
  `  | { decided: (.commit_id == env.SHA and $verdict),`,
  `      reviewed: ((.commit_id == env.SHA or ((.body // "") | test(env.ALSO_HEAD_PATTERN + env.SHA + " -->"))) and ($verdict | not)) } ]`,
  `| [ (map(select(.decided)) | length), (map(select(.reviewed)) | length) ] | @tsv`,
];

/**
 * Counts this lane's reviews that cover $SHA: one it posted there (its posted
 * marker) or one marked as covering it, since any re-review request ($SINCE).
 * Reads env BOT_LOGIN, NODE, SHA, SINCE, POSTED_PREFIX and ALSO_HEAD_PREFIX.
 */
const LANE_REVIEWED_JQ = [
  `[ .[] | select(.user.login == env.BOT_LOGIN) | select((env.SINCE // "") == "" or (.submitted_at // "") > env.SINCE)`,
  `  | (.body // "") | select(contains(env.POSTED_PREFIX + env.NODE + ":" + env.SHA + " -->") or contains(env.ALSO_HEAD_PREFIX + env.SHA + " -->")) ] | length`,
];

// ── skip= guard ──────────────────────────────────────────────────────────────

/**
 * skip="unchanged-diff": the guard's check that a push left the diff as it was
 * when this lane last reviewed it. Appends to `lines` and fills `env`. Shared by
 * the per-node guard and the hybrid one — it is a lane behaviour, not scope.
 */
function unchangedDiffLines(
  ctx: EmitContext,
  env: Record<string, string>,
  lines: string[],
  // What to do once the covering review is marked: the guard skips the lane (and
  // exits); the bot pass's select job returns from its per-PR function instead.
  onCovered = `skip "the diff is unchanged since the last review"`,
): void {
  const node = ctx.node;
  env.MARKER_PREFIX = diffMarkerPrefix(node);
  env.ALSO_HEAD_PREFIX = alsoHeadMarkerPrefix(node);
  env.EVENT_ACTION = "${{ github.event.action }}";
  // The review is the bot's, so only the token that posted (and stamps) it can edit it.
  env.STAMP_TOKEN = tokenExpr(ctx);
  lines.push(
    `# unchanged-diff: hash the PR's merge-base diff and compare it with the hash`,
    `# stamped into this bot's last review. Blob ids and hunk positions are`,
    `# dropped first, so a rebase or a merge from the base branch that leaves the`,
    `# change itself untouched hashes the same. Only a push (synchronize) is`,
    `# ever skipped this way: a label, a ready-for-review or a re-request is`,
    `# someone asking for a review, and "nothing changed" is no answer to that.`,
    `BASE_SHA=$(jq -r '.base.sha // ""' <<< "$PR_JSON")`,
    `if [ -n "$HEAD_SHA" ] && [ -n "$BASE_SHA" ] \\`,
    `  && DIFF=$(gh api "repos/$GITHUB_REPOSITORY/compare/$BASE_SHA...$HEAD_SHA" -H "Accept: application/vnd.github.diff" 2>/dev/null) \\`,
    `  && [ -n "$DIFF" ]; then`,
    `  DIFF_HASH=$(printf '%s\\n' "$DIFF" \\`,
    `    | sed -E -e '/^index [0-9a-f]+\\.\\.[0-9a-f]+/d' -e 's/^@@ -[0-9,]+ \\+[0-9,]+ @@/@@/' \\`,
    `    | sha256sum | cut -d' ' -f1)`,
    `  LAST_REVIEW=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews" --paginate --jq '`,
    `    .[] | select(.user.login == env.BOT_LOGIN) | select((.body // "") | contains(env.MARKER_PREFIX))`,
    `    | "\\(.id) \\((.body // "") | split(env.MARKER_PREFIX) | last | .[0:64])"' 2>/dev/null | tail -n 1) || LAST_REVIEW=""`,
    `  LAST_ID=\${LAST_REVIEW%% *}; LAST=\${LAST_REVIEW#* }`,
    `  if [ "$EVENT_ACTION" = "synchronize" ] && [ -n "$LAST" ] && [ "$LAST" = "$DIFF_HASH" ]; then`,
    `    # That review covers this head too: say so in it, so a downstream lane can`,
    `    # tell "reviewed" from the other reasons this lane skips. One marker per`,
    `    # head, appended. Skip only once the marker is there: a sweep with`,
    `    # requires_review selects a head only on a review that covers it, so a`,
    `    # skip without the marker would leave the head unreviewed and never`,
    `    # selected. If the read or the edit fails, the lane runs again instead.`,
    `    MARK="$ALSO_HEAD_PREFIX$HEAD_SHA -->"`,
    `    MARKED=""`,
    `    if BODY=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews/$LAST_ID" --jq '.body // ""' 2>/dev/null); then`,
    `      case "$BODY" in`,
    `        *"$MARK"*) MARKED=1 ;;`,
    `        *) if GH_TOKEN="$STAMP_TOKEN" gh api --method PUT "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews/$LAST_ID" \\`,
    `             -f body="$(printf '%s\\n%s' "$BODY" "$MARK")" >/dev/null; then MARKED=1; fi ;;`,
    `      esac`,
    `    fi`,
    `    if [ -n "$MARKED" ]; then`,
    `      ${onCovered}`,
    `    fi`,
    `    echo "::notice::the diff is unchanged since review $LAST_ID, but it could not be marked as covering $HEAD_SHA — running the lane again"`,
    `  fi`,
    `else`,
    `  echo "::warning::could not hash the diff of PR #$PR — not skipping on unchanged-diff"`,
    `fi`,
  );
}

/**
 * The guard of a hybrid harness. Scope is not decided here in shell: the
 * pr-scope action runs the one shared rule against the live PR (and, for a lane
 * that writes, the agent-written test). What is left for the script is the one
 * thing that is a lane's own behaviour, the unchanged-diff skip.
 */
function emitHybridGuard(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const writing = isWritingPrLane(node);
  const unchangedDiff = !writing && skipOf(node).some((c) => c.kind === "unchanged-diff");
  const rollout = rolloutOf(ctx.config);
  const vendored = ctx.config.runtime?.mode === "vendored";

  const steps: StepSpec[] = [];
  if (vendored) {
    // A vendored action is a local path, so it has to be checked out — from the
    // BASE ref: the default for a pull_request event is the PR's own merge
    // commit, and the code deciding scope must not be the PR's to edit.
    steps.push({
      uses: "actions/checkout@v5",
      name: "Checkout the scope action (base ref)",
      with: {
        ref: "${{ github.event.pull_request.base.ref }}",
        "sparse-checkout": ".github/actions/pr-scope",
        "fetch-depth": 1,
        "persist-credentials": false,
      },
    });
  }
  steps.push({
    uses: ctx.actionRef("pr-scope"),
    id: "scope",
    name: writing ? "Is this a PR the pipeline wrote?" : "Is this PR in scope?",
    with: {
      number: PR_NUMBER,
      token: "${{ github.token }}",
      ...(rollout && Object.keys(rollout).length ? { rollout: JSON.stringify(rollout) } : {}),
      ...(ctx.config.identity?.bot_login ? { "bot-login": ctx.config.identity.bot_login } : {}),
      // For a hint only: an agent-named branch turned away usually means bot_login is wrong.
      ...(ctx.config.repo?.branch_prefix ? { "branch-prefix": ctx.config.repo.branch_prefix } : {}),
      ...(writing ? { "require-agent-written": "true" } : {}),
    },
  });

  const base = {
    jobId: preJobId(node),
    name: `${node.id} guard`,
    displayName: `${node.id} guard`,
    timeoutMinutes: 5,
  };
  if (!unchangedDiff) {
    return {
      ...base,
      permissions: { contents: "read", "pull-requests": "read" },
      outputs: {
        run: "${{ steps.scope.outputs.run }}",
        reason: "${{ steps.scope.outputs.reason }}",
        head_sha: "",
        diff_hash: "",
        started_at: "",
      },
      steps,
    };
  }

  const env: Record<string, string> = {
    GH_TOKEN: "${{ github.token }}",
    PR: PR_NUMBER,
    NODE: node.id,
    BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
    SCOPE_RUN: "${{ steps.scope.outputs.run }}",
    SCOPE_REASON: "${{ steps.scope.outputs.reason }}",
  };
  const lines = [
    `RUN=true; REASON=""; HEAD_SHA=""; DIFF_HASH=""`,
    `# The lane's stamp step edits only a review submitted after this moment (its own).`,
    `STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)`,
    `finish() {`,
    `  { echo "run=$RUN"; echo "reason=$REASON"; echo "head_sha=$HEAD_SHA"; echo "diff_hash=$DIFF_HASH"; echo "started_at=$STARTED_AT"; } >> "$GITHUB_OUTPUT"`,
    `  if [ "$RUN" = "true" ]; then echo "Running $NODE."; else echo "::notice::Skipping $NODE: $REASON"; fi`,
    `  exit 0`,
    `}`,
    `skip() { RUN=false; REASON="$1"; finish; }`,
    ``,
    `# Scope was decided by the step above, by the rule every lane and the gate share.`,
    `if [ "$SCOPE_RUN" != "true" ]; then skip "$SCOPE_REASON"; fi`,
    ``,
    `# From here on only the unchanged-diff skip, which fails OPEN: a lane that runs`,
    `# once too often costs a run, one wrongly skipped costs a review nobody misses.`,
    `PR_JSON=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR" 2>/dev/null) || PR_JSON=""`,
    `if [ -z "$PR_JSON" ]; then`,
    `  echo "::warning::could not read PR #$PR — not skipping on unchanged-diff"`,
    `  finish`,
    `fi`,
    `HEAD_SHA=$(jq -r '.head.sha // ""' <<< "$PR_JSON")`,
    ``,
  ];
  unchangedDiffLines(ctx, env, lines);
  lines.push(``, `finish`);
  // The App token is only for marking the covering review, which only happens for
  // a PR in scope. Mint it only then: an event the scope check turns away — a
  // Dependabot PR, whose runs get no access to the repo's secrets — must not fail
  // here, before the decision step can record why the lane is skipped. (The
  // decision exits on the scope result before it reads a diff or the token.) An
  // in-scope PR whose mint fails still fails the job, visibly.
  const app = appTokenStep(ctx, { "pull-requests": "write" });
  const writesWithGithubToken = tokenExpr(ctx) === "${{ github.token }}";
  if (app) steps.push({ ...app, if: "${{ steps.scope.outputs.run == 'true' }}" });
  steps.push(runStep({ id: "decide", name: "Decide whether to run", env, run: lines.join("\n") }));
  return {
    ...base,
    permissions: { contents: "read", "pull-requests": writesWithGithubToken ? "write" : "read" },
    outputs: {
      run: "${{ steps.decide.outputs.run }}",
      reason: "${{ steps.decide.outputs.reason }}",
      head_sha: "${{ steps.decide.outputs.head_sha }}",
      diff_hash: "${{ steps.decide.outputs.diff_hash }}",
      started_at: "${{ steps.decide.outputs.started_at }}",
    },
    steps,
  };
}

function emitSkipGuard(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const conds = skipOf(node);
  const authors = authorsOf(node, ctx.config);
  const optIn = optInLabelOf(node, ctx.config);
  const env: Record<string, string> = {
    GH_TOKEN: "${{ github.token }}",
    PR: PR_NUMBER,
    NODE: node.id,
    BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
  };
  if (authors) env.AUTHORS = authors.join(",");
  if (optIn) env.OPT_IN_LABEL = optIn;
  const lines = [
    `# Decide whether this lane should run for the PR. The skip= reads fail OPEN:`,
    `# a lane that runs once too often costs a run, one that is wrongly skipped`,
    `# costs a review nobody knows is missing. The author allowlist is the one`,
    `# exception and fails CLOSED — it says whose PRs the lane may touch at all.`,
    `RUN=true; REASON=""; HEAD_SHA=""; DIFF_HASH=""`,
    `# The lane's stamp step edits only a review submitted after this moment (its own).`,
    `STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)`,
    `finish() {`,
    `  { echo "run=$RUN"; echo "reason=$REASON"; echo "head_sha=$HEAD_SHA"; echo "diff_hash=$DIFF_HASH"; echo "started_at=$STARTED_AT"; } >> "$GITHUB_OUTPUT"`,
    `  if [ "$RUN" = "true" ]; then echo "Running $NODE."; else echo "::notice::Skipping $NODE: $REASON"; fi`,
    `  exit 0`,
    `}`,
    `skip() { RUN=false; REASON="$1"; finish; }`,
    ``,
    `# Live PR state, not the event payload: the run may have queued for a while.`,
    `PR_JSON=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR" 2>/dev/null) || PR_JSON=""`,
    `if [ -z "$PR_JSON" ]; then`,
    ...(authors
      ? [`  skip "could not read PR #$PR to verify its author"`]
      : [`  echo "::warning::could not read PR #$PR — not skipping"`, `  finish`]),
    `fi`,
    `HEAD_SHA=$(jq -r '.head.sha // ""' <<< "$PR_JSON")`,
  ];
  if (authors) {
    const authorTest = `((.user.login // "" | ascii_downcase) as $a | env.AUTHORS | split(",") | index($a))`;
    lines.push(
      ``,
      `# authors: only these logins' PRs (case-insensitive)${optIn ? ", or a PR carrying the opt-in label" : ""}.`,
      `# The job-level \`if:\` already turned everyone else away from the event`,
      `# payload; this is the same test against the PR as it is now, and anything`,
      `# but a match skips.`,
      ...(optIn
        ? [
            `if ! jq -e '${authorTest} or any(.labels[]?; .name == env.OPT_IN_LABEL)' <<< "$PR_JSON" >/dev/null; then`,
            `  skip "the author $(jq -r '.user.login // "?"' <<< "$PR_JSON") is not in the allowlist and no $OPT_IN_LABEL label"`,
          ]
        : [
            `if ! jq -e '${authorTest}' <<< "$PR_JSON" >/dev/null; then`,
            `  skip "the author $(jq -r '.user.login // "?"' <<< "$PR_JSON") is not in the allowlist"`,
          ]),
      `fi`,
    );
  }

  let labelIndex = 0;
  for (const c of conds) {
    lines.push(``);
    if (c.kind === "draft") {
      lines.push(
        `# draft`,
        `if [ "$(jq -r '.draft' <<< "$PR_JSON")" = "true" ]; then skip "the PR is a draft"; fi`,
      );
    } else if (c.kind === "bot-author") {
      lines.push(
        `# bot-author: a PR opened by a bot (dependabot, renovate, …). The harness's`,
        `# own bot is exempt — its PRs are the ones this lane exists to review.`,
        `AUTHOR=$(jq -r '.user.login // ""' <<< "$PR_JSON")`,
        `AUTHOR_TYPE=$(jq -r '.user.type // ""' <<< "$PR_JSON")`,
        `if [ "$AUTHOR" != "$BOT_LOGIN" ]; then`,
        `  case "$AUTHOR_TYPE:$AUTHOR" in`,
        `    Bot:*|*"[bot]") skip "authored by the bot $AUTHOR" ;;`,
        `  esac`,
        `fi`,
      );
    } else if (c.kind === "label") {
      labelIndex += 1;
      const name = `SKIP_LABEL_${labelIndex}`;
      // Semantic key -> the repo's actual label, like every other label guard.
      env[name] = ctx.config.labels?.[c.label] ?? c.label;
      lines.push(
        `# label:${c.label}`,
        `if jq -e --arg l "$${name}" 'any(.labels[]?; .name == $l)' <<< "$PR_JSON" >/dev/null; then`,
        `  skip "the PR carries the label $${name}"`,
        `fi`,
      );
    } else {
      unchangedDiffLines(ctx, env, lines);
    }
  }
  lines.push(``, `finish`);

  // unchanged-diff edits the bot's review (the also-head marker) with the stamp
  // step's token: an App token is minted for it, scoped to pull requests; with
  // github-token auth that token is GITHUB_TOKEN, so the job needs the write.
  const marks = conds.some((c) => c.kind === "unchanged-diff");
  const app = marks ? appTokenStep(ctx, { "pull-requests": "write" }) : undefined;
  const writesWithGithubToken = marks && tokenExpr(ctx) === "${{ github.token }}";
  return {
    jobId: preJobId(node),
    name: `${node.id} skip guard`,
    displayName: `${node.id} guard`,
    permissions: { contents: "read", "pull-requests": writesWithGithubToken ? "write" : "read" },
    timeoutMinutes: 5,
    outputs: {
      run: "${{ steps.decide.outputs.run }}",
      reason: "${{ steps.decide.outputs.reason }}",
      head_sha: "${{ steps.decide.outputs.head_sha }}",
      diff_hash: "${{ steps.decide.outputs.diff_hash }}",
      started_at: "${{ steps.decide.outputs.started_at }}",
    },
    steps: [...(app ? [app] : []), runStep({ id: "decide", name: "Decide whether to run", env, run: lines.join("\n") })],
  };
}

// ── select="sweep" selector ──────────────────────────────────────────────────

function emitSweepSelect(ctx: EmitContext): WorkflowJobFragment {
  const quiet = quietVerdictsOf(ctx.node, ctx.config);
  const node = ctx.node;
  const authors = authorsOf(node, ctx.config);
  const optIn = optInLabelOf(node, ctx.config);
  const authorTest = `((.user.login // "" | ascii_downcase) as $a | env.AUTHORS | split(",") | index($a))`;
  // skip= on a sweep: the same exclusions the event-driven guard applies.
  // draft is implicit (drafts are never selected) and validate() rejects unchanged-diff.
  const conds = skipOf(node);
  const skipBots = conds.some((c) => c.kind === "bot-author");
  const skipLabels: Record<string, string> = {};
  for (const c of conds) {
    if (c.kind !== "label") continue;
    // Semantic key -> the repo's actual label, like every other label guard.
    skipLabels[`SKIP_LABEL_${Object.keys(skipLabels).length + 1}`] = ctx.config.labels?.[c.label] ?? c.label;
  }
  // Listing the candidates. The API has a bad minute now and then (a truncated
  // page is "unexpected end of JSON input"); one retry, and after that a quiet
  // tick: nothing else in the sweep has run, so there is nothing to be red about.
  const LIST_FALLBACK = [
    `LIST=$(list_prs) || { sleep "\${LIST_RETRY_SECONDS:-5}"; LIST=$(list_prs); } || {`,
    `  echo "::notice::could not list open pull requests this tick — nothing selected; the next sweep tries again"`,
    `  { echo "prs=[]"; echo "count=0"; } >> "$GITHUB_OUTPUT"`,
    `  exit 0`,
    `}`,
  ];
  const hybrid = isHybrid(ctx.config);
  // rollout.bot_authors: a bot's PR carries its update's level and versions
  // (pr-scope's `bump` and `updates`) through the list and into its matrix entry, as context for the agent. With
  // no bot authors the script is as it was.
  const bump = rolloutOf(ctx.config)?.botAuthors?.length
    ? {
        column: ` \\(.bump // "-") \\(.updates // "-")`,
        field: " BUMP UPDATES",
        arg: ` --arg bump "$BUMP" --arg updates "$UPDATES"`,
        entry: ` + (if $bump == "-" then {} else {bump: $bump} end) + (if $updates == "-" then {} else {updates: $updates} end)`,
      }
    : { column: "", field: "", arg: "", entry: "" };
  // Some node's dispatch= names this sweep: a run may be started for one PR.
  // An event starts this sweep for the event's PR (#66): the same single-PR path.
  const byEvent = sweepStartEventsOf(node, ctx.inEdges).length > 0;
  const only = byEvent || dispatchedSweepsOf(ctx.nodes ?? []).some((s) => s.id === node.id);
  // The PR a run is for: the event's, else the dispatch input.
  const onlyPr = byEvent ? "${{ github.event.pull_request.number || inputs.pr }}" : "${{ inputs.pr }}";
  // explain_on= (#52): each head left waiting carries the reason, for the gate's check.
  const explain = explainGateOf(node, ctx.nodes ?? []) !== undefined;
  const w = (title: string) => (explain ? `wait_for "${title}"; ` : "");
  // The jobs of the lanes whose dispatch= names this sweep: each is named after its node.
  const dispatcherJobs = only ? (ctx.nodes ?? []).filter((n) => !isSweep(n) && dispatchRaw(n).includes(node.id)).map((n) => n.id) : [];
  // The checks a merge gate publishes. One left in progress on a head (a withdrawn
  // result waits for a verdict) is waiting on THIS sweep: counted as running, it
  // would hold the head back from the verdict it waits for.
  const gateChecks = (ctx.nodes ?? []).filter((n) => n.type === "merge-gate" && publishesCheck(n)).flatMap((n) => {
    try {
      return [parseEvaluateCheckName(n)];
    } catch {
      return []; // malformed: validate() reports it
    }
  });
  // In a run an event started, the sweep's own jobs are check runs on the PR's
  // head (a pull_request run's are; a scheduled or dispatched run's are not).
  // They are neither CI still running nor CI having registered.
  const runs = byEvent
    ? `[.check_runs[] | select((.name // "") as $n | (((env.OWN_JOBS // "") | split("\\n") | index($n)) or ($n | startswith(env.JOB_PREFIX))) | not)]`
    : `.check_runs`;
  // wait_for= (#66): the named checks decide readiness, not every check on the head.
  const waitFor = waitForOf(node);
  const listing: string[] = hybrid
    ? [
        `# The candidates were listed and scoped by the step above: the rollout rule`,
        `# every lane and the gate share, not a copy of it here.`,
        `if [ "$SCOPE_LISTED" != "true" ]; then`,
        `  echo "::notice::could not list open pull requests this tick — nothing selected; the next sweep tries again"`,
        `  { echo "prs=[]"; echo "count=0"; } >> "$GITHUB_OUTPUT"`,
        `  exit 0`,
        `fi`,
        `LIST=$(jq -r '.[] | "\\(.number) \\(.sha) \\(.requested) \\(.quiet) \\(.base) \\(.since // "-")${bump.column}"' <<< "$SCOPED")`,
      ]
    : [
        `list_prs() {`,
        `  gh api "repos/$GITHUB_REPOSITORY/pulls?state=open&sort=created&direction=asc&per_page=100" --paginate --jq '`,
        `  .[] | select(.draft | not)`,
        `  | select(.head.ref | startswith(env.PREFIX))`,
        ...(authors
          ? [
              optIn
                ? `  | select(${authorTest} or ((.labels // []) | any(.name == env.OPT_IN_LABEL)))`
                : `  | select(${authorTest})`,
            ]
          : []),
        ...(skipBots
          ? [`  | select((.user.login // "") == env.BOT_LOGIN or (((.user.type // "") != "Bot") and ((.user.login // "") | endswith("[bot]") | not)))`]
          : []),
        ...Object.keys(skipLabels).map((k) => `  | select((.labels // []) | any(.name == env.${k}) | not)`),
        `  | "\\(.number) \\(.head.sha) \\((.requested_reviewers | length) + (.requested_teams | length)) \\(now - (.updated_at | fromdateiso8601) | floor) \\(.base.ref)"'`,
        `}`,
        ...LIST_FALLBACK,
      ];
  const scopeSteps: StepSpec[] = hybrid
    ? scopeListSteps(ctx, {
        // A sweep that acts only on reviewed heads looks only at PRs the bot
        // has reviewed: one search, instead of reading every open PR's head.
        ...(sweepRequiresReview(node) && ctx.config.identity?.bot_login ? { "reviewed-by": ctx.config.identity.bot_login } : {}),
        ...(rereviewLabelOf(ctx.config) ? { "rereview-label": rereviewLabelOf(ctx.config)! } : {}),
        // Started for one PR: read that PR, not the search (whose index lags a
        // review that has only just been posted).
        ...(only ? { only: onlyPr } : {}),
      }, byEvent)
    : [];
  const run = [
    `# Pick the PR heads that are ready for a decision. Selection is a pure`,
    `# function of repo state — no agent, no randomness — and every read fails`,
    `# CLOSED: a head whose state cannot be read is left for the next sweep.`,
    `#`,
    hybrid
      ? `#   candidate   open and in scope by the rollout (decided by the step above)`
      : `#   candidate   open, not a draft, on a harness branch${authors ? ", by an allowlisted author" : ""}${optIn ? " or labelled $OPT_IN_LABEL" : ""}`,
    ...(skipBots || Object.keys(skipLabels).length
      ? [`#   not skipped ${[skipBots ? "not opened by a bot (the harness's own is exempt)" : "", Object.keys(skipLabels).length ? "no skip= label" : ""].filter(Boolean).join(", ")}`]
      : []),
    ...(sweepHoldsOnReviewRequests(node)
      ? [`#   reviews in  no review is still being waited on (no pending review request)`]
      : []),
    ...(waitFor.length
      ? [
          `#   checks in   each check named by wait_for= has reported on the head, or has`,
          `#               not appeared within its grace; the rest of CI is the gate's`,
        ]
      : [
          `#   checks in   every check-run on the head is completed (the gate's own result`,
          `#               aside: it waits on this lane's verdict), no commit status`,
          `#               pending — and at least one check-run exists, unless the PR has`,
          `#               been quiet for $SETTLE_SECONDS s (a repo with no CI still gets swept)`,
        ]),
    `#   undecided   no verdict review on this exact head yet, and no earlier`,
    `#               sweep has marked it delivered (the swept check)`,
    ...(sweepRequiresReview(node)
      ? [`#   reviewed    a non-verdict review by the bot covers the head (on it, or marked also-head)`]
      : []),
    `#   not spent   fewer than $MAX_FAILURES failed lane runs on this head, and fewer`,
    `#               than $MAX_IDLE runs that succeeded without leaving a verdict`,
    ...listing,
    ...(only
      ? [
          `# Started for one PR (${byEvent ? "an event on it, or a dispatch" : "an upstream lane's dispatch"}): that PR alone, under the`,
          `# same rules. A scheduled run (no pr) walks every candidate.`,
          `ONLY_PR="\${ONLY_PR//[[:space:]]/}"`,
          `if [ -n "$ONLY_PR" ]; then`,
          `  case "$ONLY_PR" in *[!0-9]*) echo "::error::the pr input must be a PR number, got '$ONLY_PR'"; exit 1 ;; esac`,
          `  ONLY_PR=$((10#$ONLY_PR))`,
          `  LIST=$(awk -v n="$ONLY_PR" '$1 == n' <<< "$LIST")`,
          `  [ -n "$LIST" ] || echo "#$ONLY_PR: not a candidate (closed, a draft, or out of scope)"`,
          `fi`,
        ]
      : []),
    ...(only
      ? [
          `# A run started for one PR and the scheduled sweep can overlap. A head whose`,
          `# lane job in ANOTHER run of this workflow has not finished is being decided`,
          `# there: left alone, so it is not decided twice (twice the agent, twice the`,
          `# idle or failure count). Unreadable: nothing is left out, as before.`,
          `INFLIGHT=""`,
          ...(byEvent
            ? [
                `# Not in a run an event started: the PR's head has only just moved, so what`,
                `# another run is deciding is a head the PR no longer has (and the run this`,
                `# one supersedes may not have finished being cancelled).`,
              ]
            : []),
          `if ${byEvent ? `[ -z "\${EVENT_PR:-}" ] && ` : ""}RUNS=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/$WORKFLOW_FILE/runs?status=in_progress&per_page=50" --jq '.workflow_runs[] | select((.id | tostring) != env.GITHUB_RUN_ID) | .id' 2>/dev/null); then`,
          `  for RID in $RUNS; do`,
          `    INFLIGHT+=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RID/jobs?per_page=100" --jq '.jobs[] | select(.status != "completed") | .name' 2>/dev/null || true)$'\\n'`,
          `  done`,
          `fi`,
        ]
      : []),
    `SELECTED='[]'`,
    ...(explain
      ? [
          `# explain_on: why each head is not being decided (or that it is), for the`,
          `# gate's check while the head has no verdict. A head whose state could not be`,
          `# read, or that is already decided, gets none.`,
          `WAITING='[]'`,
          `# None while a re-review is requested (SINCE): the gate holds the check for that`,
          `# itself. A title is at most $WAITING_TITLE_MAX characters, as the gate writes it.`,
          `wait_for() {`,
          `  [ -z "\${SINCE:-}" ] || return 0`,
          `  WAITING=$(jq -c --argjson n "$NUM" --arg s "$SHA" --arg t "\${1:0:$WAITING_TITLE_MAX}" '. + [{number: $n, sha: $s, title: $t}]' <<< "$WAITING")`,
          `}`,
        ]
      : []),
    `while read -r NUM SHA REQUESTED QUIET BASE SINCE${bump.field}; do`,
    `  [ -n "$NUM" ] || continue`,
    `  # SINCE: when a re-review was requested on this PR ("-": none). Records from`,
    `  # before it — verdicts, reviews, the sweep's own check-runs — do not count.`,
    `  [ "\${SINCE:-}" = "-" ] && SINCE=""`,
    `  export SINCE="\${SINCE:-}"`,
    ...(only
      ? [`  if grep -qxF "$JOB_PREFIX$NUM" <<< "$INFLIGHT"; then echo "#$NUM: being decided by another run of this sweep right now"; continue; fi`]
      : []),
    ...(sweepHoldsOnReviewRequests(node)
      ? [`  if [ "$REQUESTED" != "0" ]; then ${w("Waiting: $REQUESTED review request(s) outstanding")}echo "#$NUM: $REQUESTED review request(s) outstanding"; continue; fi`]
      : []),
    `  # One read of the head's check-runs answers four questions: how many exist,`,
    `  # how many are still running, has the lane already run here, how often has it failed.`,
    `  # filter=all: the default (latest) keeps only the newest run per check name, which`,
    `  # hides all but one sweep-failed record and lets a newer skipped run of a job mask`,
    `  # an older one still in progress.`,
    `  CHECKS=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?per_page=100&filter=all" --paginate --jq '`,
    explain
      ? // The gate's own check is not CI registering: explain_on= puts it on a head before CI may have.
        `    ${runs} | [ ([.[] | select(.name as $n | (env.GATE_CHECKS // "") | split("\\n") | index($n) | not)] | length),`
      : `    ${runs} | [ length,`,
    only
      ? // In a run a lane dispatched for this PR, that lane's own job is still finishing on the head.
        `      ([.[] | select(.status != "completed" and (.name as $n | (env.GATE_CHECKS // "") | split("\\n") | index($n) | not) and (.name as $n | (env.ONLY_PR // "") != "" and ((env.DISPATCHER_JOBS // "") | split("\\n") | index($n)) | not))] | length),`
      : `      ([.[] | select(.status != "completed" and (.name as $n | (env.GATE_CHECKS // "") | split("\\n") | index($n) | not))] | length),`,
    `      ([.[] | select(.name == env.SWEPT_CHECK and .app.slug == env.MARK_APP and ((env.SINCE // "") == "" or (.started_at // "") > env.SINCE))] | length),`,
    `      ([.[] | select(.name == env.FAILED_CHECK and .app.slug == env.MARK_APP and ((env.SINCE // "") == "" or (.started_at // "") > env.SINCE))] | length),`,
    `      ([.[] | select(.name == env.IDLE_CHECK and .app.slug == env.MARK_APP and ((env.SINCE // "") == "" or (.started_at // "") > env.SINCE))] | length)${quiet ? "," : " ] | @tsv' \\"}`,
    ...(quiet
      ? [
          `      ([.[] | select(${QUIET_CHECK_JQ})] | length) ] | @tsv' \\`,
          `    | awk '{t+=$1; r+=$2; s+=$3; f+=$4; i+=$5; q+=$6} END {print t+0, r+0, s+0, f+0, i+0, q+0}') || { echo "#$NUM: could not read check-runs"; continue; }`,
          `  # (QUIET_VERDICTS, not QUIET: that is the seconds since the PR changed.)`,
          `  read -r TOTAL RUNNING SWEPT FAILURES IDLE QUIET_VERDICTS <<< "$CHECKS"`,
          `  # quiet_verdicts: a verdict delivered as a check run by the harness App decides the head too.`,
          `  if [ "$QUIET_VERDICTS" != "0" ]; then echo "#$NUM: already decided at $SHA (a quiet verdict)"; continue; fi`,
        ]
      : [
          `    | awk '{t+=$1; r+=$2; s+=$3; f+=$4; i+=$5} END {print t+0, r+0, s+0, f+0, i+0}') || { echo "#$NUM: could not read check-runs"; continue; }`,
          `  read -r TOTAL RUNNING SWEPT FAILURES IDLE <<< "$CHECKS"`,
        ]),
    // wait_for=: the named checks were waited for above; the rest of CI is not this lane's.
    ...(waitFor.length
      ? []
      : [
          `  if [ "$RUNNING" != "0" ]; then ${w(WAITING_ON_CI)}echo "#$NUM: $RUNNING check-run(s) still running"; continue; fi`,
          `  if [ "$TOTAL" = "0" ] && [ "$QUIET" -lt "$SETTLE_SECONDS" ]; then`,
          ...(explain ? [`    ${w("Waiting: CI has not started on this head")}`] : []),
          `    echo "#$NUM: no check-run on $SHA yet and the PR changed \${QUIET}s ago — waiting for CI to register"`,
          `    continue`,
          `  fi`,
        ]),
    `  # The lane's own record that it ran here and delivered a verdict (the mark`,
    `  # job publishes it only then). Normally redundant with the verdict test below;`,
    `  # it still holds if the verdict review's body is later edited.`,
    `  if [ "$SWEPT" != "0" ]; then echo "#$NUM: already swept at $SHA"; continue; fi`,
    `  # …and a lane that keeps FAILING on a head is not retried forever either.`,
    `  if [ "$FAILURES" -ge "$MAX_FAILURES" ]; then ${w(`Waiting: ${node.id} gave up after $FAILURES failed runs — push to retry`)}echo "#$NUM: gave up on $SHA after $FAILURES failed runs"; continue; fi`,
    `  # …nor is one that keeps succeeding without ever leaving a verdict.`,
    `  if [ "$IDLE" -ge "$MAX_IDLE" ]; then ${w(`Waiting: ${node.id} gave up after $IDLE runs without a verdict — push to retry`)}echo "#$NUM: gave up on $SHA after $IDLE runs that posted no verdict"; continue; fi`,
    ...(waitFor.length
      ? []
      : [
          `  STATUS=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/status" --jq '`,
          `    if .total_count == 0 then "none" else .state end') || { echo "#$NUM: could not read commit status"; continue; }`,
          `  if [ "$STATUS" = "pending" ]; then ${w("Waiting: a commit status is pending")}echo "#$NUM: a commit status is pending"; continue; fi`,
        ]),
    `  REVIEWS=$(SHA="$SHA" gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews?per_page=100" --paginate --jq '`,
    ...SELECT_REVIEWS_JQ.map((l) => `    ${l}`),
    `  ' | awk '{d+=$1; r+=$2} END {print d+0, r+0}') || { echo "#$NUM: could not read reviews"; continue; }`,
    `  read -r DECIDED REVIEWED <<< "$REVIEWS"`,
    `  if [ "$DECIDED" != "0" ]; then echo "#$NUM: already decided at $SHA"; continue; fi`,
    `  # requires_review: the lane acts on an upstream review, so a head no review covers is still waiting.`,
    `  if [ "$REQUIRES_REVIEW" = "true" ] && [ "$REVIEWED" = "0" ]; then ${w("Waiting: the upstream review of this head")}echo "#$NUM: no review by $BOT_LOGIN covers $SHA yet"; continue; fi`,
    ...(waitFor.length
      ? [
          `  # wait_for: the head is ready once each named check has reported — its newest`,
          `  # run on the head is completed — or has not appeared within its grace (seconds`,
          `  # since the PR last changed). Whatever else CI is doing is the gate's to wait`,
          `  # for. A run for one PR waits here, up to $WAIT_SECONDS s, so the verdict`,
          `  # follows the check; a scheduled sweep moves on to the next head. It comes`,
          `  # last, after every test that needs no waiting: a head already decided, given`,
          `  # up on, or missing its upstream review is passed over without a wait.`,
          `  WAITED=""`,
          `  while :; do`,
          `    NAMED=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?per_page=100" --paginate --jq '`,
          `      .check_runs[] | select((.name // "") as $n | ((.app.slug // "") | ascii_downcase) as $a | env.WAIT_FOR | split("\\n")`,
          `        | any(.[]; (. / " ") as $w | ($w[2:] | join(" ")) == $n and ($w[1] == "-" or $w[1] == $a)))`,
          `      | [.status, .name] | @tsv') || { echo "#$NUM: could not read check-runs"; continue 2; }`,
          `    PENDING=$(NAMED="$NAMED" awk -v age="$((QUIET + SECONDS))" '`,
          `      BEGIN {`,
          `        n = split(ENVIRON["NAMED"], rows, "\\n")`,
          `        for (i = 1; i <= n; i++) {`,
          `          t = index(rows[i], "\\t"); if (!t) continue`,
          `          name = substr(rows[i], t + 1); seen[name] = 1`,
          `          if (substr(rows[i], 1, t - 1) != "completed") running[name] = 1`,
          `        }`,
          `      }`,
          `      {`,
          `        grace = $1; name = substr($0, length($1) + length($2) + 3)`,
          `        if (name in running) { print name " is still running"; exit }`,
          `        if (!(name in seen) && age < grace + 0) { print name " has not reported yet"; exit }`,
          `      }' <<< "$WAIT_FOR")`,
          `    [ -n "$PENDING" ] || break`,
          `    if [ -z "\${ONLY_PR:-}" ] || [ "$SECONDS" -ge "$WAIT_SECONDS" ]; then`,
          `      ${w("Waiting: $PENDING")}echo "#$NUM: $PENDING"`,
          `      continue 2`,
          `    fi`,
          `    WAITED=1`,
          `    sleep "$WAIT_POLL_SECONDS"`,
          `  done`,
          `  # After a wait the PR may not be what was listed: the head it was listed with`,
          `  # must still be its head, and it must still be open and not a draft.`,
          `  if [ -n "$WAITED" ]; then`,
          `    NOW=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM" --jq '"\\(.state) \\(.draft) \\(.head.sha)"') || { echo "#$NUM: could not re-read the pull request after waiting"; continue; }`,
          `    if [ "$NOW" != "open false $SHA" ]; then echo "#$NUM: changed while waiting (now: $NOW) — not selected; its new head is its own run's"; continue; fi`,
          `  fi`,
        ]
      : []),
    ...(explain ? [`  ${w(`${node.id} is deciding`)}`] : []),
    `  echo "#$NUM: selected at $SHA"`,
    `  SELECTED=$(jq -c --argjson n "$NUM" --arg s "$SHA" --arg b "$BASE" --arg since "$SINCE"${bump.arg} '. + [{number: $n, sha: $s, base: $b} + (if $since == "" then {} else {since: $since} end)${bump.entry}]' <<< "$SELECTED")`,
    `  if [ "$(jq 'length' <<< "$SELECTED")" -ge "$LIMIT" ]; then`,
    `    echo "limit of $LIMIT reached — the rest wait for the next sweep"`,
    `    break`,
    `  fi`,
    `done <<< "$LIST"`,
    `{ echo "prs=$SELECTED"; echo "count=$(jq 'length' <<< "$SELECTED")"; } >> "$GITHUB_OUTPUT"`,
    ...(explain ? [`echo "waiting=$WAITING" >> "$GITHUB_OUTPUT"`] : []),
  ].join("\n");

  return {
    jobId: preJobId(node),
    name: `${node.id} sweep select`,
    displayName: `${node.id} select`,
    // actions: read — a dispatched sweep reads which heads its other runs are deciding.
    permissions: { contents: "read", "pull-requests": "read", checks: "read", statuses: "read", ...(only ? { actions: "read" as const } : {}) },
    // wait_for=: a run for one PR may wait in this job for the named checks.
    timeoutMinutes: waitFor.length && only ? 10 + Math.ceil(WAIT_FOR_SECONDS / 60) : 10,
    outputs: {
      prs: "${{ steps.select.outputs.prs }}",
      count: "${{ steps.select.outputs.count }}",
      ...(explain ? { waiting: "${{ steps.select.outputs.waiting }}" } : {}),
    },
    steps: [
      ...scopeSteps,
      runStep({
        id: "select",
        name: "Select pull requests ready for a decision",
        env: {
          GH_TOKEN: "${{ github.token }}",
          ...(hybrid
            ? { SCOPED: "${{ steps.scope.outputs.prs }}", SCOPE_LISTED: "${{ steps.scope.outputs.listed }}" }
            : {}),
          PREFIX: ctx.config.repo.branch_prefix,
          BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
          VERDICT_LINES: verdictLinesOf(ctx.config),
          REQUIRES_REVIEW: String(sweepRequiresReview(node)),
          ALSO_HEAD_PATTERN: ALSO_HEAD_ANY_NODE_PATTERN,
          SWEPT_CHECK: sweptCheckName(node),
          FAILED_CHECK: sweepFailedCheckName(node),
          IDLE_CHECK: sweepIdleCheckName(node),
          MAX_IDLE: String(SWEEP_MAX_IDLE),
          MARK_APP,
          LIMIT: String(SWEEP_LIMIT),
          MAX_FAILURES: String(SWEEP_MAX_FAILURES),
          SETTLE_SECONDS: String(SWEEP_SETTLE_SECONDS),
          ...(gateChecks.length ? { GATE_CHECKS: gateChecks.join("\n") } : {}),
          ...(waitFor.length
            ? {
                // One "<grace seconds> <app slug, or - for any> <check name>" per line.
                WAIT_FOR: waitFor.map((c) => `${c.graceSeconds} ${c.app ?? "-"} ${c.name}`).join("\n"),
                WAIT_SECONDS: String(WAIT_FOR_SECONDS),
                WAIT_POLL_SECONDS: "15",
              }
            : {}),
          ...(only
            ? {
                ONLY_PR: onlyPr,
                ...(byEvent ? { EVENT_PR: "${{ github.event.pull_request.number }}", OWN_JOBS: sweepOwnJobNames(node).join("\n") } : {}),
                WORKFLOW_FILE: `${node.id}.yml`,
                JOB_PREFIX: sweepJobNamePrefix(node),
                ...(dispatcherJobs.length ? { DISPATCHER_JOBS: dispatcherJobs.join("\n") } : {}),
              }
            : {}),
          ...(explain ? { WAITING_TITLE_MAX: String(WAITING_TITLE_MAX) } : {}),
          ...(quiet ? { VERDICT_CHECK: quiet.check, BOT_APP: quiet.app } : {}),
          ...(authors ? { AUTHORS: authors.join(",") } : {}),
          ...(optIn ? { OPT_IN_LABEL: optIn } : {}),
          ...skipLabels,
        },
        run,
      }),
    ],
  };
}

// ── select="sweep" marker ────────────────────────────────────────────────────

/**
 * `<node>_mark`: publish the swept check on every head whose lane job succeeded.
 *
 * A separate job, not a step in the lane: the Checks API needs GITHUB_TOKEN with
 * `checks: write`, and no job that runs an agent may hold that scope — it is what
 * the human-gate's approval check is written with, and the merge gate trusts a
 * check by the app that wrote it. This job runs no agent and reads no untrusted
 * input; it asks the Actions API which of this run's lane jobs concluded
 * `success`, and marks those whose head now carries the bot's verdict review.
 * A lane that succeeded without posting a verdict had nothing to decide yet
 * (the agent cannot fail its job on purpose), so that head is left unmarked
 * and uncounted — a holding state. A failed lane is counted toward the cap; a
 * cancelled one is neither marked nor counted. Either way the next sweep picks
 * the head up again.
 */
function emitSweepMark(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const quiet = quietVerdictsOf(node, ctx.config);
  return markJob(ctx, {
    jobId: `${node.id}_mark`,
    name: `${node.id} sweep mark`,
    displayName: `${node.id} mark`,
    stepName: "Mark the heads this sweep covered",
    // rule_verdicts=: the heads the lane ran on are those its rules job left.
    select: laneFeedJobId(node, ctx.nodes ?? [], ctx.config),
    lane: node.id,
    // Reads the reviews: the lane's post-condition is the bot's verdict on the head.
    permissions: { checks: "write", actions: "read", "pull-requests": "read" },
    env: {
      BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
      VERDICT_LINES: verdictLinesOf(ctx.config),
      JOB_PREFIX: sweepJobNamePrefix(node),
      SWEPT_CHECK: sweptCheckName(node),
      FAILED_CHECK: sweepFailedCheckName(node),
      IDLE_CHECK: sweepIdleCheckName(node),
      MAX_IDLE: String(SWEEP_MAX_IDLE),
    },
    envAfter: quiet ? { VERDICT_CHECK: quiet.check, BOT_APP: quiet.app } : {},
    beforeCase: [],
    failedBy: "",
    retry: "Push a new commit, or re-run the lane by hand, to try again.",
    onSuccess: [
      `      # The lane's post-condition: the bot's verdict on this head. A run that`,
      `      # posted none had nothing to decide yet — leave it for the next sweep,`,
      `      # not as a failure, but recorded: $MAX_FAILURES such runs on one head and`,
      `      # the sweep stops (a role that always abstains would otherwise run every tick).`,
      `      VERDICTS=$(SHA="$SHA" gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews?per_page=100" --paginate --jq '`,
      ...VERDICT_REVIEWS_JQ.map((l) => `        ${l}`),
      `      ' | awk '{s+=$1} END {print s+0}') || VERDICTS=""`,
      ...(quiet
        ? [
            `      # quiet_verdicts: a verdict delivered as the harness App's check run counts too.`,
            `      if [ -n "$VERDICTS" ]; then`,
            `        QUIET_VERDICTS=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?check_name=$(jq -rn --arg n "$VERDICT_CHECK" '$n | @uri')&filter=all&per_page=100" --paginate --jq '`,
            `          [.check_runs[] | select(${QUIET_CHECK_JQ})] | length' | awk '{s+=$1} END {print s+0}') || QUIET_VERDICTS=""`,
            `        if [ -z "$QUIET_VERDICTS" ]; then VERDICTS=""; else VERDICTS=$((VERDICTS + QUIET_VERDICTS)); fi`,
            `      fi`,
          ]
        : []),
      `      if [ -z "$VERDICTS" ]; then`,
      `        echo "::warning::#$NUM: could not read reviews on $SHA — left for the next sweep"`,
      `      elif [ "$VERDICTS" = "0" ]; then`,
      `        # Retried — but counted, so a role that never posts a verdict is not`,
      `        # run on every tick forever. One check-run per such run; the selector`,
      `        # stops at $MAX_IDLE.`,
      `        PRIOR=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?per_page=100&filter=all" --paginate --jq '`,
      `          [.check_runs[] | select(.name == env.IDLE_CHECK and ((env.SINCE // "") == "" or (.started_at // "") > env.SINCE))] | length' 2>/dev/null | awk '{s+=$1} END {print s+0}') || PRIOR=0`,
      `        N=$((PRIOR + 1))`,
      `        if [ "$N" -ge "$MAX_IDLE" ]; then`,
      `          TITLE="$NODE stopped after $N runs without a verdict"`,
      `          SUMMARY="The $NODE lane ran $N times on $SHA and never posted a verdict there. It will not be run on this head again; push a new commit, or re-run the lane by hand, to try again."`,
      `        else`,
      `          TITLE="$NODE run $N of $MAX_IDLE posted no verdict"`,
      `          SUMMARY="The $NODE lane ran on $SHA and posted no verdict. The next sweep retries it; after $MAX_IDLE such runs it stops."`,
      `        fi`,
      `        if publish "$IDLE_CHECK" "$SHA" "$TITLE" "$SUMMARY"; then`,
      `          echo "::notice::#$NUM: no verdict posted on $SHA — recorded run $N of $MAX_IDLE without one"`,
      `        else`,
      `          echo "::error::#$NUM: could not record the verdict-less run on $SHA — its retries are not being counted"`,
      `          FAILED=1`,
      `        fi`,
      `        if [ "$N" -ge "$MAX_IDLE" ]; then`,
      `          # Visible where a failed head shows: the same sweep-failed record as a failed run.`,
      `          publish "$FAILED_CHECK" "$SHA" "$NODE gave up after $N runs without a verdict" "$SUMMARY" \\`,
      `            || { echo "::error::#$NUM: could not record giving up on $SHA"; FAILED=1; }`,
      `          echo "#$NUM: gave up on $SHA after $N runs without a verdict"`,
      `        fi`,
      `      elif publish "$SWEPT_CHECK" "$SHA" "Swept by $NODE" "The $NODE lane ran on $SHA and posted its verdict."; then`,
      `        echo "#$NUM: marked $SHA"`,
      `      else`,
      `        echo "::error::#$NUM: could not publish the swept check on $SHA — the next sweep will repeat it"`,
      `        FAILED=1`,
      `      fi ;;`,
    ],
  });
}

/**
 * `<node>_bots_mark` (rollout.bot_authors): the bot pass's record of the heads
 * it reviewed. The same job as a sweep's mark, with the pass's post-condition:
 * a lane job that succeeded AND left this lane's review on the head. The post
 * step exits 0 when the agent printed no usable review, and nobody pushes to a
 * bot's PR to start another run — so such a run is counted as a failed one and
 * retried, up to the cap, instead of being recorded as a review. (A lane
 * without post="review" leaves no marker to look for: its success is the record.)
 * Only this job's own records count as failures (MARK_APP), as its select job reads them.
 */
export function emitBotPassMark(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const ids = botPassJobIds(node);
  const posts = postsReview(node);
  return markJob(ctx, {
    jobId: ids.mark,
    name: `${node.id} bot pass mark`,
    displayName: `${node.id} bots mark`,
    stepName: "Mark the heads this pass covered",
    select: ids.select,
    lane: ids.lane,
    permissions: { checks: "write", actions: "read", ...(posts ? { "pull-requests": "read" as const } : {}) },
    env: {
      JOB_PREFIX: botPassJobNamePrefix(node),
      SWEPT_CHECK: sweptCheckName(node),
      FAILED_CHECK: sweepFailedCheckName(node),
      MARK_APP,
      ...(posts ? { BOT_LOGIN: ctx.config.identity?.bot_login ?? "", POSTED_PREFIX: POSTED_MARKER_PREFIX, ALSO_HEAD_PREFIX: alsoHeadMarkerPrefix(node) } : {}),
    },
    envAfter: {},
    beforeCase: posts
      ? [
          `  # A lane job succeeds even when its post step found no usable review in the`,
          `  # agent's output. Such a head is not reviewed: count the run as a failed one.`,
          `  if [ "$RESULT" = "success" ]; then`,
          `    POSTED=$(SHA="$SHA" gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews?per_page=100" --paginate --jq '`,
          `      ${LANE_REVIEWED_JQ[0]}`,
          `      ${LANE_REVIEWED_JQ[1]}' \\`,
          `      | awk '{s+=$1} END {print s+0}') || POSTED=""`,
          `    if [ -z "$POSTED" ]; then`,
          `      RESULT="its reviews could not be read"`,
          `    elif [ "$POSTED" = "0" ]; then`,
          `      echo "::warning::#$NUM: the lane succeeded but left no review on $SHA — counted as a failed run"`,
          `      RESULT=failure`,
          `    fi`,
          `  fi`,
        ]
      : [],
    failedBy: " and .app.slug == env.MARK_APP",
    retry: botPassRetryAdvice(ctx),
    onSuccess: [
      `      if publish "$SWEPT_CHECK" "$SHA" "Reviewed by $NODE" "The $NODE lane's bot pass reviewed $SHA."; then`,
      `        echo "#$NUM: marked $SHA"`,
      `      else`,
      `        echo "::error::#$NUM: could not publish the swept check on $SHA — the next run will review it again"`,
      `        FAILED=1`,
      `      fi ;;`,
    ],
  });
}

/** What differs between a sweep's mark job and a bot pass's. */
interface MarkJobSpec {
  jobId: string;
  name: string;
  displayName: string;
  stepName: string;
  /** The job that chose the heads, and the matrix job that ran the lane on each. */
  select: string;
  lane: string;
  permissions: NonNullable<WorkflowJobFragment["permissions"]>;
  /** The step's own env, between the shared head and tail (key order is the generated file's). */
  env: Record<string, string>;
  envAfter: Record<string, string>;
  /** Script lines run for each head once its lane job's RESULT is known, which they may revise. */
  beforeCase: string[];
  /** A further jq test on the failed-run records counted (`" and …"`), or "". */
  failedBy: string;
  /** How to try a head again once the job has given up on it. */
  retry: string;
  /** The `success)` arm of the script: what to record for a lane job that succeeded. */
  onSuccess: string[];
}

/** The mark job both callers share: read this run's lane jobs, record each head's outcome. */
function markJob(ctx: EmitContext, spec: MarkJobSpec): WorkflowJobFragment {
  const { select } = spec;
  return {
    jobId: spec.jobId,
    name: spec.name,
    displayName: spec.displayName,
    needs: [select, spec.lane],
    // always(): the lanes that succeeded are marked even when a sibling failed.
    if: `\${{ always() && needs.${select}.result == 'success' && needs.${select}.outputs.count != '0' }}`,
    permissions: spec.permissions,
    timeoutMinutes: 5,
    steps: [
      runStep({
        name: spec.stepName,
        env: {
          GH_TOKEN: "${{ github.token }}",
          PRS: `\${{ needs.${select}.outputs.prs }}`,
          NODE: ctx.node.id,
          ...spec.env,
          MAX_FAILURES: String(SWEEP_MAX_FAILURES),
          RUN_ID: "${{ github.run_id }}",
          RUN_ATTEMPT: "${{ github.run_attempt }}",
          ...spec.envAfter,
        },
        run: [
          `JOBS=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs?per_page=100" --paginate --jq '`,
          `  .jobs[] | [(.conclusion // "none"), .name] | @tsv') || {`,
          `  echo "::error::could not read this run's jobs — no head marked, so the next sweep will repeat them"`,
          `  exit 1`,
          `}`,
          `publish() { # <check name> <sha> <title> <summary>`,
          `  gh api --method POST "repos/$GITHUB_REPOSITORY/check-runs" \\`,
          `    -f name="$1" -f head_sha="$2" -f status=completed -f conclusion=neutral \\`,
          `    -f "output[title]=$3" -f "output[summary]=$4" >/dev/null`,
          `}`,
          `FAILED=0`,
          `while read -r NUM SHA SINCE; do`,
          `  export SINCE="\${SINCE:-}"`,
          `  [ -n "$NUM" ] || continue`,
          `  RESULT=$(awk -F'\\t' -v n="$JOB_PREFIX$NUM" '$2 == n {print $1}' <<< "$JOBS" | tail -n 1)`,
          ...spec.beforeCase,
          `  case "$RESULT" in`,
          `    success)`,
          ...spec.onSuccess,
          `    failure|timed_out)`,
          `      # One check-run per failed attempt; the selector counts them and stops at $MAX_FAILURES.`,
          `      # filter=all, or GitHub returns only the newest one and the count never passes 1.`,
          `      PRIOR=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?per_page=100&filter=all" --paginate --jq '`,
          `        [.check_runs[] | select(.name == env.FAILED_CHECK${spec.failedBy} and ((env.SINCE // "") == "" or (.started_at // "") > env.SINCE))] | length' 2>/dev/null | awk '{s+=$1} END {print s+0}') || PRIOR=0`,
          `      N=$((PRIOR + 1))`,
          `      if [ "$N" -ge "$MAX_FAILURES" ]; then`,
          `        TITLE="$NODE gave up after $N failed runs"`,
          `        SUMMARY="The $NODE lane failed $N times on $SHA and will not be run on this head again. ${spec.retry}"`,
          `      else`,
          `        TITLE="$NODE run $N of $MAX_FAILURES failed"`,
          `        SUMMARY="The $NODE lane failed on $SHA. The next sweep retries it; after $MAX_FAILURES failures it stops."`,
          `      fi`,
          `      if publish "$FAILED_CHECK" "$SHA" "$TITLE" "$SUMMARY"; then`,
          `        echo "#$NUM: lane $RESULT — recorded failed run $N of $MAX_FAILURES on $SHA"`,
          `      else`,
          `        echo "::error::#$NUM: could not record the failed run on $SHA — its retries are not being counted"`,
          `        FAILED=1`,
          `      fi ;;`,
          `    *)`,
          `      echo "#$NUM: lane did not finish (\${RESULT:-no job}) — left for the next sweep, not counted as a failure" ;;`,
          `  esac`,
          `done < <(jq -r '.[] | "\\(.number) \\(.sha) \\(.since // "")"' <<< "$PRS")`,
          `exit "$FAILED"`,
        ].join("\n"),
      }),
    ],
  };
}

// ── rollout.bot_authors: the bot pass ────────────────────────────────────────

/** How a person retries a bot's head the pass gave up on: nobody pushes to a bot's PR. */
function botPassRetryAdvice(ctx: EmitContext): string {
  const rereview = rereviewLabelOf(ctx.config);
  return `To try again, ${rereview ? `add the ${rereview} label, or ` : ""}ask the bot for a new head (for Dependabot, comment: @dependabot rebase).`;
}

/**
 * The pr-scope listing step a scheduled job starts with: the rollout rule every
 * lane and the gate share, run against every open PR (or `inputs.pr`).
 */
function scopeListSteps(ctx: EmitContext, extra: Record<string, string>, byEvent = false): StepSpec[] {
  const rollout = rolloutOf(ctx.config);
  return [
    ...(ctx.config.runtime?.mode === "vendored"
      ? [
          {
            // A scheduled run checks out the default branch: the harness's own copy.
            uses: "actions/checkout@v5",
            name: "Checkout the scope action",
            with: {
              // In a run a pull_request event started (#66) the default is the PR's own
              // merge commit, and the code deciding scope must not be the PR's to edit:
              // the base ref then. Empty on a schedule or a dispatch: the default branch.
              ...(byEvent ? { ref: "${{ github.event.pull_request.base.ref }}" } : {}),
              "sparse-checkout": ".github/actions/pr-scope",
              "fetch-depth": 1,
              "persist-credentials": false,
            },
          } as StepSpec,
        ]
      : []),
    {
      uses: ctx.actionRef("pr-scope"),
      id: "scope",
      name: "List the pull requests in scope",
      with: {
        list: "true",
        token: "${{ github.token }}",
        "base-branch": ctx.config.repo.base_branch,
        ...extra,
        ...(rollout && Object.keys(rollout).length ? { rollout: JSON.stringify(rollout) } : {}),
        ...(ctx.config.identity?.bot_login ? { "bot-login": ctx.config.identity.bot_login } : {}),
      },
    },
  ];
}

/**
 * `<node>_bots_select` (rollout.bot_authors): the PRs the lane's event guard
 * handed over — opened by a listed bot, every commit its own — whose head this
 * lane has not reviewed. Runs on the lane's bot_schedule= and on dispatch for
 * one PR, with the repo's secrets, which the bot's own events never carry.
 *
 * A head counts as reviewed when the pass recorded a successful run on it (the
 * swept check its mark job publishes), or when this lane posted a review on it
 * or marked one as covering it — whether from an event run or an earlier pass.
 * With skip="unchanged-diff", a head whose diff hashes as the lane's last
 * stamped review did is marked as covered by that review instead of reviewed
 * again, exactly as the event guard does on a push. A re-review request (the
 * re-review label) asks for a fresh review: only records after it count, and the
 * unchanged diff is no answer to it. Every read fails CLOSED: a head whose state
 * cannot be read is left for the next tick.
 */
export function emitBotPassSelect(ctx: EmitContext): WorkflowJobFragment {
  const node = ctx.node;
  const ids = botPassJobIds(node);
  const unchangedDiff = skipOf(node).some((c) => c.kind === "unchanged-diff");
  const rereview = rereviewLabelOf(ctx.config);
  const env: Record<string, string> = {
    GH_TOKEN: "${{ github.token }}",
    SCOPED: "${{ steps.scope.outputs.prs }}",
    SCOPE_LISTED: "${{ steps.scope.outputs.listed }}",
    NODE: node.id,
    BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
    POSTED_PREFIX: POSTED_MARKER_PREFIX,
    ALSO_HEAD_PREFIX: alsoHeadMarkerPrefix(node),
    SWEPT_CHECK: sweptCheckName(node),
    FAILED_CHECK: sweepFailedCheckName(node),
    MARK_APP,
    LIMIT: String(SWEEP_LIMIT),
    MAX_FAILURES: String(SWEEP_MAX_FAILURES),
  };
  // The guard's own unchanged-diff script, as a function: covered, it sets COVERED and returns.
  const diffLines: string[] = [];
  if (unchangedDiff) unchangedDiffLines(ctx, env, diffLines, `COVERED=1; return 0`);
  const recent = `((env.SINCE // "") == "" or (.started_at // "") > env.SINCE)`;
  const run = [
    `# The bot-authored PRs in scope, each still entirely the bot's (decided by the`,
    `# step above). Pick the heads this lane has not reviewed yet.`,
    `if [ "$SCOPE_LISTED" != "true" ]; then`,
    `  echo "::notice::could not list open pull requests this tick — nothing selected; the next run tries again"`,
    `  { echo "prs=[]"; echo "count=0"; } >> "$GITHUB_OUTPUT"`,
    `  exit 0`,
    `fi`,
    `# The lane's stamp step edits only a review submitted after this moment (its own).`,
    `STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)`,
    ...(unchangedDiff ? [`unchanged_diff() {`, ...diffLines.map((l) => (l ? `  ${l}` : l)), `}`] : []),
    `SELECTED='[]'`,
    `while IFS=$'\\t' read -r NUM SHA BASE BUMP UPDATES SINCE; do`,
    `  [ -n "$NUM" ] || continue`,
    `  # SINCE: when a re-review was requested ("-": none). Records from before it do not count.`,
    `  [ "$SINCE" = "-" ] && SINCE=""`,
    `  [ "$BUMP" = "-" ] && BUMP=""`,
    `  [ "$UPDATES" = "-" ] && UPDATES=""`,
    `  export SINCE SHA`,
    `  # The pass's own record of its runs on this head: done, or failed too often.`,
    `  # filter=all: the default keeps only the newest run per name, hiding the count.`,
    `  CHECKS=$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/check-runs?per_page=100&filter=all" --paginate --jq '`,
    `    .check_runs | [ ([.[] | select(.name == env.SWEPT_CHECK and .app.slug == env.MARK_APP and ${recent})] | length),`,
    `      ([.[] | select(.name == env.FAILED_CHECK and .app.slug == env.MARK_APP and ${recent})] | length) ] | @tsv' \\`,
    `    | awk '{s+=$1; f+=$2} END {print s+0, f+0}') || { echo "#$NUM: could not read check-runs"; continue; }`,
    `  read -r SWEPT FAILURES <<< "$CHECKS"`,
    `  if [ "$SWEPT" != "0" ]; then echo "#$NUM: already reviewed at $SHA"; continue; fi`,
    `  if [ "$FAILURES" -ge "$MAX_FAILURES" ]; then echo "#$NUM: gave up on $SHA after $FAILURES failed runs. ${botPassRetryAdvice(ctx)}"; continue; fi`,
    `  # A review by this lane on this head (its posted marker), or one marked as covering it.`,
    `  COVERED=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews?per_page=100" --paginate --jq '`,
    `    ${LANE_REVIEWED_JQ[0]}`,
    `    ${LANE_REVIEWED_JQ[1]}' \\`,
    `    | awk '{s+=$1} END {print s+0}') || { echo "#$NUM: could not read reviews"; continue; }`,
    `  if [ "$COVERED" != "0" ]; then echo "#$NUM: already reviewed at $SHA"; continue; fi`,
    `  DIFF_HASH=""`,
    ...(unchangedDiff
      ? [
          `  # unchanged-diff: a new head whose merge-base diff hashes as the lane's last`,
          `  # stamped review did (a rebase by the bot) is that review's to cover — as on a`,
          `  # push. Not while a re-review is requested: an unchanged diff is no answer to it.`,
          `  if [ -z "$SINCE" ]; then`,
          `    PR=$NUM; HEAD_SHA=$SHA; EVENT_ACTION=synchronize; COVERED=""`,
          `    PR_JSON=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM" 2>/dev/null) || PR_JSON="{}"`,
          `    unchanged_diff`,
          `    if [ -n "$COVERED" ]; then echo "#$NUM: the diff is unchanged since the last review — marked it as covering $SHA"; continue; fi`,
          `  fi`,
        ]
      : []),
    `  echo "#$NUM: selected at $SHA"`,
    `  SELECTED=$(jq -c --argjson n "$NUM" --arg s "$SHA" --arg b "$BASE" --arg bump "$BUMP" --arg updates "$UPDATES" --arg since "$SINCE" --arg h "$DIFF_HASH" --arg t "$STARTED_AT" \\`,
    `    '. + [{number: $n, sha: $s, base: $b, diff_hash: $h, started_at: $t} + (if $bump == "" then {} else {bump: $bump} end) + (if $updates == "" then {} else {updates: $updates} end) + (if $since == "" then {} else {since: $since} end)]' <<< "$SELECTED")`,
    `  if [ "$(jq 'length' <<< "$SELECTED")" -ge "$LIMIT" ]; then`,
    `    echo "limit of $LIMIT reached — the rest wait for the next run"`,
    `    break`,
    `  fi`,
    `done < <(jq -r '.[] | [.number, .sha, .base, (.bump // "-"), (.updates // "-"), (.since // "-")] | @tsv' <<< "$SCOPED")`,
    `{ echo "prs=$SELECTED"; echo "count=$(jq 'length' <<< "$SELECTED")"; } >> "$GITHUB_OUTPUT"`,
  ].join("\n");
  const app = unchangedDiff ? appTokenStep(ctx, { "pull-requests": "write" }) : undefined;
  const writesWithGithubToken = unchangedDiff && tokenExpr(ctx) === "${{ github.token }}";
  return {
    jobId: ids.select,
    name: `${node.id} bot pass select`,
    displayName: `${node.id} bots select`,
    // A lane also started by hand (on="workflow_dispatch") runs its pass on dispatch only for a pr.
    if: listensToDispatch(ctx.inEdges)
      ? "github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.pr != '')"
      : "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
    permissions: { contents: "read", "pull-requests": writesWithGithubToken ? "write" : "read", checks: "read" },
    timeoutMinutes: 10,
    outputs: { prs: "${{ steps.select.outputs.prs }}", count: "${{ steps.select.outputs.count }}" },
    steps: [
      ...scopeListSteps(ctx, {
        "bot-authors-only": "true",
        // A head the pass has recorded is dropped before its commits are read.
        "reviewed-check": sweptCheckName(node),
        ...(rereview ? { "rereview-label": rereview } : {}),
        only: "${{ inputs.pr }}",
      }),
      ...(app ? [app] : []),
      runStep({ id: "select", name: "Select the bot-authored heads to review", env, run }),
    ],
  };
}


