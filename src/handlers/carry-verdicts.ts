/**
 * carry_verdicts= (#66 F): the `<node>_carry` job of a verdict lane.
 *
 * A rebase, or a merge from the base branch, gives a pull request a new head
 * without changing what the pull request itself changes. The lane's verdict on
 * the old head was a verdict on that change, so this job restates it on the new
 * head — as a review, or as the check run a quiet verdict is — and the agent is
 * not run there. It runs after the select job (and after the rules job, when
 * rule_verdicts= is on: rules decide first) and hands the lane the heads left.
 *
 * "Unchanged" is a hash (sha256) of the pull request's own diff:
 *   - the base branch's NAME, so a retarget never carries; then
 *   - GitHub's diff of the head against its merge base with the base branch
 *     (`compare/<base>...<head>`), with each `index <blob>..<blob>` line removed
 *     and each hunk header reduced to `@@` — so blob ids, line positions and the
 *     hunk's section heading do not count. File names, modes, renames and every
 *     context, added and removed line do. Commits (their number, ids, messages,
 *     authors) are not in a diff at all.
 * A rebase that changes a line the diff shows as context changes the hash, and
 * the agent decides.
 *
 * Trust. The new head's hash is computed here, from the API, by this script —
 * nothing is checked out. The earlier verdict and the hash it recorded count
 * only as the harness's own identity wrote them: a review by identity.bot_login
 * carrying this lane's posted marker, whose LAST verdict-diff marker (the post
 * step appends it after everything an agent wrote) names the hash; or the
 * lane's verdict check run from the harness App, whose external_id names it.
 * Nothing a PR author can write supplies either.
 *
 * Only the lane's most recent verdict on an earlier head is carried, whatever
 * it says. Every doubt leaves the head to the agent: no earlier verdict, no
 * hash on it, a different hash, a diff that cannot be read or is too large, a
 * head that moved, a pending re-review request, an earlier head whose checks
 * cannot be read. A carried verdict records the same hash, so it carries again.
 */
import type { EmitContext, StepSpec, WorkflowJobFragment } from "../ir/types.js";
import { QUIET_CHECK_JQ, QUIET_TITLE_PREFIX, VERDICT_PREFIX, parseVerdictWords, verdictLine } from "../shared/verdicts.js";
import {
  CARRIED_MARKER_PREFIX,
  DEFAULT_POST_MARKER,
  POSTED_MARKER_PREFIX,
  RULE_VERDICT_MARKER_PREFIX,
  rereviewLabelOf,
  ruleVerdictPolicyOf,
  VERDICT_DIFF_EXTERNAL_ID_SEP,
  VERDICT_DIFF_MARKER_PREFIX,
  carriesVerdicts,
  carryInputJobId,
  carryJobId,
  parsePostMarker,
  quietVerdictsOf,
  verdictLinesOf,
} from "./attrs.js";
import { DISPATCH_FN, postDispatchParts } from "./post-review.js";
import { appTokenStep, resolveFile, runStep, tokenExpr } from "./steps.js";
import { harnessProbe, policyCheckoutStep } from "./rule-verdicts.js";

/** GitHub's compare diff covers at most this many files; at or past it the diff is not trusted to be whole. */
export const CARRY_MAX_FILES = 300;

/** How many earlier commits of a PR are looked at for a quiet verdict (force-pushed-away heads and current commits). */
export const CARRY_MAX_EARLIER = 30;

const EARLIER_HEADS_QUERY =
  "query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { pullRequest(number: $n) {" +
  " timelineItems(itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT], last: 10) { nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } } }" +
  " commits(last: 20) { nodes { commit { oid } } } } } }";

/**
 * The diff, normalized for hashing, one file section (`diff --git …`) at a time.
 *
 * A section WITH hunks: its `index <old>..<new>` line is dropped and each hunk
 * header reduced to `@@`; the context, added and removed lines are the content.
 * A section WITHOUT hunks — a binary file, a file a `.gitattributes` marks
 * `-diff`, an empty file — shows no content at all, so its index line is kept
 * as `index ..<new blob>`: the post-image blob id is then the only thing that
 * says what the file holds, and replacing the bytes changes the hash. (A pure
 * rename or a mode-only change has no index line and no hunks: its header lines
 * are its whole content.) No single quote: it is spliced into a quoted awk program.
 */
export const DIFF_NORMALIZE_AWK = [
  `function flush(   i, l) {`,
  `  for (i = 1; i <= n; i++) {`,
  `    l = buf[i]`,
  `    if (hunks) { if (l ~ /^index [0-9a-f]+\\.\\.[0-9a-f]+/) continue; if (l ~ /^@@ -[0-9,]+ \\+[0-9,]+ @@/) l = "@@" }`,
  `    else if (l ~ /^index [0-9a-f]+\\.\\.[0-9a-f]+/) sub(/^index [0-9a-f]+\\.\\./, "index ..", l)`,
  `    print l`,
  `  }`,
  `  n = 0; hunks = 0`,
  `}`,
  `/^diff --git / { flush() }`,
  `{ buf[++n] = $0; if ($0 ~ /^@@ /) hunks = 1 }`,
  `END { flush() }`,
].join("\n");

export function emitSweepCarry(ctx: EmitContext): WorkflowJobFragment | undefined {
  const node = ctx.node;
  if (!carriesVerdicts(node, ctx.config)) return undefined;
  const input = carryInputJobId(node, ctx.nodes ?? []);
  const quiet = quietVerdictsOf(node, ctx.config);
  const { targets, quietGates } = postDispatchParts(ctx);
  const dispatching = targets.length > 0 || (quiet !== undefined && quietGates.length > 0);
  const writesWithGithubToken = tokenExpr(ctx) === "${{ github.token }}";
  const rereview = rereviewLabelOf(ctx.config);
  let words = parseVerdictWords(undefined);
  try {
    words = parseVerdictWords(ctx.config.verdicts);
  } catch {
    // malformed: validate() reports it
  }
  let marker = DEFAULT_POST_MARKER;
  try {
    marker = parsePostMarker(node);
  } catch {
    // malformed: validate() reports it
  }

  // The policy whose rejections the gate will count: the lane's own policy=, else
  // the gates' (when they agree). None: the default definition, in the script.
  const policy = ruleVerdictPolicyOf(node, ctx.nodes ?? []);
  const policyPath = policy ? resolveFile(ctx, policy) : undefined;
  const steps: StepSpec[] = [];
  const app = appTokenStep(ctx, { "pull-requests": "write", ...(quiet ? { checks: "write" as const } : {}) });
  if (app) steps.push(app);
  // Vendored, before the harness is on the base branch: nothing is carried (see harnessProbe).
  const probe = policyPath ? harnessProbe(ctx, policyPath, "no verdict is carried") : { env: {}, bail: () => [] as string[] };
  if (policyPath) {
    steps.push(policyCheckoutStep(ctx, policyPath));
    if (probe.step) steps.push(probe.step);
    steps.push({
      uses: ctx.actionRef("merge-gate"),
      id: "rejections",
      ...(probe.ready ? { if: probe.ready } : {}),
      name: "When was each pull request last rejected, by the gate's own rule?",
      with: {
        mode: "latest-rejections",
        prs: `\${{ needs.${input}.outputs.prs }}`,
        // Reads the PRs' reviews (and comments, where the policy counts them); writes nothing.
        token: "${{ github.token }}",
        "policy-path": policyPath,
        ...(ctx.config.verdicts !== undefined ? { verdicts: [words.approve, words.requestChanges, words.escalate].join(",") } : {}),
      },
    });
  }
  steps.push(
    runStep({
      id: "carry",
      name: "Carry verdicts across an unchanged diff",
      env: {
        // Reads with the job's own token; the verdict is written with the lane's.
        GH_TOKEN: "${{ github.token }}",
        POST_TOKEN: tokenExpr(ctx),
        PRS: `\${{ needs.${input}.outputs.prs }}`,
        ...(policyPath ? { REJECTIONS: "${{ steps.rejections.outputs.rejections }}" } : {}),
        ...probe.env,
        NODE: node.id,
        BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
        VERDICT_LINES: verdictLinesOf(ctx.config),
        POST_MARKER: marker,
        POSTED_PREFIX: POSTED_MARKER_PREFIX,
        DIFF_PREFIX: VERDICT_DIFF_MARKER_PREFIX,
        DIFF_EXT_SEP: VERDICT_DIFF_EXTERNAL_ID_SEP,
        CARRIED_PREFIX: CARRIED_MARKER_PREFIX,
        RULE_PREFIX: RULE_VERDICT_MARKER_PREFIX,
        APPROVE_LINE: verdictLine(words.approve),
        REJECT_WORD: words.requestChanges,
        ...(rereview ? { REREVIEW_LABEL: rereview } : {}),
        MAX_FILES: String(CARRY_MAX_FILES),
        ...(quiet
          ? { QUIET_LINES: quiet.lines, VERDICT_CHECK: quiet.check, BOT_APP: quiet.app, MAX_EARLIER: String(CARRY_MAX_EARLIER), EARLIER_HEADS_QUERY }
          : {}),
        ...(targets.length ? { DISPATCH_TARGETS: targets.join("\n") } : {}),
        ...(quiet && quietGates.length ? { QUIET_GATES: quietGates.join("\n") } : {}),
        ...(dispatching ? { DISPATCH_TOKEN: "${{ github.token }}", BASE_BRANCH: ctx.config.repo.base_branch } : {}),
      },
      run: [
        `set -euo pipefail`,
        `# Timestamps are compared and sorted as plain bytes.`,
        `export LC_ALL=C`,
        `# carry_verdicts: a head whose diff is the one this lane's latest verdict was`,
        `# given on gets that verdict restated, and no agent run. Everything else, and`,
        `# every doubt, goes to the agent — with the hash its verdict will record.`,
        ...("step" in probe && probe.step ? probe.bail("PRS") : []),
        `PRS="\${PRS:-[]}"`,
        `OUT='[]'`,
        `ERR=$(mktemp)`,
        `PAYLOAD=$(mktemp)`,
        ...(dispatching ? DISPATCH_FN.trimEnd().split("\n") : []),
        `keep() { # <hash or ""> — this head is the agent's`,
        `  OUT=$(jq -c --argjson n "$NUM" --arg h "$1" --argjson all "$PRS" '. + [$all[] | select(.number == $n) | . + (if $h == "" then {} else {diff_hash: $h} end)]' <<< "$OUT")`,
        `}`,
        `while read -r NUM SHA SINCE; do`,
        `  [ -n "$NUM" ] || continue`,
        `  [ "$SINCE" = "-" ] && SINCE=""`,
        `  export SHA`,
        `  # The PR as it is now: a head that moved since it was selected is not this one.`,
        `  PR_JSON=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM" 2> /dev/null) || { echo "#$NUM: could not read the pull request — left to the agent"; keep ""; continue; }`,
        `  STATE=$(jq -r '.state // ""' <<< "$PR_JSON"); HEAD=$(jq -r '.head.sha // ""' <<< "$PR_JSON")`,
        `  BASE_SHA=$(jq -r '.base.sha // ""' <<< "$PR_JSON"); BASE_REF=$(jq -r '.base.ref // ""' <<< "$PR_JSON")`,
        `  FILES=$(jq -r '.changed_files // 0' <<< "$PR_JSON")`,
        `  if [ "$STATE" != "open" ] || [ "$HEAD" != "$SHA" ] || [ -z "$BASE_SHA" ] || [ -z "$BASE_REF" ]; then`,
        `    echo "#$NUM: the head moved (or the PR closed) since it was selected — left to the agent"; keep ""; continue`,
        `  fi`,
        `  if [ "$FILES" -ge "$MAX_FILES" ]; then echo "#$NUM: $FILES changed files — too many for a whole diff, so no hash; left to the agent"; keep ""; continue; fi`,
        `  # The PR's own diff: the head against its merge base with the base branch.`,
        `  if ! DIFF=$(gh api "repos/$GITHUB_REPOSITORY/compare/$BASE_SHA...$SHA" -H "Accept: application/vnd.github.diff" 2> /dev/null) || [ -z "$DIFF" ]; then`,
        `    echo "#$NUM: could not read the diff (unreadable, empty or too large) — left to the agent"; keep ""; continue`,
        `  fi`,
        `  # Per file: with hunks, blob ids, hunk positions and headings are dropped (the`,
        `  # lines are the content). Without hunks (binary, no-diff) the new blob id stays:`,
        `  # it is all that says what the file now holds. The base branch's name is counted.`,
        `  HASH=$({ printf '%s\\n' "$BASE_REF"; printf '%s\\n' "$DIFF" | awk '${DIFF_NORMALIZE_AWK}'; } | sha256sum | cut -d' ' -f1)`,
        `  if [ -n "$SINCE" ]; then echo "#$NUM: a re-review was requested — a fresh verdict is the answer; left to the agent"; keep "$HASH"; continue; fi`,
        `  # This lane's verdict reviews, by the harness's own login. The hash is the LAST`,
        `  # verdict-diff marker in the body: the post step appends it after the agent's text.`,
        `  # A review is this lane's verdict only when its body ENDS as this lane's writers`,
        `  # end it: the posted trailer for this node and for the review's own commit, then`,
        `  # at most one harness marker (the diff hash, or a rule verdict's). A trailer`,
        `  # quoted inside any lane's agent text is followed by that lane's real trailer,`,
        `  # so what follows the last occurrence is never text an agent wrote.`,
        `  if ! REVIEWS=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews?per_page=100" --paginate) || ! MINE=$(jq -r -s '`,
        `      (add // [])[] | select(.user.login == env.BOT_LOGIN) | ((.body // "") | sub("\\\\s+$"; "")) as $b`,
        `      | (.commit_id // "") as $c | ($b | split(env.POSTED_PREFIX + env.NODE + ":" + $c + " -->")) as $parts`,
        `      | select(($parts | length) > 1) | ($parts | last) as $tail`,
        `      | ("\\n" + env.DIFF_PREFIX + env.NODE + ":") as $d`,
        `      | select($tail == "" or ($tail | startswith($d)) or ($tail | startswith("\\n" + env.RULE_PREFIX + env.NODE + ":")))`,
        `      | select(($tail | split("-->") | length) <= 2)`,
        `      | ($b | gsub("<!--[\\\\s\\\\S]*?-->"; "") | split("\\n") | map(gsub("^\\\\s+|\\\\s+$"; "")) | map(select(length > 0)) | (last // "")) as $line`,
        `      | select(env.VERDICT_LINES | split("\\n") | any(.[]; . == $line))`,
        `      | [(.submitted_at // ""), (.commit_id // ""), $line, (if ($tail | startswith($d)) then ($tail | ltrimstr($d) | rtrimstr(" -->")) else "" end)] | @tsv' <<< "$REVIEWS"); then`,
        `    echo "#$NUM: could not read its reviews — left to the agent"; keep "$HASH"; continue`,
        `  fi`,
        ...(quiet
          ? [
              `  # …and its quiet verdicts: check runs from the harness App on the PR's earlier`,
              `  # heads (those a force push replaced, and the commits under this one).`,
              `  if ! EARLIER=$(gh api graphql -f query="$EARLIER_HEADS_QUERY" -f o="\${GITHUB_REPOSITORY%%/*}" -f r="\${GITHUB_REPOSITORY#*/}" -F n="$NUM" --jq '`,
              `      .data.repository.pullRequest | [(.timelineItems.nodes[] | .beforeCommit.oid?), (.commits.nodes[] | .commit.oid)] | map(select(. != null and . != env.SHA)) | unique | .[]' 2> /dev/null); then`,
              `    echo "#$NUM: could not read the PR's earlier heads — left to the agent"; keep "$HASH"; continue`,
              `  fi`,
              `  DOUBT=""`,
              `  for C in $(head -n "$MAX_EARLIER" <<< "$EARLIER"); do`,
              `    case "$C" in *[!0-9a-f]*|"") continue ;; esac`,
              `    if ! Q=$(C="$C" SINCE="" gh api "repos/$GITHUB_REPOSITORY/commits/$C/check-runs?check_name=$(jq -rn --arg n "$VERDICT_CHECK" '$n | @uri')&filter=all&per_page=100" --paginate --jq '`,
              `        .check_runs[] | select(${QUIET_CHECK_JQ})`,
              `        | [(.completed_at // ""), env.C, ("${VERDICT_PREFIX} " + (.output.title | ltrimstr("${QUIET_TITLE_PREFIX}"))), ((.external_id // "") | split(env.DIFF_EXT_SEP) | if length > 1 then last else "" end)] | @tsv' 2> /dev/null); then`,
              `      DOUBT=1; break`,
              `    fi`,
              `    if [ -n "$Q" ]; then MINE+=$'\\n'"$Q"; fi`,
              `  done`,
              `  if [ -n "$DOUBT" ]; then echo "#$NUM: could not read the checks of an earlier head — left to the agent"; keep "$HASH"; continue; fi`,
            ]
          : []),
        `  # Already decided here (an overlapping run): nothing to carry, and no agent either.`,
        `  if awk -F'\\t' -v s="$SHA" '$2 == s { f = 1 } END { exit !f }' <<< "$MINE"; then echo "#$NUM: $NODE has already posted on $SHA"; continue; fi`,
        `  # The most recent verdict, whatever it says — and only that one.`,
        `  LATEST=$(grep . <<< "$MINE" | sort -t$'\\t' -k1,1 | tail -n 1 || true)`,
        `  if [ -z "$LATEST" ]; then echo "#$NUM: no earlier verdict by $NODE — left to the agent"; keep "$HASH"; continue; fi`,
        `  IFS=$'\\t' read -r _AT OLD LINE OLD_HASH <<< "$LATEST"`,
        `  if ! [[ "$OLD" =~ ^[0-9a-f]{7,64}$ ]] || ! [[ "\${OLD_HASH:-}" =~ ^[0-9a-f]{64}$ ]]; then`,
        `    echo "#$NUM: the latest verdict by $NODE recorded no diff hash — left to the agent"; keep "$HASH"; continue`,
        `  fi`,
        `  if [ "$OLD_HASH" != "$HASH" ]; then echo "#$NUM: the diff has changed since the verdict on $OLD — left to the agent"; keep "$HASH"; continue; fi`,
        `  # The verdict line is taken from the configured lines, not from what was read.`,
        `  if ! grep -qxF -- "$LINE" <<< "$VERDICT_LINES"; then keep "$HASH"; continue; fi`,
        `  if [ "$LINE" = "$APPROVE_LINE" ]; then`,
        `    # An approval is carried only while it is still the last word. The gate takes`,
        `    # the LATEST verdict, and counts a rejection from anyone. Restated now, the`,
        `    # approval would be newer than a rejection that overrode it.`,
        ...(policyPath
          ? [
              `    # Asked of the gate's own code, with the gate's own policy (the step above):`,
              `    # when the newest rejection it counts on this PR was made. Anything it could`,
              `    # not establish — no policy, a bad pattern, an unreadable PR — carries nothing.`,
              `    LAST_REJECTION=$(jq -r --arg n "$NUM" 'if type == "object" then (.[$n] // "unreadable") else "unreadable" end' <<< "\${REJECTIONS:-null}" 2> /dev/null) || LAST_REJECTION="unreadable"`,
              `    if [ "$LAST_REJECTION" = "unreadable" ]; then`,
              `      echo "#$NUM: could not establish what followed the approval on $OLD under the merge policy — left to the agent"; keep "$HASH"; continue`,
              `    fi`,
              `    if [ -n "$LAST_REJECTION" ] && ! [[ "$LAST_REJECTION" < "$_AT" ]]; then`,
              `      echo "#$NUM: changes were requested after the approval on $OLD — it is not carried; left to the agent"; keep "$HASH"; continue`,
              `    fi`,
            ]
          : [
              `    # No merge policy to ask (no gate names one): the gate's DEFAULT definition.`,
        `    export CARRY_AT="$_AT"`,
        `    if ! REJECTED=$(jq -r -s '`,
        `        [ (add // [])[] | select((.submitted_at // "") >= env.CARRY_AT)`,
        `          | ((.body // "") | gsub("<!--[\\\\s\\\\S]*?-->"; "") | sub("\\\\s+$"; "")) as $v`,
        `          | (.state == "APPROVED" or (.state == "COMMENTED" and (($v | split("\\n") | last // "" | gsub("^[ \\\\t]+|[ \\\\t]+$"; "")) == env.APPROVE_LINE))) as $approval`,
        `          | select(($approval | not) and (.state == "CHANGES_REQUESTED" or (.state == "COMMENTED" and ($v | test("Verdict.*" + env.REJECT_WORD))))) ] | length' <<< "$REVIEWS") \\`,
        `      || ! REJECTING_COMMENTS=$(gh api "repos/$GITHUB_REPOSITORY/issues/$NUM/comments?per_page=100" --paginate | jq -r -s '`,
        `        [ (add // [])[] | select((.created_at // "") >= env.CARRY_AT)`,
        `          | ((.body // "") | gsub("<!--[\\\\s\\\\S]*?-->"; "") | sub("\\\\s+$"; "")) as $v`,
        `          | select((($v | split("\\n") | last // "" | gsub("^[ \\\\t]+|[ \\\\t]+$"; "")) != env.APPROVE_LINE) and ($v | test("Verdict.*" + env.REJECT_WORD))) ] | length'); then`,
        `      echo "#$NUM: could not read what followed the approval on $OLD — left to the agent"; keep "$HASH"; continue`,
        `    fi`,
        `    if [ "$REJECTED" != "0" ] || [ "$REJECTING_COMMENTS" != "0" ]; then`,
        `      echo "#$NUM: changes were requested after the approval on $OLD — it is not carried; left to the agent"; keep "$HASH"; continue`,
        `    fi`,
            ]),
        `  fi`,
        ...(rereview
          ? [
              `  # A re-review requested since this head was selected asks for a fresh verdict:`,
              `  # read the label now, immediately before restating an old one.`,
              `  if ! LABELS=$(gh api "repos/$GITHUB_REPOSITORY/issues/$NUM/labels?per_page=100" --paginate --jq '.[].name'); then`,
              `    echo "#$NUM: could not read the PR's labels — left to the agent"; keep "$HASH"; continue`,
              `  fi`,
              `  if grep -qxF -- "$REREVIEW_LABEL" <<< "$LABELS"; then echo "#$NUM: a re-review was requested — a fresh verdict is the answer; left to the agent"; keep "$HASH"; continue; fi`,
            ]
          : []),
        `  TEXT="Carried from commit $OLD because the diff is unchanged: this pull request changes exactly what it changed at that commit, so the verdict $NODE gave there stands for this head. No agent reviewed this head."`,
        `  STAMP="$DIFF_PREFIX$NODE:$HASH -->"`,
        ...(quiet
          ? [
              `  if grep -qxF -- "$LINE" <<< "$QUIET_LINES"; then`,
              `    # A quiet verdict stays quiet: the same check run the post step would write.`,
              `    jq -n --arg name "$VERDICT_CHECK" --arg sha "$SHA" --arg ext "gp-foundry:verdict:$NODE:$SHA$DIFF_EXT_SEP$HASH" \\`,
              `      --arg title "${QUIET_TITLE_PREFIX}\${LINE#"${VERDICT_PREFIX} "}" --arg summary "$TEXT" \\`,
              `      '{name: $name, head_sha: $sha, status: "completed", conclusion: "success", external_id: $ext, output: {title: $title, summary: $summary}}' > "$PAYLOAD"`,
              `    if GH_TOKEN="$POST_TOKEN" gh api --method POST "repos/$GITHUB_REPOSITORY/check-runs" --input "$PAYLOAD" > /dev/null 2> "$ERR"; then`,
              `      echo "#$NUM: carried $LINE from $OLD to $SHA as the check '$VERDICT_CHECK' — the agent is not run on this head"`,
              ...(dispatching ? [`      PR=$NUM; dispatch_to "\${QUIET_GATES:-}"; dispatch_to "\${DISPATCH_TARGETS:-}"`] : []),
              `    else`,
              `      echo "::warning::#$NUM: could not carry the verdict as a check ($(head -c 200 "$ERR" | tr '\\n\\r' '  ')) — left to the agent"`,
              `      keep "$HASH"`,
              `    fi`,
              `    continue`,
              `  fi`,
            ]
          : []),
        `  HEADING="\${POST_MARKER//<n>/$NUM}"`,
        `  HEADING="\${HEADING//<sha>/$SHA}"`,
        `  # The body ends as every verdict of this lane does: the posted trailer, then the diff marker.`,
        `  printf '%s\\n\\n### Verdict carried\\n\\n%s\\n\\n%s\\n\\n%s%s:%s -->\\n%s%s:%s -->\\n%s' \\`,
        `    "$HEADING" "$TEXT" "$LINE" "$CARRIED_PREFIX" "$NODE" "$OLD" "$POSTED_PREFIX" "$NODE" "$SHA" "$STAMP" \\`,
        `    | jq -Rs --arg sha "$SHA" '{commit_id: $sha, event: "COMMENT", body: .}' > "$PAYLOAD"`,
        `  if GH_TOKEN="$POST_TOKEN" gh api --method POST "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews" --input "$PAYLOAD" > /dev/null 2> "$ERR"; then`,
        `    echo "#$NUM: carried $LINE from $OLD to $SHA — the agent is not run on this head"`,
        ...(targets.length ? [`    PR=$NUM; dispatch_to "$DISPATCH_TARGETS"`] : []),
        `  else`,
        `    echo "::warning::#$NUM: could not post the carried verdict ($(head -c 200 "$ERR" | tr '\\n\\r' '  ')) — left to the agent"`,
        `    keep "$HASH"`,
        `  fi`,
        `done < <(jq -r '.[] | "\\(.number) \\(.sha) \\(.since // "-")"' <<< "$PRS")`,
        `{ echo "prs=$OUT"; echo "count=$(jq 'length' <<< "$OUT")"; } >> "$GITHUB_OUTPUT"`,
      ].join("\n"),
    }),
  );

  return {
    jobId: carryJobId(node),
    name: `${node.id} carry verdicts`,
    displayName: `${node.id} carry`,
    needs: [input],
    if: `needs.${input}.outputs.count != '0'`,
    permissions: {
      contents: "read",
      "pull-requests": writesWithGithubToken ? "write" : "read",
      ...(quiet ? { checks: writesWithGithubToken ? ("write" as const) : ("read" as const) } : {}),
      ...(dispatching ? { actions: "write" as const } : {}),
    },
    timeoutMinutes: 10,
    outputs: { prs: "${{ steps.carry.outputs.prs }}", count: "${{ steps.carry.outputs.count }}" },
    steps,
  };
}
