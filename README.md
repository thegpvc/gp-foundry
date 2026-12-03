# gp-foundry

**Stand up a "dark factory" for your repo: issues in → reviewed, auto-merged PRs out.**

It works alongside people, not instead of them. Agents and humans open pull requests in
the same repo; the pipeline reviews whichever of them you roll it out to, publishes its
verdict on each as a check, and merges only the PRs it wrote itself — and only once you
turn that on. A person's PR is always merged by a person.

`gp-foundry` lets you **declare an autonomous agent pipeline as a directed graph and compile
it** into a repo. You describe the crew and the flow in one `harness.dot`; a deterministic
compiler emits plain GitHub Actions workflows. There's no orchestrator to run — **GitHub is
the executor** (native events, per-job least-privilege, Environment approvals, secrets, cron).

The pipeline keeps itself moving: it's **self-healing** (rebases conflicts, re-drives
stranded work, escalates to a human only when truly stuck) and **self-improving** (mines its
own merged PRs and reviews for recurring lessons, then feeds them back to every agent). And
it isn't code-specific — the same shape that ships a library can ship docs or marketing copy.

## Why this exists (and what it deliberately isn't)

Most agent-pipeline systems ship an **orchestrator** — a long-running engine that walks the
graph, holds state, and runs the agents. (StrongDM's Attractor is one well-articulated
example; gp-foundry borrows its DOT-graph representation.) That buys rich control flow and
fast hops, but it's a stateful service you have to deploy, secure, and trust.

gp-foundry takes the opposite bet: **compile the graph away and let GitHub run it.** No
server — state lives in labels, PRs, reviews, and cron. Every transition is an artifact your
team already knows how to read *and override*, and the compiler checks the topology (bounded
loops, livelock detection) before anything runs.

The cost is real: everything round-trips through GitHub-observable events. Hops take minutes,
not milliseconds; gates poll on cron; data between agents narrows to labels and comment
markers; and GitHub's event model has sharp edges the runtime works around rather than owns.

So gp-foundry aims at one altitude — **issue → PR → review → merge** — where hops are slow
anyway and auditability matters more than latency, and it covers that without running any
infrastructure of its own. Need tight multi-agent choreography, dynamic subgraphs, or
streaming state between nodes? Run an orchestrator — this isn't one.

## Zero-install: point your coding agent at this

The fastest path — don't install anything yourself. Paste this into your coding agent
(Claude Code, Cursor, or any agent with shell access), inside the target repo:

> Fetch https://unpkg.com/@thegpvc/gp-foundry/AGENTS.md and follow it to set up an
> autonomous delivery pipeline in this repository.

[`AGENTS.md`](./AGENTS.md) walks the agent through the bring-up via `npx` — no global
install: scaffold, adapt the toolchain/scope/roles with you, run `up`, then hand off the two
secrets only a human can set. Claude Code agents get steered to the richer
[Socratic skill](#or-set-it-up-conversationally-the-claude-skill) instead.

## Dark factory in 6 commands

```bash
npm i -g @thegpvc/gp-foundry
gp-foundry init                          # scaffold .github/harness.dot + config + roles + scope + policy
gp-foundry up                            # labels + vendor actions + build workflows + doctor
gh secret set CLAUDE_CODE_OAUTH_TOKEN    # agent auth (paste the Claude Code OAuth token)
gh secret set AGENT_PAT                  # fine-grained PAT: Contents + Pull requests + Issues RW
git add .github && git commit -m "add agent harness" && git push
# then file an issue — the 🕵️ scout triages it and the factory takes it from there
```

`gp-foundry up` is offline-safe: it skips the `gh`-dependent steps (labels, doctor's
repo checks) cleanly when there's no GitHub remote yet, and builds the workflows regardless.

### Required secrets

| Secret | What it is | Scopes |
|--------|-----------|--------|
| `CLAUDE_CODE_OAUTH_TOKEN` | The coding agent's auth token — how each agent job authenticates to Claude Code. | n/a (agent credential) |
| `AGENT_PAT` | A fine-grained Personal Access Token used for the agents' git writes, PRs, and comments. Needed because pushes made with the built-in `GITHUB_TOKEN` do **not** trigger downstream workflows, so the pipeline couldn't cascade stage to stage. | Contents · Pull requests · Issues · Actions — **read/write**, scoped to this repo |

Prefer an **Anthropic API key** to the OAuth token? The token authenticates as one
person's subscription seat; a key is usage-billed and belongs to nobody. Set
`agent.api_key_secret: ANTHROPIC_API_KEY` in `foundry.config.yaml`, run
`gh secret set ANTHROPIC_API_KEY`, and rebuild — agents then use the key *instead*
(run-agent takes exactly one credential and refuses both).

(`AGENT_PAT` is the default `auth.mode: pat`. You can instead run under a GitHub App
(`mode: app`, set `app_id_secret`/`app_key_secret`) or the built-in token (`mode:
github-token`, zero setup but no cascading) — see `foundry.config.yaml`.)

### Or: set it up conversationally (the Claude skill)

The package ships a **Claude skill** — a Socratic front door that interviews you about your
repo and builds the harness for you, instead of you editing the spec files by hand:

```bash
gp-foundry skill          # install into this repo (.claude/skills/gp-foundry/)
gp-foundry skill --user   # or once, for every project (~/.claude/skills/)
```

Then in Claude Code, type **`/gp-foundry`** — or just ask *"set up an agent pipeline for
this repo"*. The skill runs a five-question interview (what does this repo produce? who
approves? what must agents never touch? what roles and handoffs? what cadence and
identity?), drafts `harness.dot` + roles + policy from your answers, shows you the graph,
and then drives the same `gp-foundry` CLI — it never hand-writes workflow YAML. It also
handles **evolving** an existing harness ("add a docs lane", "tighten the merge gate").

The CLI quickstart above and the skill produce the same thing; the skill is for people who'd
rather answer questions than read `reference/node-types.md`.

## The crew

The default `init` scaffolds the **software pack** — an autonomous engineering team that
takes an issue from triage to merge, plus the lanes that keep the factory healthy.

| | Role | What it does |
|---|------|--------------|
| 🕵️ | scout | Triage an incoming issue; label it for a lane (`build` / `plan`). |
| 📋 | planner | For big/ambiguous issues, post a plan before any code is written (read-only). |
| 👷 | builder | Turn a labeled issue into a small, tested, shippable PR (the only code-writer). |
| ⚖️ | reviewer | Read the diff, run gates, post an approve / request-changes verdict. |
| 🔧 | fixer | Apply review feedback in a bounded retry loop with the reviewer. |
| 🧹 | janitor | Scheduled sweep: rebase PRs the gate flagged `needs-rebase` so they can merge. |
| 🧭 | supervisor | Scheduled sweep: re-drive stranded issues/PRs; escalate to `needs-human` after 2 nudges. |
| ♻️ | retro | Scheduled: mine merged PRs/reviews/CI for recurring lessons; write them to team memory. |
| 🔀 | merge_gate | **Policy gate, not a persona** — judges every PR in scope against the merge policy (approval, CI green, size, protected paths) and publishes the result as a check. With `merge="agent-only"` it also merges the PRs the pipeline wrote, or labels them `needs-rebase`/`needs-human`. A new harness starts with `merge="off"`. |

A repo with a root `REVIEW.md` (the review instructions Claude Code Review reads) needs
nothing more: every review lane takes it as its repo-specific review guidance, read from
the PR's base branch so a PR cannot rewrite the rules it is reviewed under. A `REVIEW.md`
in a subdirectory adds its rules when the PR changes files under that directory. Set
`review_md=false` on a lane to leave it out.

Roles are generic; a consumer repo supplies its stack (label strings, build/test commands,
size thresholds, merge policy) via config and the `roles/*.md` overlay, never baked into the
role's contract.

## The DOT → Actions model

```
harness.dot ──▶ parse ──▶ validate ──▶ model-check ──▶ assemble ──▶ .github/workflows/*.yml
 (topology)      IR         schema      reachability     fragments      (GENERATED,
                                        + cycle bounds   + wiring        drift-checked)
```

- **Nodes are roles.** Each node has a `type` (mechanical: `analyst`, `issue-agent`,
  `producer`, `pr-review`, `pr-fix`, `merge-gate`, `human-gate`, `scheduled-agent`, plus
  `start`/`exit`) and a `role="agents/roles/<name>.md"` carrying the domain-specific job
  description. The type is the GitHub interaction; the role is the behavior.
- **Edges are transitions.** Expressed only in GitHub-observable primitives
  (`on="issues.opened"`, `when="label=build"`, `when="verdict=approve"`), so the
  platform — not a bespoke engine — drives the loop.
- **Generated workflows are a build artifact.** Every emitted `.yml` (and `HARNESS.md`)
  carries a `# GENERATED FROM harness.dot — DO NOT EDIT` header and is drift-checked in CI.
  You evolve a harness by editing the spec and rebuilding in a PR, never by hand.
- **Content is runtime-loaded.** Editing a prompt, role, or merge policy needs no rebuild;
  only topology changes (`harness.dot`) recompile.

The default graph `gp-foundry init` scaffolds (`.github/harness.dot`) — a complete dark
factory with self-healing and self-improving lanes:

```dot
digraph harness {
  start       [type=start]
  scout       [type=issue-agent,     role="agents/roles/scout.md",   context=issue]
  planner     [type=analyst,         role="agents/roles/planner.md", context=issue, output=comment]
  builder     [type=producer,        role="agents/roles/builder.md", context=issue]
  reviewer    [type=pr-review,       role="agents/roles/reviewer.md", context="pr-diff"]
  fixer       [type=pr-fix,          role="agents/roles/fixer.md",   max_attempts=3]
  merge_gate  [type=merge-gate,      policy="agents/policy/merge.yaml", schedule="*/30 * * * *", merge="off"]
  janitor     [type=scheduled-agent, role="agents/roles/janitor.md",    schedule="*/30 * * * *"]
  supervisor  [type=scheduled-agent, role="agents/roles/supervisor.md", schedule="17 * * * *"]
  retro       [type=scheduled-agent, role="agents/roles/retro.md",   schedule="0 7 * * 1-5"]
  needs_human [type=exit]

  start    -> scout       [on="issues.opened"]
  scout    -> planner     [when="label=plan"]
  scout    -> builder     [when="label=build"]
  planner  -> builder     [when="label=build"]
  builder  -> reviewer    [on="pull_request.opened"]
  reviewer -> merge_gate  [when="verdict=approve"]
  reviewer -> fixer       [when="verdict=request_changes"]
  fixer    -> reviewer    [on="push"]              // retry loop…
  fixer    -> needs_human [when="attempts>=3"]     // …with a bounded escape
}
```

Every cycle must keep a bounded escape edge to an `exit` node; the model-checker rejects
unbounded loops at build time. Full vocabulary in
[skill/reference/node-types.md](./skill/reference/node-types.md).

## People and agents in one repo

A new harness is **hybrid**: its config has a `rollout` block, and that one block is the
scope every lane and the gate share.

```yaml
rollout:
  authors: []                  # nobody's PRs but the pipeline's own — the starting point
  # authors: [alice, bob]      # ...and these people's
  # opt_in_label: agent-review # ...and any PR carrying this label
  # skip_label: no-agent-review
  # bot_authors: ["dependabot[bot]"] # ...and these bots' PRs (quoted: [ ] is YAML syntax)
  # agent_authors: ["some-agent[bot]"] # ...and a coding agent's PRs, treated like a person's
```

- **Quiet approvals.** `quiet_verdicts="APPROVE"` on the approver delivers an approval as a
  check run on the head instead of a review: no timeline entry, no notification. Anything
  that needs the author (changes requested, escalation) is still a review.
- **Asking it to look again.** With `labels: { re_review: re-review }`, adding that label
  gets a fresh review and a fresh verdict on the same head; the gate holds its check and
  merges nothing until then, then removes the label.
- **What the pipeline looks at.** Its own PRs always; then whoever the rollout admits.
  Drafts and other bots' PRs never, unless named in `bot_authors` or `agent_authors` (below).
  `rollout: {}` is every PR.
- **What it may change.** Lanes that read (the reviewer, the gate's check) run on any PR in
  scope. Lanes that write (the fixer, a merge) act only on a PR the pipeline *wrote*:
  opened by `identity.bot_login`, every commit its own. One commit from anyone else and a
  person merges it.
- **Merging is a switch on the gate.** `merge="off"` (the default for a new harness)
  publishes the gate's result as a check and merges nothing. `merge="agent-only"` also
  merges the PRs the pipeline wrote. There is no setting that merges a person's PR.

### Dependency bots beside people

`rollout.bot_authors` admits named bots (`dependabot[bot]`) *in addition to* whatever admits
people; unlike `authors`, it does not turn the rollout into an allowlist. Other bots stay
out, and the skip label and drafts still win.

- **Judged like anyone's PR.** The reviewer and approver use the same role files for a bot's
  PR as for a person's, so the approve or escalate verdict on a dependency update does not
  depend on who opened it. For a bot's own PR the agent's context states the update's semver
  level and each dependency's versions (`name: from → to`), so a role can apply a rule to a
  single package; a person's PR gets neither, whatever its title says.
- **Reviewed on a schedule.** A bot's own PR events carry none of the repo's secrets, so an
  event-driven reviewer's guard hands those PRs over (no token minted, the reason in the log)
  to the lane's **bot pass**: jobs in the same workflow that run on `bot_schedule=` (default
  every 15 minutes) or on dispatch with a `pr` input. They select the bot's PRs whose head the
  lane has not reviewed, review each, and record the head. A run whose agent printed no
  usable review counts as a failed run and is retried, not recorded as a review. A head
  already reviewed is not reviewed again; with `skip="unchanged-diff"`, a rebase that leaves the diff unchanged is
  covered by the earlier review, as on a push. Only lanes entered when a PR opens or its head
  moves get a bot pass.
- **Who may merge.** Two separate grants on the gate. `merge="agent-only"` merges the PRs the
  pipeline wrote itself. `merge_bots="dependabot[bot]"` merges the named bots' own PRs once the
  approver's verdict is ready; every login it names must be in `bot_authors`. A change a named
  bot sends is taken as within policy: whether it is merged depends on who sent it, not on its
  bump level. A bot in `bot_authors` but not in `merge_bots` is reviewed and approved, and a
  person merges it. `merge="agent-only"` alone never merges a bot's PR.
- **Only while the PR is still the bot's.** The bot path matches the exact login, never a
  branch name, and holds only while **every commit on the head is authored by that bot and
  committed and signed by GitHub** (committer `web-flow`, signature verified), which is how
  Dependabot's commits arrive. A commit's author email alone can be written by anyone who can
  push, so it is not enough. One commit that fails this, a commit list at the API's limit of
  250, or commits that cannot be read take the PR off the bot path: it is out of scope, or on
  the policy's dependabot lane if that is on, and it is never merged as the bot's.
- **The bot pass runs with your secrets on code a third party published.** GitHub keeps
  secrets away from Dependabot's own events because a bumped package may be hostile. The bot
  pass is the deliberate way around that: it checks out the bot's head and runs the lane's
  agent with the agent's credentials and the harness token. Anything the lane **executes**
  from that checkout runs with them: a package's install script, a build step, the test
  suite. So a lane with a bot pass should read the update, not run it: keep installs and
  builds of the PR's dependencies out of `.github/agent-setup/action.yml` and out of the
  reviewer's and approver's roles (or pass `--ignore-scripts` and the like), and leave
  running the new version to CI, which runs without these secrets on the bot's events. This
  matters most with `merge_bots=`, where the same agent's verdict is what merges the update.
- **The verdict outranks the dependabot lane.** For a PR admitted through `bot_authors` the
  gate takes the approver's verdict, never the policy's `dependabot:` lane. That lane still
  judges dependabot's PRs that `bot_authors` does not admit, as before. Its update level now
  comes from the `updated-dependencies` block in dependabot's own commits and from the title,
  whichever is higher, so a grouped update is no longer always `unknown`. Each dependency in
  the block is classified by its `update-type` line, or, where it has none (a security
  update never does), by the versions the commit body names for it; the highest level wins,
  and a dependency with neither makes the update `unknown`.

### Coding agents beside people

`rollout.agent_authors` admits the PRs of a hosted coding agent, a GitHub App such as
`some-agent[bot]`, and treats them exactly like a person's PR. Use it for a bot whose commits
are not `bot_authors`-shaped: unsigned, or under a no-reply address that maps to no account.

- **Admitted beside people.** Like `bot_authors`, naming a bot here does not turn the rollout
  into an allowlist. Drafts and the skip label still win. Logins must end in `[bot]`, and may
  not also appear in `authors` or `bot_authors`, or name `identity.bot_login`.
  `dependabot[bot]` belongs in `bot_authors`: its events carry no secrets, so lanes cannot
  run on them.
- **No commit check.** Commits need not be the bot's or signed by GitHub: nothing is granted
  on the bot's say-so, and a person's push to the branch leaves it a person's PR, which is the
  treatment it already gets.
- **The same path as a person's PR.** Event-driven lanes run on its own events (no bot pass);
  the agent gets no dependency-update context; the gate judges it on the approver's verdict,
  never on the policy's dependabot lane.
- **Never merged by the pipeline.** `merge="agent-only"` stays limited to the pipeline's own
  PRs, and `merge_bots=` may not name an agent author (`node.merge-bots-agent-author`). A
  person merges it. Every merge gate needs `merge=`: the original gate merges any approved
  PR on an agent branch, so beside `agent_authors` it is a build error
  (`node.agent-authors-merging-gate`).

Set `identity.bot_login` to the account the pipeline actually posts as (under PAT auth, the
PAT's owner). It is how the pipeline recognizes its own PRs; if it is wrong, the guard job's
log says so.

A harness without a `rollout` block is the original factory and compiles as it always has:
lanes scoped to `repo.branch_prefix` branches, and a gate that merges them.

## Self-healing & self-improving

**Self-healing** — stuck work gets re-driven or escalated, not left silently stranded:
- 🧹 **janitor** runs on a schedule and rebases every PR the merge gate flagged
  `needs-rebase`, so conflicts don't strand mergeable work.
- 🧭 **supervisor** runs on a schedule, re-drives stranded issues and PRs (no PR for a
  `build`-labeled issue, idle PRs), and escalates to `needs-human` after 2 nudges.
- The **merge gate** posts a 🔀 audit comment explaining each decision and labels
  `needs-rebase` on conflicts rather than merging a broken state.
- Agent **failures are visibly red** — no green no-ops. A failing job fails the run.
- The 🔧 **fixer** has a real attempt budget: it stamps a marker comment each attempt and,
  at `max_attempts`, labels the PR `needs-human` and stops instead of looping forever.

**Self-improving** — the factory learns from its own record:
- ♻️ **retro** mines merged PRs, reviews, and CI for lessons that recur (≥ 2 occurrences),
  and writes evidence-cited notes to `.github/agents/memory/topics/`.
- `scope.yaml` guidance makes every agent **read that memory before working**, so a lesson
  learned once shapes every subsequent run.

## Costs, security, limits

- **Cost** — every agent hop is a model call inside an Actions run: a busy factory spends
  real tokens and CI minutes. Start with the scheduled lanes at modest cadence, watch
  `gp-foundry status`, and cap intake (labels are your throttle). There are no built-in
  per-day budget caps yet.
- **Security** — agents write with `AGENT_PAT`; scope it to the one repo. Issue and comment
  text is untrusted input: it is fenced and neutralized before it reaches a prompt, but that
  is a mitigation, not a proof, so keep `scope.yaml` immutable paths tight (`.github/` at
  minimum) and the merge gate's protected paths on. Approvals count only from the reviewer
  bot or someone with write access, and bind to the head SHA. Set `identity.bot_login` — the
  actor checks on verdict-triggered lanes need a login to compare against. For anything
  irreversible, point a `human-gate` at the merge gate so its Environment approval is a
  required check rather than a parallel lane. The reviewer is also an LLM — the gate's policy
  (CI green, size caps, protected paths) is the non-negotiable backstop.
- **Limits** — `parallel`/`fan_in` support **clean diamonds only** (one fan-out event, ≥2
  agent lanes, one join); staggered/non-diamond joins are a v2 concern. Merges are serialized
  one per gate sweep. Cross-workflow races (e.g. janitor and fixer pushing at once) resolve by
  retry, not transactions — the supervisor sweep is the safety net.

## Day-2 operations

| Command | Use |
|---------|-----|
| `gp-foundry status` | Operator dashboard: work in flight per lane, agent PRs, stalled items, failed runs (last 24h). |
| `gp-foundry doctor` | Preflight: config validity, workflow drift, vendored actions, `gh` auth, labels, secrets, committed. |
| `gp-foundry build --check` | The **CI drift gate** — exit non-zero if the committed workflows are stale vs the graph. Add it to your CI. |

**Where to make a change** — three surfaces, only one of which recompiles:

| To change… | Edit | Rebuild? |
|------------|------|----------|
| An agent's **behavior** (job description, quality bar) | `agents/roles/<name>.md` | No — runtime content |
| The **merge policy** (size gates, protected paths, approvals) | `agents/policy/merge.yaml` | No — runtime content |
| The **topology** (add a role/lane, rewire handoffs, change a schedule) | `.github/harness.dot` | Yes — `gp-foundry build` |

Roles and policy are runtime-loaded, so tuning them is a content edit with no regenerated
YAML. Changing the graph is the only thing that recompiles — do it in a PR, and commit the
spec change and the regenerated workflows together so `build --check` stays green.

### Distribution: vendored vs pinned

`runtime.mode` controls how the generated workflows reference the runtime-core actions:
- **`vendored`** (default) — `gp-foundry vendor` (and `up`) copy the actions into
  `.github/actions/`, and the workflows reference them by local path. Self-contained, no
  external dependency; upgrade by re-running `vendor`.
- **`pinned`** — reference `<owner_repo>/actions/<name>@<ref>` centrally (set a SHA/tag).
  Smaller consumer repos, central upgrades — available once the actions repo is public.

## Repository layout

| Path | Contents |
|------|----------|
| `src/`      | the compiler — parser, IR types, validate, model-check, role & step handlers, CLI |
| `actions/`  | the runtime core (JS + composite actions the generated workflows call) |
| `roles/`    | generic role packs (`software/`, `content/`, `docs/`) — the job descriptions |
| `skill/`    | the packaged Claude skill: `SKILL.md`, `reference/`, and the scaffolding `templates/` |
| `schema/`   | JSON Schema for `foundry.config.yaml` |
| `examples/` | a complete reference harness — [`examples/starter/`](./examples/starter/), exactly what `init` scaffolds |
| `docs/`     | design docs (`docs/plans/`) |

## Docs

- **[docs/plans/](./docs/plans/)** — dated design specs (start with the
  [system design](./docs/plans/2026-07-01-gp-foundry-system-design.md)).
- **[skill/SKILL.md](./skill/SKILL.md)** — the Socratic setup skill and its
  [CLI](./skill/reference/cli.md), [node-type](./skill/reference/node-types.md), and
  [role-pack](./skill/reference/role-packs.md) references.
- Each runtime-core action documents its contract in `actions/<name>/`.

## Development

```bash
npm ci
npm run typecheck      # tsc --noEmit
npm test               # vitest run
npm run build          # bundle the CLI to dist/cli/index.cjs
npm run build:actions  # bundle the runtime-core actions to actions/*/dist/
npm run check:dist     # fail if bundled action dist drifts from source
```

CI runs the above, plus `actionlint` + `zizmor` over this repo's workflows and every
generated example harness, and guards that no generated workflow uses a local action path or
splices `${{ github.event.* }}` into a shell.
