/**
 * post="review": the step that posts the review an agent PRINTED. The agent ends
 * its final message with one fenced json block; this step extracts the last one
 * (or, with no fence, a bare object at the end of the output), validates it, prepends the idempotency heading, sets commit_id to the head and
 * POSTs it with the lane's token. Generated from one script so the compiled
 * workflow and the tests run the same text.
 */
import type { EmitContext, StepSpec } from "../ir/types.js";
import { carriesVerdicts, VERDICT_DIFF_MARKER_PREFIX, VERDICT_DIFF_EXTERNAL_ID_SEP } from "./attrs.js";
import { IS_VERDICT_JQ, POSTED_MARKER_PREFIX, dispatchTargetsOf, isSweep, postsReview, quietNudgedGatesOf, quietVerdictsOf, rereviewLabelOf, parsePostMarker, DEFAULT_POST_MARKER, verdictLinesOf } from "./attrs.js";
import { runStep, tokenExpr } from "./steps.js";
import { LABEL_EVENTS_JQ } from "../shared/rereview.js";
import { QUIET_CHECK_JQ, QUIET_TITLE_PREFIX, VERDICT_PREFIX } from "../shared/verdicts.js";
import { resolveAuth } from "../auth/auth.js";

const SCRIPT = `set -euo pipefail
# post="review": the agent printed its review; this step posts it with the lane's
# token. The agent's output is DATA — nothing here evaluates it, and it reaches gh
# only as a JSON file built by jq.
preview() { head -c 200 "$STDOUT_FILE" | tr '\\n\\r' '  '; }
# One line in the job summary saying what became of the review, under the agent's
# output: a link to it when posted, and a plain statement when not — so nobody
# has to read the log to learn whether the text above ever reached the PR.
note() { if [ -n "\${GITHUB_STEP_SUMMARY:-}" ]; then printf '\\n%s\\n' "$1" >> "$GITHUB_STEP_SUMMARY"; fi; }
if [ -z "\${STDOUT_FILE:-}" ] || [ ! -s "$STDOUT_FILE" ]; then
  echo "::warning::the agent printed nothing — no review posted"
  note "_No review was posted: the agent printed nothing._"
  exit 0
fi

# The LAST fenced json block in the output. A json string cannot hold a raw
# newline, so a fence inside the review's own markdown never closes this block.
BLOCK=$(awk '
  /^[ \\t]*\`\`\`[ \\t]*json[ \\t]*$/ { inb = 1; buf = ""; next }
  inb && /^[ \\t]*\`\`\`[ \\t]*$/ { inb = 0; last = buf; found = 1; next }
  inb { buf = buf $0 "\\n" }
  END { if (found) printf "%s", last }' "$STDOUT_FILE")

# No fence: fall back to a BARE object at the end of the output, which models
# print often enough. It ends on the last line ending in "}" (anything after it
# is ignored) and starts on a line beginning with "{"; the start is the latest
# such line from which the slice parses as exactly one object with a string
# body. A line inside a pretty-printed object (a comment's "{") leaves the rest
# of the object behind it, so it never parses alone and the scan moves up. A
# fenced block, when there is one, always wins.
if [ -z "$BLOCK" ]; then
  END_LINE=$(awk '/}[ \\t\\r]*$/ { e = NR } END { print e + 0 }' "$STDOUT_FILE")
  if [ "$END_LINE" -gt 0 ]; then
    for START in $(awk -v e="$END_LINE" 'NR <= e && /^[ \\t]*[{]/ { print NR }' "$STDOUT_FILE" | tail -n 200 | sort -rn); do
      SLICE=$(sed -n "\${START},\${END_LINE}p" "$STDOUT_FILE")
      if jq -se 'length == 1 and (.[0] | type == "object" and (.body | type) == "string")' <<< "$SLICE" > /dev/null 2>&1; then
        BLOCK=$SLICE
        echo "::notice::no fenced json block in the agent's output — using the bare JSON object at its end"
        break
      fi
    done
  fi
fi
if [ -z "$BLOCK" ]; then
  echo "::warning::no review in the agent's output: neither a fenced json block nor a bare JSON object with a string body at its end — nothing posted. It began: $(preview)"
  note "_No review was posted: the agent's output held no review block._"
  exit 0
fi

ERR=$(mktemp)
if ! REVIEW=$(jq -c '
  def fail(m): error(m);
  if type != "object" then fail("the block is not a JSON object") else . end
  | if ((.body | type) != "string") or ((.body | length) == 0) then fail("body must be a non-empty string") else . end
  | if (.event // "COMMENT") != "COMMENT" then fail("event must be COMMENT") else . end
  | (.comments // []) as $c
  | if ($c | type) != "array" then fail("comments must be an array") else . end
  | if any($c[]; (type != "object") or ((.path | type) != "string") or ((.line | type) != "number")
        or (.line != (.line | floor)) or (.line < 1) or ((.body | type) != "string"))
    then fail("each comment needs a string path, a positive integer line and a string body") else . end
  | {body, event: "COMMENT", comments: [$c[] | {path, line, side: (if .side == "LEFT" then "LEFT" else "RIGHT" end), body}]}
' <<< "$BLOCK" 2> "$ERR"); then
  echo "::warning::the review block is not a valid review — nothing posted: $(head -c 300 "$ERR" | tr '\\n\\r' '  ')"
  note "_No review was posted: the review block was not valid._"
  exit 0
fi

# A verdict lane's review IS its verdict: the last visible line must be one of
# the exact verdict lines, or the sweep and the gate would read it differently.
if [ "$REQUIRE_VERDICT" = "true" ] && ! jq -e '__IS_VERDICT_JQ__' <<< "$REVIEW" > /dev/null; then
  echo "::warning::the review's last line is not one of the verdict lines ($(tr '\\n' '|' <<< "$VERDICT_LINES")) — nothing posted"
  note "_No review was posted: its last line is not one of the verdict lines._"
  exit 0
fi

# Idempotency: has THIS lane already posted on this head? Each review this step
# posts ends with a hidden marker naming the lane and the head, and that marker
# is what a re-run looks for. Several lanes post as one bot, often under one
# heading, so neither the heading nor the shape of the review says whose it is:
# a reviewer's review must not silence an approver, and a reviewer that posts
# its own verdict must still recognize its own review on a re-run.
#
# A review with no posted marker at all predates the marker. For those the old
# test stands in: the heading on line 1 — and, on a verdict lane, only a review
# that is itself a verdict, so a plain review under the same heading cannot
# stop the verdict being posted.
#
# A re-review request (the re-review label) asks for a FRESH review of the same
# head: a review posted before the label was last added no longer counts.
MARKER="\${POST_MARKER//<n>/$PR}"
MARKER="\${MARKER//<sha>/$HEAD_SHA}"
POSTED="$POSTED_PREFIX$NODE:$HEAD_SHA -->"
SINCE=""
if [ -n "\${REREVIEW_LABEL:-}" ]; then
  # Only a PR that carries the label has a request to answer.
  if ! LABELS=$(gh api "repos/$GITHUB_REPOSITORY/issues/$PR/labels?per_page=100" --paginate --jq '.[].name'); then
    echo "::warning::could not read the PR's labels — any re-review request is left for the next run"
  elif grep -qxF -- "$REREVIEW_LABEL" <<< "$LABELS"; then
    # The request time: the label's latest event in the API's (chronological)
    # order, if that is a "labeled" one. See src/shared/rereview.ts.
    if LAST_EVENT=$(gh api "repos/$GITHUB_REPOSITORY/issues/$PR/events?per_page=100" --paginate --jq '__LABEL_EVENTS_JQ__' | tail -n 1); then
      case "$LAST_EVENT" in
        *" labeled") SINCE="\${LAST_EVENT%% *}" ;;
        # On, but undateable: the request stands; nothing earlier answers it.
        *) SINCE="9999" ;;
      esac
    else
      # The label is on but its history is unreadable: post. The worst case is
      # the review posted twice on a re-run, not a request dropped.
      echo "::warning::could not read the PR's label history — posting without the re-review check"
      SINCE="9999"
    fi
  fi
fi
export MARKER POSTED SINCE
if ! EXISTING=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews?per_page=100" --paginate --jq '
  [.[] | select(.user.login == env.BOT_LOGIN and .commit_id == env.HEAD_SHA)
   | select(env.SINCE == "" or (.submitted_at // "") > env.SINCE)
   | (.body // "") as $b
   | select(($b | contains(env.POSTED))
       or ((($b | contains(env.POSTED_PREFIX)) | not)
           and ((($b | split("\\n") | .[0]) // "" | gsub("^\\\\s+|\\\\s+$"; "")) == env.MARKER)
           and (env.REQUIRE_VERDICT != "true" or __IS_VERDICT_JQ__)))] | length' \\
  | awk '{s+=$1} END {print s+0}'); then
  echo "::error::could not read the PR's reviews — not posting, so a re-run cannot post the review twice"
  exit 1
fi
__QUIET_EXISTING__
if [ "$EXISTING" != "0" ]; then
  echo "$NODE has already posted its review on $HEAD_SHA — not posting it again"
  note "_The review for this head was already posted; nothing new was posted._"
  exit 0
fi

__CARRY_STAMP__
PAYLOAD=$(mktemp)
jq -c --arg sha "$HEAD_SHA" --arg head "$MARKER" \\
  '{commit_id: $sha, event, body: ($head + "\\n\\n" + .body), comments}' <<< "$REVIEW" > "$PAYLOAD"
# The posted marker goes on last, after any reshaping of the body below: it is
# an HTML comment, which every verdict test ignores, so a verdict line above it
# is still the review's last visible line.
RESP=$(mktemp)
post() {
  jq -c --arg m "$POSTED" '.body += "\\n\\n" + $m' "$1" > "$1.out"
  gh api --method POST "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews" --input "$1.out" > "$RESP" 2> "$ERR"
}
# Why a post failed, on one line. gh prints only "gh: <status> (HTTP <code>)" on
# stderr; GitHub's error body, with the reason, goes to stdout ($RESP).
why() {
  local detail
  detail=$(jq -r 'if type == "object" then [(.message // empty), ((.errors // [])[] | if type == "string" then . else (.message // tojson) end)] | join(" — ") else tojson end' "$RESP" 2> /dev/null) \\
    || detail=$(head -c 300 "$RESP")
  printf '%s %s' "$(head -c 200 "$ERR")" "$detail" | tr '\\n\\r' '  ' | head -c 500 || true
}
# The review's own URL, from the API's response, for the job summary.
posted_note() {
  URL=$(jq -r '.html_url // empty' "$RESP" 2> /dev/null || true)
  if [ -n "$URL" ]; then note "**Review posted:** $URL"; else note "**Review posted** on $HEAD_SHA."; fi
}
__DISPATCH_FN__
# Move inline findings into the body, as a list before the verdict line (on a
# verdict lane) or at the end. $2 is a JSON array of the paths whose comments
# stay inline, or null to move every one. Nothing to move leaves the review as it is.
flatten() {
  jq -c --argjson rv "$([ "$REQUIRE_VERDICT" = "true" ] && echo true || echo false)" --argjson keep "$2" '
    def kept: $keep != null and (.path as $p | $keep | any(. == $p));
    [.comments[] | select(kept | not)] as $moved
    | if ($moved | length) == 0 then . else
        ("### Findings on unchanged lines\\n\\n" + ([$moved[] | "- \`\\(.path):\\(.line)\` — \\(.body | gsub("\\n"; " "))"] | join("\\n"))) as $f
        | (.body | sub("\\\\s+$"; "") | split("\\n")) as $l
        | .body = ((if $rv then ($l[:-1] + [$f, ""] + $l[-1:]) else ($l + ["", $f]) end) | join("\\n"))
        | .comments = [.comments[] | select(kept)]
      end' "$1"
}

__QUIET_POST__
# GitHub rejects the whole review when one inline comment is on a file outside
# the PR's diff. Move those into the body before posting, from one read of the
# changed files. If that read fails, post as is: the 422 retry below still holds.
if [ "$(jq '.comments | length' "$PAYLOAD")" != "0" ]; then
  if FILES=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/files?per_page=100" --paginate --jq '.[].filename' 2> "$ERR" \\
      | jq -R -s -c 'split("\\n") | map(select(length > 0))'); then
    flatten "$PAYLOAD" "$FILES" > "$PAYLOAD.post"
    MOVED=$(( $(jq '.comments | length' "$PAYLOAD") - $(jq '.comments | length' "$PAYLOAD.post") ))
    if [ "$MOVED" != "0" ]; then
      echo "::notice::$MOVED inline comment(s) on files outside the PR's diff — posting them in the body instead"
    fi
  else
    echo "::warning::could not read the PR's changed files ($(head -c 200 "$ERR" | tr '\\n\\r' '  ')) — posting the inline comments as they are"
    cp "$PAYLOAD" "$PAYLOAD.post"
  fi
else
  cp "$PAYLOAD" "$PAYLOAD.post"
fi
if post "$PAYLOAD.post"; then
  echo "posted the review on $HEAD_SHA"
  posted_note
  __DISPATCH_CALL__
  exit 0
fi

# A comment on a changed file but a line outside its hunks still gets the whole
# review rejected with a 422, and GitHub does not say which comment. Retry once
# with every inline finding moved into the body (built from the original, so the
# body holds one list). Any 422 with inline comments retries, whatever its
# wording ("Line could not be resolved", "Path could not be resolved", "must be
# part of the diff", ...): the retry posts the same findings unanchored, so the
# worst case is one more rejected POST. A 422 with no inline comments has
# nothing to move and fails below.
if grep -qs "HTTP 422" "$ERR" "$RESP" && [ "$(jq '.comments | length' "$PAYLOAD.post")" != "0" ]; then
  echo "::warning::GitHub rejected an inline comment ($(why)) — posting the findings in the body instead"
  flatten "$PAYLOAD" null > "$PAYLOAD.flat"
  if post "$PAYLOAD.flat"; then
    echo "posted the review on $HEAD_SHA, with its inline findings in the body"
    posted_note
    __DISPATCH_CALL__
    exit 0
  fi
fi
echo "::error::could not post the review: $(why)"
note "_No review was posted: GitHub rejected it. See the job log._"
exit 1
`;

/**
 * quiet_verdicts=: the lane's earlier quiet verdict on this head (a check run from
 * the harness App, after any re-review request) counts as posted, like a review.
 */
const QUIET_EXISTING = `# quiet_verdicts: a verdict delivered as a check run counts as posted too — this
# lane's check on this head, from the harness App, after any re-review request.
if ! QUIET_EXISTING=$(gh api "repos/$GITHUB_REPOSITORY/commits/$HEAD_SHA/check-runs?check_name=$(jq -rn --arg n "$VERDICT_CHECK" '$n | @uri')&filter=all&per_page=100" --paginate --jq '
  [.check_runs[] | select(__QUIET_CHECK_JQ__)] | length' \\
  | awk '{s+=$1} END {print s+0}'); then
  echo "::error::could not read the head's check runs — not posting, so a re-run cannot deliver the verdict twice"
  exit 1
fi
EXISTING=$((EXISTING + QUIET_EXISTING))
`;

/**
 * quiet_verdicts=: a quiet verdict is delivered as a completed check run on the
 * head instead of a review. The title is built from the verdict line itself (the
 * body's last visible line, which IS_QUIET_JQ matched); the summary is the
 * visible body above it, with any inline findings listed after it. Signed by the
 * lane's token — the harness App's. If that token's App is not the one every
 * reader trusts (identity.bot_login), nobody would see the check: post a review.
 */
const QUIET_POST = `# quiet_verdicts: a verdict that needs nothing from the author is delivered as a
# check run on the head, owned by the harness App — no timeline entry, no
# notification. The gate and the sweep read it like a verdict review.
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
QUIET_OK=""
if jq -e '__IS_QUIET_JQ__' <<< "$REVIEW" > /dev/null; then
  if [ -n "\${MINTED_APP:-}" ] && [ "$(lower "$MINTED_APP")" != "$(lower "$BOT_APP")" ]; then
    echo "::warning::the lane's token belongs to the App '$MINTED_APP', but identity.bot_login names '$BOT_APP' — no reader would trust its check, so the verdict is posted as a review"
  else
    QUIET_OK=1
  fi
fi
if [ -n "$QUIET_OK" ]; then
  QUIET=$(mktemp)
  jq -c --arg name "$VERDICT_CHECK" --arg sha "$HEAD_SHA" --arg ext "gp-foundry:verdict:$NODE:$HEAD_SHA__CARRY_EXT__" '
    (.body | gsub("<!--[\\\\s\\\\S]*?-->"; "") | split("\\n") | map(sub("\\\\s+$"; ""))) as $l
    | ([$l | to_entries[] | select(.value | test("\\\\S")) | .key] | last) as $i
    | ($l[$i] | gsub("^\\\\s+|\\\\s+$"; "")) as $v
    | ($l[:$i] | join("\\n") | sub("\\\\s+$"; "")) as $above
    | [(.comments // [])[] | "- \`\\(.path):\\(.line)\` — \\(.body | gsub("\\n"; " "))"] as $f
    | (if ($f | length) == 0 then $above
       else ($above + (if ($above | length) > 0 then "\\n\\n" else "" end) + "### Findings\\n\\n" + ($f | join("\\n"))) end) as $b
    | {name: $name, head_sha: $sha, status: "completed", conclusion: "success", external_id: $ext,
       output: {title: ("__QUIET_TITLE_PREFIX__" + ($v | ltrimstr("__VERDICT_PREFIX__") | gsub("^\\\\s+"; ""))),
                summary: (if ($b | length) == 0 then "(no findings)" else $b[0:65000] end)}}' <<< "$REVIEW" > "$QUIET"
  if gh api --method POST "repos/$GITHUB_REPOSITORY/check-runs" --input "$QUIET" > "$RESP" 2> "$ERR"; then
    echo "delivered the verdict on $HEAD_SHA as the check '$VERDICT_CHECK'"
    URL=$(jq -r '.html_url // empty' "$RESP" 2> /dev/null || true)
    if [ -n "$URL" ]; then note "**Verdict delivered as a check:** $URL"; else note "**Verdict delivered** as the check \\\`$VERDICT_CHECK\\\` on $HEAD_SHA."; fi
    __QUIET_DISPATCH__
    exit 0
  fi
  echo "::error::could not deliver the verdict as a check: $(why)"
  note "_No verdict was delivered: GitHub rejected the check run. See the job log._"
  exit 1
fi
`;

/**
 * dispatch= (and the quiet verdict's gate nudge): start each target workflow now
 * rather than at its next scheduled run, with the job's own GITHUB_TOKEN — the one
 * token whose workflow_dispatch starts a run. Best effort: a failed dispatch is a
 * warning; the target's own schedule still runs it.
 */
export const DISPATCH_FN = `# dispatch=: wake each target workflow now, rather than at its next scheduled
# run. One "<workflow file> <pr|->" per line; pr passes this PR as the \`pr\`
# input. Best effort: the target's own schedule still runs it.
dispatch_to() {
  local WF WITH
  while read -r WF WITH; do
    [ -n "$WF" ] || continue
    local ARGS=(-f ref="$BASE_BRANCH")
    if [ "$WITH" = "pr" ]; then ARGS+=(-f "inputs[pr]=$PR"); fi
    if GH_TOKEN="$DISPATCH_TOKEN" gh api --method POST "repos/$GITHUB_REPOSITORY/actions/workflows/$WF/dispatches" "\${ARGS[@]}" > /dev/null 2> "$ERR"; then
      if [ "$WITH" = "pr" ]; then echo "started $WF for #$PR"; else echo "started $WF"; fi
    else
      echo "::warning::could not start $WF ($(head -c 200 "$ERR" | tr '\\n\\r' '  ')) — its own schedule will run it"
    fi
  done <<< "$1"
}
`;

/**
 * The workflows a post step wakes after it delivers (dispatch=), and — for a
 * quiet verdict only — the gates it nudges. Each as `<file> <pr|->` lines.
 */
export function postDispatchTargets(ctx: EmitContext): { targets: string[]; quietGates: string[] }["targets"] {
  return postDispatch(ctx).all;
}
/**
 * carry_verdicts= (#66 F): the verdict records the hash of the diff it was given
 * on, so a later head with the same diff can carry it. The hash comes from the
 * carry job (trusted code, from the API), never from the agent; anything that
 * is not 64 hex digits is recorded as "none". The marker is ALWAYS appended, and
 * last: a body an agent wrote can then never supply the marker a reader takes.
 */
const CARRY_STAMP = `# carry_verdicts: record the diff this verdict was given on (see the carry job).
case "\${DIFF_HASH:-}" in *[!0-9a-f]*|"") DIFF_HASH="" ;; esac
if [ "\${#DIFF_HASH}" != "64" ]; then DIFF_HASH=""; fi
DIFF_EXT="\${DIFF_HASH:+$DIFF_EXT_SEP$DIFF_HASH}"
POSTED="$POSTED"$'\\n'"$DIFF_PREFIX$NODE:\${DIFF_HASH:-none} -->"
`;

/** What a delivered verdict wakes: the dispatch= targets, and (a quiet one only) the gates it nudges. */
export function postDispatchParts(ctx: EmitContext): { targets: string[]; quietGates: string[] } {
  const d = postDispatch(ctx);
  return { targets: d.targets, quietGates: d.quietGates };
}

/** The dispatch= targets alone, as `<file> <pr|->` lines: what any posted review of this lane wakes. */
export function postedDispatchTargets(ctx: EmitContext): string[] {
  return postDispatch(ctx).targets;
}
function postDispatch(ctx: EmitContext): { targets: string[]; quietGates: string[]; all: string[] } {
  if (!postsReview(ctx.node)) return { targets: [], quietGates: [], all: [] };
  const nodes = ctx.nodes ?? [];
  const targets = dispatchTargetsOf(ctx.node, nodes).map((t) => `${t.workflow} ${t.withPr ? "pr" : "-"}`);
  const quiet = isSweep(ctx.node) ? quietVerdictsOf(ctx.node, ctx.config) : undefined;
  const named = new Set(targets.map((t) => t.split(" ")[0]));
  const quietGates = quiet ? quietNudgedGatesOf(nodes, ctx.config).map((g) => `${g.id}.yml pr`).filter((t) => !named.has(t.split(" ")[0])) : [];
  return { targets, quietGates, all: [...new Set([...targets, ...quietGates])] };
}

/** The post step: after run-agent (`id: agent`), only when the agent succeeded. */
export function postReviewStep(
  ctx: EmitContext,
  opts: { prNumber: string; headSha: string; verdictLane: boolean },
): StepSpec {
  const quiet = opts.verdictLane ? quietVerdictsOf(ctx.node, ctx.config) : undefined;
  const dispatch = postDispatch(ctx);
  const dispatching = dispatch.all.length > 0;
  const carry = opts.verdictLane && carriesVerdicts(ctx.node, ctx.config);
  let marker = DEFAULT_POST_MARKER;
  try {
    marker = parsePostMarker(ctx.node);
  } catch {
    // malformed: validate() reports it; the default keeps the step idempotent
  }
  return runStep({
    name: "Post the review",
    if: "${{ success() }}",
    env: {
      GH_TOKEN: tokenExpr(ctx),
      NODE: ctx.node.id,
      POSTED_PREFIX: POSTED_MARKER_PREFIX,
      PR: opts.prNumber,
      HEAD_SHA: opts.headSha,
      STDOUT_FILE: "${{ steps.agent.outputs.stdout-file }}",
      BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
      POST_MARKER: marker,
      REQUIRE_VERDICT: String(opts.verdictLane),
      VERDICT_LINES: verdictLinesOf(ctx.config),
      ...(rereviewLabelOf(ctx.config) ? { REREVIEW_LABEL: rereviewLabelOf(ctx.config)! } : {}),
      ...(quiet
        ? {
            QUIET_LINES: quiet.lines,
            VERDICT_CHECK: quiet.check,
            BOT_APP: quiet.app,
            // The App the lane's token actually belongs to: a check it creates is owned by it.
            ...(resolveAuth(ctx.config).mode === "app" ? { MINTED_APP: "${{ steps.app-token.outputs.app-slug }}" } : {}),
          }
        : {}),
      // carry_verdicts=: the hash of the diff this head was selected with, computed by the carry job.
      ...(carry ? { DIFF_HASH: "${{ matrix.pr.diff_hash }}", DIFF_PREFIX: VERDICT_DIFF_MARKER_PREFIX, DIFF_EXT_SEP: VERDICT_DIFF_EXTERNAL_ID_SEP } : {}),
      ...(dispatch.targets.length ? { DISPATCH_TARGETS: dispatch.targets.join("\n") } : {}),
      ...(dispatch.quietGates.length ? { QUIET_GATES: dispatch.quietGates.join("\n") } : {}),
      ...(dispatching ? { DISPATCH_TOKEN: "${{ github.token }}", BASE_BRANCH: ctx.config.repo.base_branch } : {}),
    },
    // Off, the quiet blocks vanish with their lines: the script is byte-identical.
    run: SCRIPT.replace("__QUIET_EXISTING__\n", () => (quiet ? QUIET_EXISTING : ""))
      .replace("__QUIET_POST__\n", () => (quiet ? QUIET_POST : ""))
      // Off, the stamp vanishes with its line: the script is byte-identical.
      .replace("__CARRY_STAMP__\n", () => (carry ? CARRY_STAMP : ""))
      .replace("__CARRY_EXT__", () => (carry ? "$DIFF_EXT" : ""))
      .replace("__DISPATCH_FN__\n", () => (dispatching ? DISPATCH_FN : ""))
      .replace(/^[ \t]*__QUIET_DISPATCH__\n/m, (line) =>
        dispatching
          ? [
              `    # A check run starts no gate run (a review would, by its event): nudge the`,
              `    # gates to evaluate this PR now, and wake the dispatch= targets. Best effort.`,
              `    dispatch_to "\${QUIET_GATES:-}"`,
              `    dispatch_to "\${DISPATCH_TARGETS:-}"`,
              ``,
            ].join("\n")
          : "")
      .replace(/^[ \t]*__DISPATCH_CALL__\n/gm, (line) => (dispatch.targets.length ? line.replace("__DISPATCH_CALL__", 'dispatch_to "$DISPATCH_TARGETS"') : ""))
      .replaceAll("__IS_QUIET_JQ__", () => IS_VERDICT_JQ.replace("env.VERDICT_LINES", "env.QUIET_LINES"))
      .replaceAll("__QUIET_CHECK_JQ__", () => QUIET_CHECK_JQ)
      .replaceAll("__QUIET_TITLE_PREFIX__", () => QUIET_TITLE_PREFIX)
      .replaceAll("__VERDICT_PREFIX__", () => VERDICT_PREFIX)
      .replaceAll("__IS_VERDICT_JQ__", () => IS_VERDICT_JQ)
      .replaceAll("__LABEL_EVENTS_JQ__", () => LABEL_EVENTS_JQ),
  });
}

/** What the agent is told about handing back its review (run-agent's output-contract). */
export function reviewOutputContract(ctx: EmitContext, verdictLane: boolean): string {
  const lines = verdictLinesOf(ctx.config).split("\n");
  return [
    "Do not post anything to GitHub yourself, and do not run `gh`: a workflow step posts your review for you.",
    "End your final message with exactly one fenced code block tagged `json` holding one object:",
    "",
    "```json",
    '{"body": "<the whole review, in markdown>", "comments": [{"path": "src/file.ts", "line": 42, "side": "RIGHT", "body": "<one finding>"}], "event": "COMMENT"}',
    "```",
    "",
    "- `body`: the review. Do not add a heading with the PR number or commit; the step adds it.",
    "- `comments`: optional inline findings, each on a line of the diff (`side` RIGHT is the new file, LEFT the old). Use `[]` for none.",
    '- `event`: always `"COMMENT"`. Do not include a `commit_id`; the step sets it to the head you reviewed.',
    ...(verdictLane
      ? [`- The LAST line of \`body\` must be exactly one of: ${lines.map((l) => `\`${l}\``).join(", ")}. Anything else, and nothing is posted.`]
      : []),
    "The fence is required: a bare object at the very end is accepted as a fallback, but always use the fence.",
    "If the block is missing or is not valid JSON, nothing is posted.",
  ].join("\n");
}
