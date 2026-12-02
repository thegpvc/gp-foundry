/**
 * #66 A — a sweep started for one PR by an event:
 *   start -> approver [on="pull_request.opened, pull_request.synchronize"]
 * into a select="sweep" lane adds the pull_request trigger beside the cron and
 * runs the sweep's single-PR path for the event's PR, in that PR's own
 * concurrency slot, a newer event cancelling the run it supersedes. Any other
 * `on=` edge into a scheduled node is a compile error instead of a silent no-op.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { parseDot } from "../src/parser/parse.js";
import { loadConfig } from "../src/config/load.js";
import { compile } from "../src/index.js";
import { validate } from "../src/validate/validate.js";
import type { FoundryConfig, Harness } from "../src/ir/types.js";

const BOT = "agent-bot[bot]";

/** The issue's harness: one verdict lane, the single gate, no reviewer lane. */
const dot = (o: { approver?: string; edge?: string; extra?: string } = {}) => `digraph t {
  start    [type=start]
  approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review"${o.approver ? ", " + o.approver : ""}]
  gate     [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", merge="off"]
  ${o.edge ?? 'start -> approver [on="pull_request.opened, pull_request.synchronize"]'}
  ${o.extra ?? ""}
}`;
function harness(d: string, cfg: Partial<FoundryConfig> = { rollout: {} }): Harness {
  const g = parseDot(d);
  expect(g.errors).toEqual([]);
  const base = loadConfig(undefined);
  const config = { ...base, identity: { bot_login: BOT }, ...cfg } as FoundryConfig;
  return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
}
const wf = (d: string, name: string, cfg?: Partial<FoundryConfig>): any =>
  yaml.load(compile(harness(d, cfg)).files.find((f) => f.path.endsWith(`/${name}.yml`))!.contents);
const diags = (d: string, cfg?: Partial<FoundryConfig>) => validate(harness(d, cfg));
const errors = (d: string, cfg?: Partial<FoundryConfig>) => diags(d, cfg).filter((x) => x.level === "error").map((x) => x.code);
const selectStep = (d: string, cfg?: Partial<FoundryConfig>) => wf(d, "approver", cfg).jobs.approver_select.steps.find((s: any) => s.id === "select");

const GH_STUB = `#!/usr/bin/env bash
path=""; jqe=""
while [ $# -gt 0 ]; do case "$1" in --jq) jqe="$2"; shift 2;; --paginate) shift;; api) shift;; -H) shift 2;; *) path="$1"; shift;; esac; done
file="$FIXTURES/$(printf '%s' "$path" | sed 's/[^A-Za-z0-9]/_/g')"
[ -f "$file" ] || { echo "stub gh: no fixture for $path" >&2; exit 1; }
if [ -n "$jqe" ]; then jq -r "$jqe" "$file"; else cat "$file"; fi
`;

export function runSelect(step: any, scoped: unknown[], fixtures: Record<string, unknown>, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gpf-evsweep-"));
  const bin = join(dir, "bin");
  const fx = join(dir, "fx");
  mkdirSync(bin);
  mkdirSync(fx);
  writeFileSync(join(bin, "gh"), GH_STUB);
  chmodSync(join(bin, "gh"), 0o755);
  for (const [p, body] of Object.entries(fixtures)) writeFileSync(join(fx, p.replace(/[^A-Za-z0-9]/g, "_")), JSON.stringify(body));
  const out = join(dir, "out");
  writeFileSync(out, "");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(step.env as Record<string, string>)) if (!String(v).includes("${{")) env[k] = String(v);
  let stdout = "";
  let status = 0;
  try {
    stdout = execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "99", FIXTURES: fx, ...env, SCOPED: JSON.stringify(scoped), SCOPE_LISTED: "true", ...extra },
      encoding: "utf8",
    });
  } catch (e: any) {
    status = e.status ?? 1;
    stdout = (e.stdout ?? "") + (e.stderr ?? "");
  }
  const lines = readFileSync(out, "utf8").split("\n");
  const get = (k: string) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1);
  const prs = get("prs");
  return { stdout, status, prs: prs ? JSON.parse(prs) : undefined, get };
}

const CHECKS = (n: number) => `repos/o/r/commits/sha${n}/check-runs?per_page=100&filter=all`;
const run = (name: string, status = "completed") => ({ name, status, app: { slug: "github-actions" } });
/** A head with CI done and no verdict. */
const ready = (n: number, checks: unknown[] = [run("ci")]) => ({
  [CHECKS(n)]: { check_runs: checks },
  [`repos/o/r/commits/sha${n}/status`]: { total_count: 0 },
  [`repos/o/r/pulls/${n}/reviews?per_page=100`]: [],
});
const pr = (n: number, quiet = 3600) => ({ number: n, sha: `sha${n}`, base: "main", requested: 0, quiet });

describe("the wiring", () => {
  it("the sweep hears its PR events beside the cron, and takes the PR by dispatch too", () => {
    const w = wf(dot(), "approver");
    expect(w.on.schedule).toEqual([{ cron: "*/15 * * * *" }]);
    // ready_for_review is always heard: a draft is never selected.
    expect(w.on.pull_request).toEqual({ types: ["opened", "synchronize", "ready_for_review"], branches: ["main"] });
    expect(w.on.workflow_dispatch.inputs.pr).toMatchObject({ type: "string", required: false });
  });

  it("`push` reaches the sweep as synchronize", () => {
    expect(wf(dot({ edge: 'start -> approver [on="push"]' }), "approver").on.pull_request).toEqual({ types: ["synchronize", "ready_for_review"], branches: ["main"] });
  });

  it("only PRs into the base branch: on the trigger, in the job's if:, and on the single-PR read a dispatch takes", () => {
    const cfg = { rollout: {}, repo: { ...loadConfig(undefined).repo, base_branch: "release/1.x" } } as any;
    for (const edge of ['start -> approver [on="pull_request.opened"]', 'start -> approver [on="push"]']) {
      const w = wf(dot({ edge }), "approver", cfg);
      expect(w.on.pull_request.branches).toEqual(["release/1.x"]);
      expect(w.jobs.approver_select.if).toContain("github.event.pull_request.base.ref == 'release/1.x'");
      // A workflow_dispatch with a PR number goes through the same read, which refuses a PR into another base.
      const scope = w.jobs.approver_select.steps.find((s: any) => s.id === "scope");
      expect(scope.with["base-branch"]).toBe("release/1.x");
      expect(scope.with.only).toBe("${{ github.event.pull_request.number || inputs.pr }}");
    }
    // Without a rollout the sweep has never filtered by base branch, on its schedule either: the event selects the same set.
    expect(wf(dot(), "approver", {}).on.pull_request.branches).toBeUndefined();
  });

  it("the event's PR has its own slot, and a newer event cancels the run it supersedes", () => {
    const pr = "(github.event.pull_request.number || inputs.pr)";
    expect(wf(dot(), "approver").concurrency).toEqual({
      group: `\${{ ${pr} && format('approver-pr-{0}', ${pr}) || 'approver' }}`,
      // Only an event cancels: a dispatch for the PR, and the scheduled sweep, never do.
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
    expect(wf(dot({ approver: "cancel_in_progress=false" }), "approver").concurrency["cancel-in-progress"]).toBe(false);
    expect(wf(dot({ approver: "cancel_in_progress=true" }), "approver").concurrency["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' || !inputs.pr }}",
    );
  });

  it("an event run does nothing for a fork's or Dependabot's event, or a PR plainly out of scope", () => {
    const g = wf(dot(), "approver").jobs.approver_select.if as string;
    expect(g.startsWith("github.event_name != 'pull_request' || (")).toBe(true);
    expect(g).toContain("github.event.pull_request.state == 'open'");
    expect(g).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(g).toContain("github.actor != 'dependabot[bot]'");
    expect(g).toContain("github.event.pull_request.base.ref == 'main'");
    expect(g).toContain("github.event.pull_request.draft == false");
    // The lane and the mark job follow the select job, as on every sweep.
    const w = wf(dot(), "approver");
    expect(w.jobs.approver.needs).toEqual(["approver_select"]);
    expect(w.jobs.approver.if).toBe("needs.approver_select.outputs.count != '0'");
  });

  it("the rollout's prefilter, or without a rollout the agent branch and the allowlist", () => {
    const hybrid = wf(dot(), "approver", { rollout: { authors: ["alice"] } as any }).jobs.approver_select.if as string;
    expect(hybrid).toContain("github.event.pull_request.user.login == 'alice'");
    const plain = wf(dot({ approver: 'authors="bob"' }), "approver", {}).jobs.approver_select.if as string;
    expect(plain).toContain("startsWith(github.event.pull_request.head.ref, 'agent/')");
    expect(plain).toContain("github.event.pull_request.user.login == 'bob'");
    expect(plain).not.toContain("base.ref");
  });

  it("the select job is handed the event's PR, else the dispatch input", () => {
    const job = wf(dot(), "approver").jobs.approver_select;
    const only = "${{ github.event.pull_request.number || inputs.pr }}";
    expect(job.steps.find((s: any) => s.id === "scope").with.only).toBe(only);
    const env = job.steps.find((s: any) => s.id === "select").env;
    expect(env).toMatchObject({ ONLY_PR: only, EVENT_PR: "${{ github.event.pull_request.number }}", OWN_JOBS: "approver select\napprover rules\napprover carry\napprover mark\napprover explain", JOB_PREFIX: "approver #" });
  });

  it("vendored: an event run takes the scope action from the base ref, never the PR's copy", () => {
    const job = wf(dot(), "approver", { rollout: {}, runtime: { mode: "vendored" } as any }).jobs.approver_select;
    const checkout = job.steps.find((s: any) => s.uses === "actions/checkout@v5");
    expect(checkout.with.ref).toBe("${{ github.event.pull_request.base.ref }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
  });

  it("no pull_request value reaches a script's text", () => {
    const text = compile(harness(dot())).files.find((f) => f.path.endsWith("/approver.yml"))!.contents;
    const w = yaml.load(text) as any;
    for (const job of Object.values<any>(w.jobs)) for (const s of job.steps) if (s.run) expect(s.run).not.toContain("${{ github.event");
  });

  it("off: a sweep with no trigger edge compiles as before", () => {
    const w = wf(dot({ edge: "" }), "approver");
    expect(w.on).toEqual({ schedule: [{ cron: "*/15 * * * *" }], workflow_dispatch: {} });
    expect(w.concurrency).toEqual({ group: "approver", "cancel-in-progress": false });
    expect(w.jobs.approver_select.if).toBeUndefined();
    const step = selectStep(dot({ edge: "" }));
    expect(step.env.ONLY_PR).toBeUndefined();
    expect(step.run).not.toContain("OWN_JOBS");
    expect(step.run).not.toContain("EVENT_PR");
  });
});

describe("an event's run holds the lane to the verdict grammar exactly as the scheduled sweep does (#66 gap c)", () => {
  // The lane job and its mark job are the same jobs on every trigger. What a
  // result with no verdict line does there — nothing posted, as a review or as a
  // quiet check; the head not marked decided; the run counted towards the idle
  // cap and then sweep-failed — is covered where those scripts are run
  // (post-review.test.ts, reviewer-controls.test.ts, quiet-verdicts.test.ts).
  // Here: an event start changes neither script nor what it is told.
  const APP = { app_id_secret: "AGENT_APP_ID", app_key_secret: "AGENT_APP_PRIVATE_KEY", bot_login: "agent-app[bot]" };
  for (const [mode, attrs] of [["a review", ""], ["a quiet check", 'quiet_verdicts="APPROVE"']] as const) {
    it(`posting ${mode}: the post step requires a verdict line, and it and the mark job are byte-identical to the scheduled sweep's`, () => {
      const cfg = { rollout: {}, identity: APP } as any;
      const scheduled = wf(dot({ edge: "", approver: attrs }), "approver", cfg);
      const event = wf(dot({ approver: attrs }), "approver", cfg);
      const post = (w: any) => w.jobs.approver.steps.find((s: any) => s.name === "Post the review");
      expect(post(event).env.REQUIRE_VERDICT).toBe("true");
      expect(post(event).run).toBe(post(scheduled).run);
      expect(post(event).env).toEqual(post(scheduled).env);
      // No review and no check without one of the exact verdict lines.
      expect(post(event).run).toContain("is not one of the verdict lines");
      expect(event.jobs.approver_mark.steps).toEqual(scheduled.jobs.approver_mark.steps);
      expect(event.jobs.approver_mark.if).toBe(scheduled.jobs.approver_mark.if);
      expect(event.jobs.approver.if).toBe(scheduled.jobs.approver.if);
    });
  }
});

describe("the select job in a run an event started", () => {
  const step = () => selectStep(dot());
  // In a pull_request run the sweep's own jobs are check runs on the PR's head.
  const own = [run("approver select", "in_progress"), run("approver #5", "queued"), run("approver mark", "queued")];

  it("only the event's PR is considered", () => {
    const fx = { ...ready(5), ...ready(6) };
    const r = runSelect(step(), [pr(5), pr(6)], fx, { ONLY_PR: "5", EVENT_PR: "5" });
    expect(r.prs.map((p: any) => p.number)).toEqual([5]);
  });

  it("its own jobs on the head are not CI still running", () => {
    const r = runSelect(step(), [pr(5)], ready(5, [run("ci"), ...own]), { ONLY_PR: "5", EVENT_PR: "5" });
    expect(r.prs.map((p: any) => p.number)).toEqual([5]);
    // CI itself still holds the head.
    const busy = runSelect(step(), [pr(5)], ready(5, [run("ci", "in_progress"), ...own]), { ONLY_PR: "5", EVENT_PR: "5" });
    expect(busy.prs).toEqual([]);
    expect(busy.stdout).toContain("#5: 1 check-run(s) still running");
  });

  it("nor are they CI having registered: a head with only those still waits for CI", () => {
    const r = runSelect(step(), [pr(5, 30)], ready(5, own), { ONLY_PR: "5", EVENT_PR: "5" });
    expect(r.prs).toEqual([]);
    expect(r.stdout).toContain("waiting for CI to register");
  });

  it("the scheduled sweep does not count an event run's jobs as CI either", () => {
    const r = runSelect(step(), [pr(5)], ready(5, [run("ci"), run("approver select", "in_progress")]), { ONLY_PR: "", EVENT_PR: "" });
    expect(r.prs.map((p: any) => p.number)).toEqual([5]);
  });

  it("a head another run is deciding is left to it — except in an event's run, where that head is gone", () => {
    const fx = {
      ...ready(5),
      "repos/o/r/actions/workflows/approver.yml/runs?status=in_progress&per_page=50": { workflow_runs: [{ id: 41 }] },
      "repos/o/r/actions/runs/41/jobs?per_page=100": { jobs: [{ name: "approver #5", status: "in_progress" }] },
    };
    const scheduled = runSelect(step(), [pr(5)], fx, { ONLY_PR: "", EVENT_PR: "" });
    expect(scheduled.stdout).toContain("#5: being decided by another run");
    expect(scheduled.prs).toEqual([]);
    const event = runSelect(step(), [pr(5)], fx, { ONLY_PR: "5", EVENT_PR: "5" });
    expect(event.prs.map((p: any) => p.number)).toEqual([5]);
  });
});

describe("validation: a trigger edge into a scheduled node is never silently ignored", () => {
  it("the supported start compiles clean", () => {
    expect(errors(dot())).toEqual([]);
    expect(errors(dot({ edge: 'start -> approver [on="pull_request.ready_for_review"]' }))).toEqual([]);
  });

  it("an event a sweep cannot be started by is an error", () => {
    const d = diags(dot({ edge: 'start -> approver [on="pull_request.opened, pull_request.labeled"]' })).filter((x) => x.code === "edge.trigger-ignored");
    expect(d).toHaveLength(1);
    expect(d[0]!.level).toBe("error");
    expect(d[0]!.message).toContain("pull_request.labeled");
    expect(errors(dot({ edge: 'start -> approver [on="pull_request_review.submitted"]' }))).toContain("edge.trigger-ignored");
    expect(errors(dot({ edge: 'start -> approver [on="issues.opened"]' }))).toContain("edge.trigger-ignored");
  });

  it("schedule or workflow_dispatch beside a supported event are the triggers the sweep already has", () => {
    const d = dot({ edge: 'start -> approver [on="schedule, pull_request.opened, workflow_dispatch"]' });
    expect(errors(d)).toEqual([]);
    expect(wf(d, "approver").on.pull_request.types).toEqual(["opened", "ready_for_review"]);
    // An unsupported event beside them is named by itself, not the ones that are fine.
    const bad = diags(dot({ edge: 'start -> approver [on="schedule, pull_request.labeled"]' })).filter((x) => x.code === "edge.trigger-ignored");
    expect(bad[0]!.message).toContain('on="pull_request.labeled"');
    expect(bad[0]!.message).not.toContain("schedule");
  });

  it("the hint for a gate says what that kind of gate does", () => {
    const hint = (d: string) => diags(d).find((x) => x.code === "edge.trigger-ignored")!.hint!;
    expect(hint(dot({ edge: 'start -> gate [on="pull_request.opened"]' }))).toContain("a single gate (merge=) already evaluates a PR on its own events");
    const legacy = dot({ edge: 'start -> gate [on="pull_request.opened"]' }).replace(', merge="off"', "");
    expect(hint(legacy)).toContain("polls on its cron and hears no PR events");
    expect(hint(legacy)).not.toContain("already evaluates a PR on its own events");
  });

  it("a when= on the starting edge is an error: the sweep selects by its own rules", () => {
    const d = diags(dot({ edge: 'start -> approver [on="pull_request.opened", when="label=go"]' })).filter((x) => x.code === "edge.trigger-ignored");
    expect(d).toHaveLength(1);
    expect(d[0]!.message).toContain('when="label=go"');
    // …and such an edge adds no trigger.
    expect(wf(dot({ edge: 'start -> approver [on="pull_request.opened", when="label=go"]' }), "approver").on.pull_request).toBeUndefined();
  });

  it("an on= edge into a gate or a scheduled agent is an error", () => {
    expect(errors(dot({ edge: 'start -> gate [on="pull_request.opened"]' }))).toContain("edge.trigger-ignored");
    const sched = dot({ edge: "", extra: 'janitor [type=scheduled-agent, role="agents/roles/janitor.md", schedule="0 * * * *"]\n  start -> janitor [on="issues.opened"]' });
    expect(errors(sched)).toContain("edge.trigger-ignored");
  });

  it("a when=-only edge into a scheduled node is the graph's record of a handoff, as before", () => {
    expect(errors(dot({ edge: 'approver -> gate [when="verdict=approve"]' }))).toEqual([]);
  });

  it('on="workflow_dispatch" is the trigger a scheduled node already has', () => {
    expect(errors(dot({ edge: 'start -> gate [on="workflow_dispatch"]' }))).toEqual([]);
  });
});
