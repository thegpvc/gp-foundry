# merge-gate (C7)

A GitHub Action that decides whether a single PR may be auto-merged, and — when
it may not — routes it to the right agent via a label. It is a generalized,
**testable** port of the gp-dixie "Shipper" (`agent-merger.yml`), whose merge
rules previously lived in a fragile ~200-line bash script.

The gating rules are a **pure function**, `evaluateMergeGate(pr, policy) ->
{ action, code, reason, label? }`, defined in [`src/gate.ts`](./src/gate.ts) and
exhaustively unit-tested in [`src/gate.test.ts`](./src/gate.test.ts). The action
wrapper ([`src/index.ts`](./src/index.ts)) does the GitHub I/O around it: gather
facts → evaluate → merge / label / skip.

## Gates (in order)

The gate returns the **first** failing check. Ordering is cheapest / most
disqualifying first:

1. **Blocking labels** — PR carries any `blockingLabels` (e.g. `needs-human`,
   `rebase-needed`) → `skip`.
2. **Branch prefix** — head branch must start with `branchPrefix` (if set).
3. **Approval present and trusted** — `approvedAt` must be set (the wrapper
   derives it from an `APPROVED` review, or a `COMMENTED` review whose body
   matches `approvalBodyRegex`). See [Who can approve](#who-can-approve).
4. **Approval delay** — at least `approvalDelayMinutes` must have elapsed.
5. **CI passing** — the check-run rollup for the head SHA must be `passing`
   (unless `requireCi: false`). Per check, the newest attempt counts, but a
   skipped copy never replaces a run that ran: a workflow that runs once per
   event and skips its jobs on the later ones keeps the result of the run that
   executed. So a check skipped by a later event does not clear an earlier
   failure; re-run the failed run or push a new commit.
6. **Required checks** — every entry in `requiredChecks` must have reported on
   the head SHA with conclusion `success`. A check that never ran blocks the
   merge; the CI rollup above cannot do that, since it only judges the checks
   that happen to exist.

   An entry may pin the **author** as well as the name, as `<name>@<app-slug>`.
   Do that for any check that stands in for a human decision: a check-run's name
   is public, so without the pin anything able to write checks — including the
   App installation token every agent lane carries, which a job's `permissions:`
   block does *not* constrain — can publish its own approval. `gp-foundry build`
   emits the human-gate's check pinned to `@github-actions`, the app GITHUB_TOKEN
   writes as. Leave third-party CI checks unpinned.
7. **Review requests** (opt-in, `requireNoReviewRequests: true`) — no pending
   requested reviewer or team, else `review-requested`.
8. **Open review threads** (opt-in, `requireNoOpenThreads: true`) — no open
   thread, else `open-threads`. See [Open threads](#open-threads).
   Between those two, opt-in: **standing change requests**
   (`requireNoHumanChangesRequested: true`) — no person whose latest deciding
   review is "changes requested", else `changes-requested`. Without it the latest
   verdict wins, so the bot's later approval overrides a teammate's block.

<a id="escalated-heads-are-never-merged"></a>
**Escalated heads are never merged.** When the trusted reviewer's latest verdict on
the head is an escalation, the gate does not merge it in any mode (`mode: merge`,
`merge: agent-only`, `merge_bots`), even after a trusted person formally approves
that head: the reviewer asked for a person, and that person merges. A new head, or
a later verdict from the reviewer, lifts it. (Before 0.9.0 a trusted person's
approval of an escalated head let the pipeline merge its own PR.)

An **escalation label** (`escalationLabels: [...]`) is checked first, right after
blocking labels and in both lanes: a PR carrying one is never merged (`escalated`),
and in evaluate mode its check is `action_required` whether or not the approver
has given a verdict.
9. **Hand-written additions** — additions of non-`excludeGlobs` files must be
   `<= maxAdditions`, else apply `labels.needsHuman`.
10. **Protected paths** — no changed file may match `protectedPaths`, else apply
   `labels.needsHuman`. Files matching `protectedPathExcludeGlobs` (e.g. tests under a
   protected package) are left out of this check only; they still count towards
   `maxAdditions` unless `excludeGlobs` covers them too.
11. **Clean rebase** — the branch must rebase cleanly onto the base branch
   (unless `requireCleanRebase: false`), else apply `labels.rebaseNeeded`.

If all pass, the action is `merge` — of the **exact head SHA that was scored**,
passed to GitHub as the merge's `sha` guard. If the head moved in between (the
janitor's rebase sweep runs on the same cadence as this poller), GitHub rejects
the call, the PR is labeled for a rebase, and the next poll re-scores the new
head. The gate never merges a commit it did not evaluate.

Outcomes: `merge` (merge it), `label` (apply `label` and stop), `skip` (no-op).

## Who can approve

An approval is an instruction to push code to the base branch, so the gate only
counts verdicts it can attribute:

- **Formal reviews** by the bot (`botLogin` / the `bot-login` input), or by an
  author whose `author_association` is in `trustedAuthorAssociations` (default
  `OWNER`, `MEMBER`, `COLLABORATOR` — i.e. write access). A review approval is
  additionally bound to the head SHA: approve, then push, and the approval no
  longer counts.
- **Plain issue comments** are not an approval channel unless
  `allowCommentApprovals: true`. Even then they must come from a trusted author,
  and because a comment carries no SHA the only binding available is that it
  postdates the head commit — weaker than a review. Prefer leaving it off.
- **Rejections** (`CHANGES_REQUESTED`, or a body matching `rejectionBodyRegex`)
  are counted from any formal review regardless of author: a rejection can only
  ever hold a merge back, so accepting more of them is the safe direction. The
  comment channel is on or off as a whole, so a drive-by comment cannot stall
  the factory when comment approvals are disabled.

The latest verdict wins: a newer rejection invalidates an earlier approval.

## Open threads

With `requireNoOpenThreads: true` the wrapper reads the PR's review threads
(GraphQL `reviewThreads`: resolution, every comment's author, reactions on the
first comment). A thread is **open** when all of these hold:

- it is unresolved;
- its first comment is not by the PR author (a note to self never blocks);
- no later comment is by the PR author, and the author has not reacted to the
  first comment — a reply or a reaction is the author's answer, and the next
  review judges it;
- if a login in `botLogins` (e.g. `greptile-apps[bot]`, `cursor[bot]`) opened
  it, its first comment matches `botThreadBlockingRegex` (default
  `P1|High Severity`). A review bot's lower-severity thread never blocks.

Logins compare case-insensitively and with or without the `[bot]` suffix
(GraphQL drops it). A failed thread read fails closed: the PR is not evaluated
that run.

## The single gate (`merge`)

`merge: off | agent-only` is one gate for a repo where people and agents both
open pull requests. Each tick, for every PR in scope:

1. the result is worked out against the policy;
2. it is published as the check `check-name` on the PR's head;
3. with `agent-only`, a PR the pipeline **wrote** — opened by `bot-login`, every
   commit its own — is acted on: merged when ready, labelled per the policy when
   not. One merge per run.

A human-written PR gets the check and nothing else: no merge, no label, no
comment. With `agent-only` the check's text says who merges the PR and, for a
PR that is not agent-written, why not.

Scope comes from the `rollout` input (the dial in `foundry.config.yaml`), not
from a branch prefix: a draft never, a PR with the skip label never, a PR
`bot-login` opened always, another bot only if named in `authors`, then a listed
author or the opt-in label. With no rollout, every remaining PR. The policy's
`branchPrefix` clause is not applied. If the policy enables the dependabot lane,
dependabot's PRs are judged and merged on that lane as before — except one the
rollout admits through `botAuthors` while every commit on it is authored by the
bot and committed and signed by GitHub (web-flow, verified): that PR is judged on
the approver's verdict like any PR in scope (**the verdict wins** over the lane).
Any other commit on it returns it to the lane (or out of scope, without the
lane); commits that cannot be read, or 250 or more of them, leave it unevaluated
that tick. The lane's semver level reads the `updated-dependencies` block of
dependabot's own GitHub-signed commits and the title, whichever is higher.

**Who may merge.** `merge: agent-only` merges the PRs the pipeline wrote itself.
`merge-bots` (the compiler writes it from `merge_bots=`) merges the named bots'
own PRs once ready, whatever the bump level — a separate grant, independent of
`merge`. A bot in `botAuthors` that `merge-bots` does not name is never merged by
the gate: its check says a person merges it.

`check-app` names the app whose runs the gate adopts. Leave it empty when the
check is published with `GITHUB_TOKEN`; pass the harness App's slug when
`checks-token` is that App's token, so a check published by any other workflow
is never taken for the gate's.

Which app owns the check matters twice over. A `GITHUB_TOKEN` check belongs to
`github-actions`, so any workflow in the repo can publish one under the same
name — it cannot safely be a required check — and GitHub files it under whatever
Actions check suite is already on the commit, so it can show up beneath an
unrelated workflow's name. A check written with the harness's App token belongs
to that App alone. Anything that requires it downstream (another gate's
`required-checks`, a ruleset) should name it pinned to the App:
`<check name>@<app slug>`.

**When it runs.** The compiler wires the gate to evaluate one PR (`pr-number`) when
something that decides it changes — a review submitted or dismissed (the approver's
verdict among them), a label, a review request, a new commit, ready for review — and to
run a scheduled pass for what has no usable event: CI finishing, a thread resolved,
fork and Dependabot PRs.

**The harness's own lane jobs are not CI** (`lane-checks`). A verdict sweep that a
`pull_request` event starts runs its jobs as check runs on the PR's head. The compiler
passes their names (`<node> select`, `rules`, `carry`, `mark`, `explain`, and the prefix
`<node> #*` for the lane's per-PR job), and the gate leaves such runs out of the CI rollup
and the required-checks test in every state — in progress (the lane wakes the gate from
inside its own job), cancelled or failed (a superseded run stays on the head), and
successful (they are not CI having passed: a head with no other check stays "unknown").
Only runs the `github-actions` app wrote are left out, and only when their workflow run is of
one of those lanes' own workflow files (`lane-workflows`, one read per run): a CI job that
merely shares a name — `approver #99 integration tests` — still counts, as does a run whose
workflow cannot be read.

CI finishing has one supported event, for workflows GitHub Actions runs: with
`recheck_on="CI, Lint"` on the gate node, the workflow also starts on `workflow_run`
(`completed`) of those workflows, and evaluates the run's pull request
(`github.event.workflow_run.pull_requests[0]`) at once. So a verdict written before CI
ended is acted on when CI ends, not at the next tick. A run with no pull request (a
fork's, a scheduled one) is skipped, and an external CI app raises no such event: the
scheduled pass still covers both.

The pass looks only at open PRs `bot-login` has reviewed — one search, which returns the
head SHA, author and labels in the same call — plus dependabot's when the policy runs its
lane. It evaluates a window of 20 of them per tick that advances once per schedule period
(`rotation-period-seconds`, from the clock — event runs of the same workflow do not move
it), so every candidate is reached within ⌈candidates ÷ 20⌉ regular ticks, and stops
within `time-budget-seconds`. An event run evaluates only a PR into `base-branch`. If the search fails or would be truncated (over 1,000 results), the
tick evaluates nothing rather than walk every open PR.

**No result without a verdict.** A head the approver has given no verdict on gets no
check: a missing required check blocks a merge, whereas a `neutral` one would pass it
(GitHub counts `success`, `neutral` and `skipped` as passing). If a verdict is dismissed,
the result on that head goes back to in progress (a new in-progress run supersedes the
completed one). The dependabot lane needs no verdict.

**Merges.** Event runs for different PRs run in parallel, so two ready agent PRs can be
merged within seconds of each other — as GitHub's own auto-merge would. Each merge pins
the commit it evaluated; turn on "require branches to be up to date" in branch
protection if merges must be serialized against the latest base. A merge another run
already made is not reported as a rejection.

**Re-review (`rereview-label`).** While that label is on a PR, only verdicts posted after
it was last added count. Until one exists the check is put back to in progress ("Re-review
requested") and nothing is merged; once one exists the gate judges the head as usual and,
last, removes the label (its `unlabeled` event starts another gate run, which must not cancel
this one mid-merge). If the label's history cannot be read, the check is held the same way.
The token needs `issues: write` (or `pull-requests: write`) to remove it.

**Its own job** is named after its node, like every lane's (the `job-check-name` input), so
its check groups with theirs. A CI job may share that name: a `github-actions` run of it is
left out of the CI rollup only when its workflow run is of the gate's own file
(`gate-workflow`), read once per run with `actions-token` (the job's `GITHUB_TOKEN`,
`actions: read`). On the PR that adds the harness the base branch has no policy yet; an
event run there is a notice, not a failure.

`mode` (below) is the older interface and is unchanged; `merge` and `mode`
cannot both be set.

## Policy handoffs (`handoffClauses`)

Opt-in, and only for the check (`merge`, or mode evaluate). `handoffClauses:
[protected-path, too-large]` makes those clauses mean "a person should look":

- While a handoff clause is the only thing failing, the check is `action_required`
  ("A person decides: protected-path") instead of `failure`.
- A **sign-off** clears it: a standing formal `APPROVED` review of the exact head
  commit (that reviewer's latest decisive review — not dismissed, not followed by
  their own change request) from anyone other than `bot-login` — a person with a
  trusted association (`signoffAuthorAssociations`, else `trustedAuthorAssociations`, by default OWNER, MEMBER,
  COLLABORATOR), or another bot — with GitHub's own
  review decision `APPROVED`, or empty where the branch requires no review. That
  decision is how required approvals and code owners are respected. If it cannot be
  read, the handoff stays outstanding and the check says why.
- A sign-off clears **only** the handoff clauses. CI, open threads, review requests,
  change requests and holds still decide the result. An agent `ESCALATE` (a judgment
  call) and an escalation label (an explicit hold) are never cleared by it, unless
  the policy says so: see [What a sign-off clears](#what-a-sign-off-clears-signoffclears).
- The check names who signed off and on which commit, and keeps the agent's verdict.
- Merging never reads a sign-off: with `merge: agent-only` a handoff clause still
  holds the merge, and the gate posts no review of its own.

## What a sign-off clears (`signoffClears`)

Opt-in, and only for the check. The default is `signoffClears: [handoff-clauses]`:
a sign-off clears the policy handoffs above and nothing else. Two more values let
it answer an escalation, so the check stops contradicting the review once the
person the reviewer asked for has approved:

```yaml
signoff_clears: [handoff-clauses, agent-escalate]   # optionally also: escalation-label
```

- `agent-escalate` — the reviewer's `ESCALATE` on a head is answered by a sign-off
  on that head, and the sign-off stands in for the approval the reviewer withheld
  (`not-approved` is cleared with it). The rule is the handoff sign-off rule, with
  two more conditions: it has to come from a person (another bot's approval can
  sign off a policy handoff, but does not answer an escalation), and it stops
  counting when anyone requests changes after it. A new head needs a new sign-off.
  This is the sign-off's own trust rule, separate from the approval clause: with
  `trustedAuthorAssociations: []` (only the agent's verdict is an approval) a
  person can still answer an escalation, and still cannot override the agent's
  `REQUEST_CHANGES`.

  **It also clears `protected-path` and `too-large` on that head.** Those two are
  what a reviewer escalates a head for, so the person who answers the escalation
  has answered them; the check says so and names the person (`protected-path` …
  cleared by @person's sign-off of the escalation). Without this their approval
  turned the check from "a human decides" into a plain `failure`. It is a fixed
  set, those two clauses only, and it applies only to a head whose escalation a
  person signed off. On any head the reviewer did not escalate — `APPROVE`,
  `REQUEST_CHANGES`, no verdict — the two clauses decide exactly as before,
  whoever approves, so they stay the backstop for a wrong `APPROVE`:

  | Verdict on a protected-path or oversized head | No sign-off | A trusted person approves | Another App approves |
  | --- | --- | --- | --- |
  | `ESCALATE` | `action_required` | `success`, names the person | `action_required` |
  | `APPROVE` | `failure` | `failure` | `failure` |
  | `REQUEST_CHANGES` | `failure` | `failure` | `failure` |
  | none | `failure` (or `neutral`, awaiting the approver) | the same | the same |

  So listing `protected-path` / `too-large` under `handoff_clauses` is no longer
  needed for this case, and is the looser choice: a handoff clause is cleared by
  any sign-off, another App's included, whatever the reviewer's verdict — the
  `APPROVE` row becomes `action_required` / `success` / `success`. Leave them out
  of `handoff_clauses` to keep the backstop. A rule-decided `ESCALATE`
  (`rule_verdicts=`) is an `ESCALATE` like any other here, and under
  `handoff_clauses` it too needs a person: another App's approval never clears it
  (see [Rule-decided verdicts](#rule-decided-verdicts-mode-rule-verdicts)).
- `escalation-label` — a sign-off also clears an escalation label (`escalationLabels`),
  under the same two conditions as `agent-escalate`: a person's, with no change
  request from anyone after it. Left out, the label holds until it is removed,
  sign-off or not. List it when
  automation applies the label on every `ESCALATE`. It clears the label's own
  hold and nothing more: `protected-path` and `too-large` are cleared only under
  `agent-escalate`, on a head whose verdict is `ESCALATE` (above). A label on a
  head the reviewer approved, rejected or has not judged leaves those two rules
  failing, whoever signs the label off; beside an `ESCALATE` verdict they clear
  when the verdict's escalation is signed off.
- `handoff-clauses` — the handoffs. Leave it out and a sign-off no longer clears them.
  This is the one thing another bot can sign off: a formal approval of the head from
  any other App on the repo clears a handoff clause, and a later change request
  does not withdraw it (GitHub's review decision still has to be met). An
  escalation, by verdict or by label, always needs a person.

Who may sign off is `signoffAuthorAssociations`. Unset, it is
`trustedAuthorAssociations` when that names any association, else OWNER, MEMBER,
COLLABORATOR. Set it to choose who signs off separately from whose approval
satisfies the approval clause.

A sign-off clears only what is listed. CI, open threads, review requests, change
requests and blocking labels still decide the result, and a `REQUEST_CHANGES`
verdict is never answered by an approval. The check keeps the verdict and names
the sign-off ("ESCALATE, signed off by @person on abc1234"); the reviewer's reasons
stay in its review. An unknown entry fails the run.

Merging never reads this either: the gate never merges an escalated head (see
[Escalated heads are never merged](#escalated-heads-are-never-merged)). The person
who signed it off merges it.

## Evaluate mode

`mode: evaluate` never merges, labels or comments. It evaluates the policy for
every open, non-draft PR on a `branchPrefix` branch (narrowed by `authors`,
`opt-in-label`, `skip-labels` and `skip-bot-authors` when given; or just
`pr-number`) and publishes the result as one check run per head, named
`check-name`:

| conclusion | when |
| --- | --- |
| `success` | the gate's decision is `merge` |
| `action_required` | the trusted reviewer's latest verdict on the head is an escalation (`**Verdict:** ESCALATE`, or `escalationBodyRegex`), unless a sign-off answers it (`signoffClears`) |
| `neutral` | `noVerdictConclusion: neutral` and the trusted approver has given no verdict (approve, reject or escalate) on the head yet ("Awaiting the approver"), whatever else fails; `output.summary` lists every other clause still failing (CI counts, unanswered threads, review requests, size, protected paths) |
| `failure` | anything else (a rejected head, an approved head with a clause failing, or any unverdicted head without `noVerdictConclusion: neutral`); `output.summary` carries the gate's first failing `code` and `reason` |

`output.text` lists the open threads, the checks not passing and the pending
review requests. The run is written with `checks-token` (GITHUB_TOKEN) and is
idempotent per head: an existing run of that name from `github-actions` is
updated in place, and when its conclusion, summary and text already match,
nothing is written. Gate state that changes without a push (a thread answered,
CI finished, a review request dropped) therefore flips the check on the next
run, at no model cost, and the check can be made required.

In this mode the gate leaves its own check out of the CI rollup (a failing
verdict would otherwise hold itself failing), and `requireCleanRebase` defaults
to `false` — mergeability is only settled by a merge attempt, which this mode
never makes. The token needs only `checks: write`, `pull-requests: read` and
`contents: read`.

## Quiet verdicts (`verdict-checks`)

A lane with `quiet_verdicts="APPROVE"` delivers an approval as a check run on the head
instead of a review, so a clean PR's timeline stays quiet. The gate reads it as the bot's
verdict when `verdict-checks` names it (the compiler writes it) and its app is
`verdict-app`; any other app's run of the same name is ignored, and it is never CI.
"Latest verdict wins" still holds across both kinds: the check counts at its
`completed_at`, a review at its `submitted_at`. A check run starts no gate run the way a
review's event does, so the lane's post step dispatches the gate with the PR as its `pr`
input (`pr-number` falls back to it). The scheduled pass covers a failed dispatch when the PR
carries a bot review for its `reviewed-by:` search (a quiet lane with `requires_review=true`).
For a quiet lane without it — no reviewer lane, so an approved PR carries no bot review —
the compiler sets `verdict-scan: "true"`: the scheduled pass also lists the open PRs whose
head carries a `verdict-checks` check from `verdict-app` (one paged GraphQL query over the
open PRs, the 500 most recently changed, each head's check suites filtered to the check's
name). It only adds candidates; every head is still judged on live state, and a failed scan
leaves the search's candidates.

**Waking your own workflows** (`dispatch=` on the gate). A workflow that acts on the gate's
result — submitting a formal approval once the check passes, say — cannot rely on
`workflow_run`: gate runs started by a dispatch raise none. With `dispatch="my-flow.yml"` on
the gate, a final step starts that workflow, with the PR as its `pr` input, for every PR whose
result the run published or changed (the action's `published-prs` output).

**Reading a verdict yourself** (a formal-approval publisher, a dashboard). The latest
verdict on a head is the newest of:

- the bot's reviews on that commit (`GET /repos/{o}/{r}/pulls/{n}/reviews`,
  `commit_id` = head, `user.login` = the bot) whose last visible line is a verdict line
  (`**Verdict:** <WORD>`), at `submitted_at`; and
- its verdict check runs (`GET /repos/{o}/{r}/commits/{head}/check-runs?check_name=<name>&filter=all`)
  with `app.slug` = the harness App, `status` = `completed` and `output.title` =
  `Verdict: <WORD>`, at `completed_at`. `external_id` is `gp-foundry:verdict:<node>:<sha>` (followed by `:diff:<diff hash>` when the lane has `carry_verdicts=true`; read it as a prefix);
  `output.summary` is the review body without the verdict line.

Filter by the app slug: anyone with a token that can write checks can create a run with
the same name. With a re-review label on the PR, only records after the label was added
count (see Re-review above).

## Rule-decided verdicts (`mode: rule-verdicts`)

The size and protected-path clauses hand a change to a person whatever a reviewer
says. A verdict lane with `rule_verdicts="protected-path, too-large"` does not run
its agent to restate that: a job ahead of the agent calls this action with
`mode: rule-verdicts`, the heads the lane selected (`prs`) and the clauses that may
decide (`rules`).

In this mode the action is not a gate. It reads each PR's changed files — the same
listing, globs and counting the gate's own clauses use (`ruleVerdict` in `gate.ts`) —
and sets two outputs: `rule-decided`, the heads a rule decides, each with `rule` and
a one-sentence `reason`; and `rule-remaining`, the rest. It writes nothing: the
workflow posts the `**Verdict:** ESCALATE` review with the lane's own token, and the
gate then reads that review as the bot's escalation (see the sign-off note below; the check is
`action_required`; an escalated head is never merged). The gate still applies the
clause itself, so a head this mode does not decide is held all the same.

- **The policy is the base branch's.** The compiled job checks out `repo.base_branch`
  before calling the action, on every trigger — a run started by a `pull_request`
  event would otherwise read the PR's own copy.
- **The reason quotes only the policy** (the matching pattern, the limit) and counts,
  never a file name: it goes into a review body whose last visible line must stay the
  verdict.
- **Every doubt leaves the head to the agent**: a PR that cannot be read, a head that
  moved since it was selected, a closed PR, no policy file on the base branch yet.

**A rule verdict and a sign-off.** The review the workflow posts ends with
`<!-- gp-foundry:rule-verdict:<node>:<clause> -->`. The gate reads that marker only from
the verdict it already trusts (the bot's latest on the head) and only as the last thing in
the body, where no agent's text can put it. Such an escalation is the clause's own handoff,
not a reviewer's judgement: when the clause is one of `handoff_clauses`, is failing on the
head, and **a person's** sign-off clears it (`signoff_clears` includes `handoff-clauses`,
the default), the escalation is cleared with it and the check can pass. It has to be a
person, by the same rule that answers any escalation: after an agent's `APPROVE`, another
App's approval adds to a judgement that exists, and is enough for a handoff clause; after a
rule verdict nothing has judged the head at all, so only a person can. Another App's
approval on such a head signs off the clause and leaves the escalation standing
(`action_required`). `agent-escalate` is not needed for it, and still
governs an agent's own ESCALATE. A rule for a clause that is not a handoff clause stays an
escalation like any other. Unchanged: the pipeline never merges a head whose verdict is
escalate, rule-decided or not — the check passes and a person merges.

`token` needs only `pull-requests: read`.

## The newest rejection (`mode: latest-rejections`)

Also not a gate run. A lane with `carry_verdicts=true` restates its earlier verdict on a
new head whose diff is unchanged; an approval restated that way would be newer than any
rejection made in between, and the gate takes the latest verdict. So before it carries an
approval, the lane's job calls this action with the heads it selected (`prs`) and the
gate's policy, checked out from the base branch. The `rejections` output maps each PR to
the time of the newest rejection this policy counts — the same events the gate builds
(`collectVerdictEvents`), the same markers (`rejection_body_regex` included), the same
trust filter, PR comments only with `allow_comment_approvals` — or `""` for none. A policy
file that is missing or does not parse, a pattern that does not compile, or a PR that
cannot be read gives `"unreadable"`, and the lane then carries no approval. It reads only;
`token` needs `pull-requests: read`.

## Verdict markers

Review bodies are matched as a reader sees them: HTML comments removed (the
harness appends its own after the verdict line — the unchanged-diff stamp, the
also-head marker) and trailing whitespace trimmed.

A review is a verdict when that visible body's last non-empty line, trimmed, is
exactly `**Verdict:** <word>`, with the words given by the `verdicts` input
(default `APPROVE,REQUEST_CHANGES,ESCALATE`: approve, request changes, escalate).
The approval and escalation markers default to those exact lines, which is the
grammar the sweep's select and mark jobs use (`src/shared/verdicts.ts`), so a head
the sweep counts as decided is one the gate can read.
`**Verdict:** APPROVE (once gates pass)` is not a verdict.

The rejection marker defaults to the loose `Verdict.*<request-changes word>`, on
purpose: a rejection the gate fails to recognize leaves an earlier approval
standing and the PR merges, while one it recognizes too eagerly only holds a merge
back. The approval marker is tested first, so an approval that mentions the
earlier request in prose is still an approval. `approvalBodyRegex`,
`rejectionBodyRegex` and `escalationBodyRegex` override a marker, but an override
can drift from the sweep; leave them unset.

## Whose approval counts

An approval counts when it comes from `botLogin` or from an author whose
association is in `trustedAuthorAssociations` — and **never from the pull
request's own author**, unless that author is `botLogin`. GitHub refuses a formal
`APPROVED` review from a PR's author but allows a `COMMENTED` one, and a comment
review ending in the approval line is how the gate reads an approval; without
this rule a trusted collaborator could open a PR and approve it themselves. The
harness bot is the deliberate exception: it writes and reviews agent PRs under
one identity. A rejection counts from anyone, including the author.

## Inputs

| input         | required | description |
| ------------- | -------- | ----------- |
| `pr-number`   | yes      | PR to evaluate. |
| `token`       | yes      | Token with `contents:write` + `pull-requests:write` (use an App installation token so merges are attributed to the bot). |
| `policy-path` | yes      | Path to the policy file (YAML or JSON). |
| `bot-login`   | no       | Login of the reviewer bot whose verdicts are trusted; overrides the policy's `bot_login`. |
| `required-checks` | no   | Comma/newline-separated check-run names that must be present and green on the head SHA; overrides the policy's `required_checks`. |
| `clean-rebase`| no       | Override the rebase check with `"true"`/`"false"`; inferred from mergeable state otherwise. |
| `checks-token` | no      | Token for reading (and, in evaluate mode, writing) check runs; pass GITHUB_TOKEN. |
| `verdicts`    | no       | The verdict words, approve / request changes / escalate (default `APPROVE,REQUEST_CHANGES,ESCALATE`). |
| `mode`        | no       | `merge` (default when `merge` is unset), `evaluate` (publish a check run per head, never merge), `rule-verdicts` (report which selected heads the policy already decides) or `latest-rejections` (report each PR's newest counted rejection); the last two are not gate runs. Not together with `merge`. |
| `rules`, `prs` | rule-verdicts | Mode `rule-verdicts`: the clauses that may decide (`protected-path`, `too-large`) and the select job's JSON list of heads. See above. |
| `check-name`  | evaluate | The check run evaluate mode publishes. |
| `authors`, `opt-in-label`, `skip-labels`, `skip-bot-authors` | no | Evaluate-mode PR selection (comma-separated logins / labels; `"true"`). |
| `rereview-label` | no   | With `merge`: the re-review label (see above). Empty: off. |
| `waiting-title` / `waiting-sha` | no | With `merge` and `pr-number`: why the approver has no verdict on that head yet, from its sweep (`explain_on=`). On that head, while it has no verdict, the check is held in progress with this title instead of left absent; written only when it changed. Empty: off. |
| `dry-run`     | no       | `"true"` to evaluate + emit outputs without mutating. |

## Outputs

`action`, `code`, `reason`, `label` (when labeling), and `merged` (`"true"` if
this run merged the PR). Evaluate mode sets `evaluated` and `checks-written`.
Mode `rule-verdicts` sets only `rule-decided` and `rule-remaining`.

## Policy file

All gp-dixie hardcodes are parameterized here. Example reproducing the original
Shipper behaviour:

```yaml
branchPrefix: "agent/"
approvalDelayMinutes: 30
maxAdditions: 1200
excludeGlobs:
  - "gen/**"
protectedPaths:
  - "db/migrations/"
  - ".github/workflows/"
  - "terraform/"
  - "CLAUDE.md"
  - "scope.yaml"
protectedPathExcludeGlobs:   # optional: not "protected" even under a protected path
  - "**/*_test.go"
blockingLabels:
  - "needs-human"
  - "rebase-needed"
requireCi: true
requireCleanRebase: true
requiredChecks:                          # must be PRESENT and green on the head SHA
  - "gp-foundry/human-approval (production)@github-actions"   # @app pins the author
  - "ci/build"                                               # unpinned: any author
labels:
  needsHuman: "needs-human"
  rebaseNeeded: "rebase-needed"
  awaitingApproval: "awaiting-approval"  # optional: label a ready-but-unapproved PR
                                         # instead of skipping it silently. Must NOT
                                         # be in blockingLabels; removed on approval.

# Dependabot lane (optional). PRs authored by `dependabot[bot]` (verified by
# author, not branch name) are scored separately: no human approval, but only
# the listed semver levels auto-merge, and only with green CI and no protected
# paths. Major / unparseable / failing / protected-path updates get needsHuman.
# Omit the block to leave dependabot PRs untouched.
dependabot:
  autoMerge: ["patch", "minor"]

# who may approve (see "Who can approve"):
botLogin: "my-agent[bot]"
trustedAuthorAssociations: ["OWNER", "MEMBER", "COLLABORATOR"]
allowCommentApprovals: false             # plain issue comments are NOT approvals

# wrapper-only (I/O) knobs:
# approvalBodyRegex / rejectionBodyRegex / escalationBodyRegex: overrides only;
# by default each is the exact verdict line (see "Verdict markers").

# evaluate-mode clauses (off by default; also apply in merge mode when set):
requireNoOpenThreads: true
botLogins: ["greptile-apps[bot]", "cursor[bot]"]
botThreadBlockingRegex: "P1|High Severity"
requireNoReviewRequests: true
ciIgnoreCheckNames: ["review", "fix", "sweep", "merge"]
mergeMethod: "rebase"                    # merge | squash | rebase
deleteBranchOnMerge: true
```

Every field is optional; defaults are safe (`requireCi`/`requireCleanRebase`
default to `true`, `maxAdditions` defaults to unlimited, delay to `0`).

## Usage

```yaml
- uses: actions/checkout@v5
- id: gate
  uses: <owner>/<repo>/actions/merge-gate@<ref>
  with:
    pr-number: ${{ github.event.pull_request.number }}
    token: ${{ steps.app-token.outputs.token }}
    policy-path: .github/merge-policy.yml
- run: echo "Gate said ${{ steps.gate.outputs.action }}: ${{ steps.gate.outputs.reason }}"
```

## Development

```bash
npm test -- actions/merge-gate       # run the unit tests
npm run build:actions                # bundle src/index.ts -> dist/index.js
```

The wrapper is bundled to `dist/index.js` by the repo's action build; do not
edit `dist/` by hand.
