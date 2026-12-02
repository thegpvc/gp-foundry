/**
 * rule_verdicts= (#66): the `<node>_rules` job of a verdict lane.
 *
 * It runs between the sweep's select job and the lane. For each head the select
 * job chose it asks the merge-gate action (mode rule-verdicts) whether the merge
 * policy already hands the change to a person — a protected path, the size
 * limit — and, where it does, posts the lane's ESCALATE verdict with the rule as
 * the reason. The lane (the agent) then runs only on the heads that are left.
 *
 * What decides is never the PR's to choose:
 *   - the policy file is checked out from the BASE branch, as the gate reads it
 *     — in a run a pull_request event started the default checkout would be the
 *     PR's own merge commit, and a PR could then loosen the rule that judges it;
 *   - a vendored merge-gate action comes from that same checkout;
 *   - the verdict's text is built from the policy and from counts; no file name,
 *     title or other PR text reaches it, or any script's text.
 *
 * The gate still enforces the same clauses on every head, whatever is posted
 * here: this job only spares the agent run that would have restated them.
 *
 * No agent has judged a head this job decides. The gate therefore clears a rule
 * verdict only on a PERSON's sign-off of its clause's handoff (or, like any
 * ESCALATE, a person's sign-off under agent-escalate) — never on another App's
 * approval, which is enough only after an agent's own APPROVE.
 */
import type { EmitContext, StepSpec, WorkflowJobFragment } from "../ir/types.js";
import { parseVerdictWords, verdictLine } from "../shared/verdicts.js";
import { DEFAULT_POST_MARKER, POSTED_MARKER_PREFIX, RULE_VERDICT_MARKER_PREFIX, parsePostMarker, preJobId, ruleVerdictsOf, rulesJobId } from "./attrs.js";
import { DISPATCH_FN, postedDispatchTargets } from "./post-review.js";
import { appTokenStep, resolveFile, runStep, tokenExpr } from "./steps.js";

/**
 * The merge policy (and, vendored, the merge-gate action), checked out from the
 * BASE branch — on every trigger, never the PR's copy. Shared by the rules job
 * and the carry job, which ask the same action about the same policy.
 */
export function policyCheckoutStep(ctx: EmitContext, policyPath: string): StepSpec {
  const vendored = ctx.config.runtime?.mode === "vendored";
  // Cone mode takes directories; a file at the repo root is always checked out.
  const dirs = [policyPath.includes("/") ? policyPath.slice(0, policyPath.lastIndexOf("/")) : "", vendored ? ".github/actions/merge-gate" : ""].filter(Boolean);
  return {
    uses: "actions/checkout@v5",
    name: "Checkout the merge policy (base branch)",
    with: {
      ref: ctx.config.repo.base_branch,
      ...(dirs.length ? { "sparse-checkout": dirs.join("\n") } : {}),
      "fetch-depth": 1,
      token: "${{ github.token }}",
      "persist-credentials": false,
    },
  };
}

/**
 * Vendored mode, before the harness is on the base branch — the PR that
 * installs it. The checkout above then holds no `.github/actions/merge-gate`
 * (and no policy), and a `uses: ./.github/actions/merge-gate` step would fail
 * the job and with it skip the lane. So a probe step looks first, and the
 * action step runs only when both are there. When they are not, the job decides
 * nothing and succeeds, and every selected head goes on to the lane's agent —
 * what a missing policy already means in pinned mode. It never falls back to the
 * PR's copy of the action or the policy: nothing but the base branch is checked out.
 *
 * Pinned mode needs none of it (the action is not a local path, and reports a
 * missing policy itself): `step` and `ready` are then undefined and `bail` empty.
 */
export function harnessProbe(
  ctx: EmitContext,
  policyPath: string,
  what: string,
): { step?: StepSpec; ready?: string; env: Record<string, string>; bail: (passThrough: string) => string[] } {
  if (ctx.config.runtime?.mode !== "vendored") return { env: {}, bail: () => [] };
  return {
    step: runStep({
      id: "harness",
      name: "Is the harness on the base branch yet?",
      env: { POLICY: policyPath },
      run: [
        `# Only what the checkout above took from the BASE branch is looked at.`,
        `if [ -f .github/actions/merge-gate/action.yml ] && [ -f "$POLICY" ]; then`,
        `  echo "ready=true" >> "$GITHUB_OUTPUT"`,
        `else`,
        `  echo "::notice::the base branch has no vendored merge-gate action or no merge policy ($POLICY) yet — ${what}. This only happens while the harness itself is being installed."`,
        `  echo "ready=false" >> "$GITHUB_OUTPUT"`,
        `fi`,
      ].join("\n"),
    }),
    ready: "${{ steps.harness.outputs.ready == 'true' }}",
    env: { HARNESS_READY: "${{ steps.harness.outputs.ready }}" },
    bail: (passThrough) => [
      `# The harness is not on the base branch yet (see the step above): decide nothing,`,
      `# and hand the lane every head that was selected.`,
      `if [ "\${HARNESS_READY:-}" != "true" ]; then`,
      `  ALL="\${${passThrough}:-[]}"`,
      `  { echo "prs=$ALL"; echo "count=$(jq 'length' <<< "$ALL")"; } >> "$GITHUB_OUTPUT"`,
      `  exit 0`,
      `fi`,
    ],
  };
}

export function emitSweepRules(ctx: EmitContext): WorkflowJobFragment | undefined {
  const node = ctx.node;
  const rv = ruleVerdictsOf(node, ctx.nodes ?? []);
  if (!rv) return undefined;
  const select = preJobId(node);
  const policyPath = resolveFile(ctx, rv.policy);
  let escalate: string;
  try {
    escalate = parseVerdictWords(ctx.config.verdicts).escalate;
  } catch {
    escalate = parseVerdictWords(undefined).escalate; // malformed: validate() reports it
  }
  let marker = DEFAULT_POST_MARKER;
  try {
    marker = parsePostMarker(node);
  } catch {
    // malformed: validate() reports it
  }
  const targets = postedDispatchTargets(ctx);
  const writesWithGithubToken = tokenExpr(ctx) === "${{ github.token }}";

  const steps: StepSpec[] = [];
  const app = appTokenStep(ctx, { "pull-requests": "write" });
  if (app) steps.push(app);
  steps.push(policyCheckoutStep(ctx, policyPath));
  const probe = harnessProbe(ctx, policyPath, "no verdict is decided by rule");
  if (probe.step) steps.push(probe.step);
  steps.push({
    uses: ctx.actionRef("merge-gate"),
    id: "rules",
    ...(probe.ready ? { if: probe.ready } : {}),
    name: "Which heads does the merge policy already decide?",
    with: {
      mode: "rule-verdicts",
      rules: rv.rules.join(","),
      prs: `\${{ needs.${select}.outputs.prs }}`,
      // Reads the PRs' changed files; writes nothing.
      token: "${{ github.token }}",
      "policy-path": policyPath,
    },
  });
  steps.push(
    runStep({
      id: "post",
      name: "Post the rule-decided verdicts",
      env: {
        GH_TOKEN: tokenExpr(ctx),
        DECIDED: "${{ steps.rules.outputs.rule-decided }}",
        REMAINING: "${{ steps.rules.outputs.rule-remaining }}",
        ...(probe.step ? { ...probe.env, SELECTED: `\${{ needs.${select}.outputs.prs }}` } : {}),
        NODE: node.id,
        BOT_LOGIN: ctx.config.identity?.bot_login ?? "",
        POST_MARKER: marker,
        POSTED_PREFIX: POSTED_MARKER_PREFIX,
        RULE_PREFIX: RULE_VERDICT_MARKER_PREFIX,
        VERDICT_LINE: verdictLine(escalate),
        ...(targets.length ? { DISPATCH_TARGETS: targets.join("\n"), DISPATCH_TOKEN: "${{ github.token }}", BASE_BRANCH: ctx.config.repo.base_branch } : {}),
      },
      run: [
        `set -euo pipefail`,
        `# rule_verdicts: each head in DECIDED is one the merge policy hands to a person`,
        `# (the step above read the base branch's policy). Post the lane's escalation`,
        `# there, with the rule as the reason; the agent runs only on the rest. The`,
        `# text is built from the policy's own words and counts, never from the PR's.`,
        ...probe.bail("SELECTED"),
        `DECIDED="\${DECIDED:-[]}"`,
        `OUT="\${REMAINING:-[]}"`,
        `ERR=$(mktemp)`,
        `PAYLOAD=$(mktemp)`,
        ...(targets.length ? DISPATCH_FN.trimEnd().split("\n") : []),
        `while IFS=$'\\t' read -r NUM SHA RULE SINCE; do`,
        `  [ -n "$NUM" ] || continue`,
        `  [ "$SINCE" = "-" ] && SINCE=""`,
        `  REASON=$(jq -r --argjson n "$NUM" '[.[] | select(.number == $n) | .reason][0] // ""' <<< "$DECIDED")`,
        `  POSTED="$POSTED_PREFIX$NODE:$SHA -->"`,
        `  export SHA SINCE POSTED`,
        `  # Once per head, like the lane's own post step: its posted marker on this head`,
        `  # (since any re-review request) means the verdict is already there. Unreadable:`,
        `  # nothing is posted and the agent is not run; the next sweep selects the head again.`,
        `  if ! EXISTING=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews?per_page=100" --paginate --jq '`,
        `      [.[] | select(.user.login == env.BOT_LOGIN and .commit_id == env.SHA)`,
        `       | select(env.SINCE == "" or (.submitted_at // "") > env.SINCE)`,
        `       | select((.body // "") | contains(env.POSTED))] | length' | awk '{s+=$1} END {print s+0}'); then`,
        `    echo "::warning::#$NUM: could not read its reviews — no rule verdict posted; the next sweep tries again"`,
        `    continue`,
        `  fi`,
        `  if [ "$EXISTING" != "0" ]; then echo "#$NUM: $NODE has already posted on $SHA — not posting again"; continue; fi`,
        `  HEADING="\${POST_MARKER//<n>/$NUM}"`,
        `  HEADING="\${HEADING//<sha>/$SHA}"`,
        `  printf '%s\\n\\n### Decided by the merge policy\\n\\nThis pull request is handed to a person: %s.\\n\\nNo agent reviewed this head. The rule decides by itself, and the merge gate applies the same rule to every head.\\n\\n%s\\n\\n%s\\n%s%s:%s -->' \\`,
        `    "$HEADING" "$REASON" "$VERDICT_LINE" "$POSTED" "$RULE_PREFIX" "$NODE" "$RULE" \\`,
        `    | jq -Rs --arg sha "$SHA" '{commit_id: $sha, event: "COMMENT", body: .}' > "$PAYLOAD"`,
        `  if gh api --method POST "repos/$GITHUB_REPOSITORY/pulls/$NUM/reviews" --input "$PAYLOAD" > /dev/null 2> "$ERR"; then`,
        `    echo "#$NUM: posted $VERDICT_LINE on $SHA ($RULE) — the agent is not run on this head"`,
        ...(targets.length ? [`    PR=$NUM; dispatch_to "$DISPATCH_TARGETS"`] : []),
        `  else`,
        `    # Not posted: the head goes to the agent after all, as it would have without the rule.`,
        `    echo "::warning::#$NUM: could not post the rule verdict ($(head -c 200 "$ERR" | tr '\\n\\r' '  ')) — left to the lane's agent"`,
        `    OUT=$(jq -c --argjson n "$NUM" --argjson all "$DECIDED" '. + [$all[] | select(.number == $n) | del(.rule, .reason)]' <<< "$OUT")`,
        `  fi`,
        `done < <(jq -r '.[] | [.number, .sha, .rule, (.since // "-")] | @tsv' <<< "$DECIDED")`,
        `{ echo "prs=$OUT"; echo "count=$(jq 'length' <<< "$OUT")"; } >> "$GITHUB_OUTPUT"`,
      ].join("\n"),
    }),
  );

  return {
    jobId: rulesJobId(node),
    name: `${node.id} rule verdicts`,
    displayName: `${node.id} rules`,
    needs: [select],
    if: `needs.${select}.outputs.count != '0'`,
    permissions: {
      contents: "read",
      "pull-requests": writesWithGithubToken ? "write" : "read",
      // dispatch=: the job's own token wakes the targets after a verdict is posted.
      ...(targets.length ? { actions: "write" as const } : {}),
    },
    timeoutMinutes: 10,
    outputs: { prs: "${{ steps.post.outputs.prs }}", count: "${{ steps.post.outputs.count }}" },
    steps,
  };
}
