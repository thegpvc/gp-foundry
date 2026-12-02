/**
 * #66 B — wait_for= on a sweep: the checks the verdict depends on. A head is
 * selected once each named check has reported (or has not appeared within its
 * grace) instead of once every check run on the head has concluded; the rest of
 * CI is left to the gate. A run for one PR waits in its select job for them.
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
import { parseWaitFor } from "../src/handlers/attrs.js";
import type { FoundryConfig, Harness, HarnessNode } from "../src/ir/types.js";

const BOT = "agent-bot[bot]";

const dot = (o: { approver?: string; edge?: string; gate?: string } = {}) => `digraph t {
  start    [type=start]
  approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review"${o.approver ? ", " + o.approver : ""}]
  gate     [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", merge="off"${o.gate ? ", " + o.gate : ""}]
  ${o.edge ?? ""}
}`;
const START = 'start -> approver [on="pull_request.opened, pull_request.synchronize"]';
function harness(d: string, hybrid = true): Harness {
  const g = parseDot(d);
  expect(g.errors).toEqual([]);
  const config = { ...loadConfig(undefined), identity: { bot_login: BOT }, ...(hybrid ? { rollout: {} } : {}) } as FoundryConfig;
  return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
}
const wf = (d: string, name: string, hybrid = true): any =>
  yaml.load(compile(harness(d, hybrid)).files.find((f) => f.path.endsWith(`/${name}.yml`))!.contents);
const diags = (d: string) => validate(harness(d));
const errors = (d: string) => diags(d).filter((x) => x.level === "error").map((x) => x.code);
const selectStep = (d: string, hybrid = true) => wf(d, "approver", hybrid).jobs.approver_select.steps.find((s: any) => s.id === "select");

/** A stub gh that serves fixtures; a fixture `<path>@<n>` is served from the n-th call for that path on. */
const GH_STUB = `#!/usr/bin/env bash
path=""; jqe=""
while [ $# -gt 0 ]; do case "$1" in --jq) jqe="$2"; shift 2;; --paginate) shift;; api) shift;; -H) shift 2;; *) path="$1"; shift;; esac; done
key="$(printf '%s' "$path" | sed 's/[^A-Za-z0-9]/_/g')"
count=$(( $(cat "$FIXTURES/$key.calls" 2>/dev/null || echo 0) + 1 ))
echo "$count" > "$FIXTURES/$key.calls"
file="$FIXTURES/$key"
i=$count
while [ "$i" -gt 1 ]; do if [ -f "$FIXTURES/$key@$i" ]; then file="$FIXTURES/$key@$i"; break; fi; i=$((i - 1)); done
[ -f "$file" ] || { echo "stub gh: no fixture for $path" >&2; exit 1; }
if [ -n "$jqe" ]; then jq -r "$jqe" "$file"; else cat "$file"; fi
`;

function runSelect(step: any, scoped: unknown[], fixtures: Record<string, unknown>, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gpf-waitfor-"));
  const bin = join(dir, "bin");
  const fx = join(dir, "fx");
  mkdirSync(bin);
  mkdirSync(fx);
  writeFileSync(join(bin, "gh"), GH_STUB);
  chmodSync(join(bin, "gh"), 0o755);
  for (const [p, body] of Object.entries(fixtures)) {
    const [path, nth] = p.split("@@");
    writeFileSync(join(fx, path!.replace(/[^A-Za-z0-9]/g, "_") + (nth ? `@${nth}` : "")), JSON.stringify(body));
  }
  const out = join(dir, "out");
  writeFileSync(out, "");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(step.env as Record<string, string>)) if (!String(v).includes("${{")) env[k] = String(v);
  let stdout = "";
  let status = 0;
  try {
    stdout = execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "99", FIXTURES: fx, ...env, SCOPED: JSON.stringify(scoped), SCOPE_LISTED: "true", WAIT_POLL_SECONDS: "0", ...extra },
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

const NAMED = (n: number) => `repos/o/r/commits/sha${n}/check-runs?per_page=100`;
const ALL = (n: number) => `repos/o/r/commits/sha${n}/check-runs?per_page=100&filter=all`;
const run = (name: string, status = "completed") => ({ name, status, app: { slug: "github-actions" } });
const head = (n: number, checks: unknown[]) => ({
  [NAMED(n)]: { check_runs: checks },
  [ALL(n)]: { check_runs: checks },
  [`repos/o/r/pulls/${n}/reviews?per_page=100`]: [],
});
const pr = (n: number, quiet = 3600) => ({ number: n, sha: `sha${n}`, base: "main", requested: 0, quiet });
const numbers = (r: { prs?: any[] }) => (r.prs ?? []).map((p) => p.number);

describe("parsing", () => {
  const node = (v: unknown) => ({ id: "approver", attrs: { wait_for: v } }) as unknown as HarnessNode;
  it("check names, each with an optional grace to appear (default 90 s, as for gates=)", () => {
    expect(parseWaitFor(node("review-bot, lint / eslint?300"))).toEqual([
      { name: "review-bot", graceSeconds: 90 },
      { name: "lint / eslint", graceSeconds: 300 },
    ]);
    expect(parseWaitFor(node("review-bot@Review-App?300, lint"))).toEqual([{ name: "review-bot", graceSeconds: 300, app: "review-app" }, { name: "lint", graceSeconds: 90 }]);
  });
  it("an `@` is a pin only as a trailing @<app-slug>; anywhere else it is part of the check's name", () => {
    const one = (v: string) => parseWaitFor(node(v))[0];
    expect(one("build (node@20)")).toEqual({ name: "build (node@20)", graceSeconds: 90 });
    expect(one("test @ ubuntu")).toEqual({ name: "test @ ubuntu", graceSeconds: 90 });
    expect(one("test @ubuntu")).toEqual({ name: "test @ubuntu", graceSeconds: 90 });
    expect(one("review-bot@not an app")).toEqual({ name: "review-bot@not an app", graceSeconds: 90 });
    expect(one("build (node@20)?120")).toEqual({ name: "build (node@20)", graceSeconds: 120 });
    // A pin on a name that has its own @.
    expect(one("build (node@20)@github-actions")).toEqual({ name: "build (node@20)", graceSeconds: 90, app: "github-actions" });
    // The one ambiguous shape, a name that ends "@<slug>": double the @ to keep it a name.
    expect(one("lint@v2")).toEqual({ name: "lint", graceSeconds: 90, app: "v2" });
    expect(one("lint@@v2")).toEqual({ name: "lint@v2", graceSeconds: 90 });
    expect(one("lint@@v2@github-actions?60")).toEqual({ name: "lint@v2", graceSeconds: 60, app: "github-actions" });
    expect(() => parseWaitFor(node("@github-actions"))).not.toThrow(); // a check literally named "@github-actions"
  });
  it("rejects what a sweep cannot wait on", () => {
    expect(() => parseWaitFor(node(""))).toThrow(/non-empty/);
    expect(() => parseWaitFor(node(true))).toThrow(/non-empty/);
    expect(() => parseWaitFor(node("ci.yml"))).toThrow(/workflow file/);
    expect(() => parseWaitFor(node("bot?info"))).toThrow(/bad suffix/);
    expect(() => parseWaitFor(node("bot?0"))).toThrow(/bad suffix/);
    expect(() => parseWaitFor(node("bot?30?60"))).toThrow(/bad suffix/);
    expect(() => parseWaitFor(node("?30"))).toThrow(/names no check/);
    expect(() => parseWaitFor(node("bot, bot?30"))).toThrow(/twice/);
  });
});

describe("the compiled select job", () => {
  const D = dot({ approver: 'wait_for="review-bot?300, lint"' });

  it("is told the checks, one `<grace> <name>` per line", () => {
    const env = selectStep(D).env;
    expect(env).toMatchObject({ WAIT_FOR: "300 - review-bot\n90 - lint", WAIT_SECONDS: "900", WAIT_POLL_SECONDS: "15" });
    expect(selectStep(dot({ approver: 'wait_for="review-bot@Review-App?300"' })).env.WAIT_FOR).toBe("300 review-app review-bot");
  });

  it("no longer waits for every check run, the commit status or CI to register", () => {
    const text = selectStep(D).run as string;
    expect(text).not.toContain("check-run(s) still running");
    expect(text).not.toContain("waiting for CI to register");
    expect(text).not.toContain("/status");
    expect(text).toContain("each check named by wait_for=");
  });

  it("a run for one PR may wait in the select job: its timeout covers the wait", () => {
    expect(wf(D, "approver").jobs.approver_select["timeout-minutes"]).toBe(10);
    expect(wf(dot({ approver: 'wait_for="review-bot"', edge: START }), "approver").jobs.approver_select["timeout-minutes"]).toBe(25);
  });

  it("off: the script is the one every sweep had", () => {
    const text = selectStep(dot()).run as string;
    expect(text).not.toContain("WAIT_FOR");
    expect(text).toContain("check-run(s) still running");
    expect(selectStep(dot()).env.WAIT_FOR).toBeUndefined();
    expect(wf(dot(), "approver").jobs.approver_select["timeout-minutes"]).toBe(10);
  });
});

describe("the scheduled sweep", () => {
  const step = () => selectStep(dot({ approver: 'wait_for="review-bot?300, lint"' }));

  it("selects a head whose named checks have reported, whatever the rest of CI is doing", () => {
    const r = runSelect(step(), [pr(1)], head(1, [run("review-bot"), run("lint"), run("e2e", "in_progress"), run("build", "queued")]));
    expect(numbers(r)).toEqual([1]);
  });

  it("concluded is not green: a failed named check has reported", () => {
    const r = runSelect(step(), [pr(1)], head(1, [{ ...run("review-bot"), conclusion: "failure" }, run("lint")]));
    expect(numbers(r)).toEqual([1]);
  });

  it("leaves a head whose named check is still running, and moves on to the next", () => {
    const r = runSelect(step(), [pr(1), pr(2)], { ...head(1, [run("review-bot", "in_progress"), run("lint")]), ...head(2, [run("review-bot"), run("lint")]) });
    expect(numbers(r)).toEqual([2]);
    expect(r.stdout).toContain("#1: review-bot is still running");
  });

  it("a check that has not appeared is waited for within its grace, counted from the PR's last change", () => {
    const fx = head(1, [run("lint")]);
    const young = runSelect(step(), [pr(1, 120)], fx);
    expect(numbers(young)).toEqual([]);
    expect(young.stdout).toContain("#1: review-bot has not reported yet");
    // Past its grace (300 s) it is not coming on this head: the lane decides without it.
    expect(numbers(runSelect(step(), [pr(1, 301)], fx))).toEqual([1]);
    // The default grace is 90 s.
    expect(numbers(runSelect(step(), [pr(1, 60)], head(1, [run("review-bot")])))).toEqual([]);
    expect(numbers(runSelect(step(), [pr(1, 91)], head(1, [run("review-bot")])))).toEqual([1]);
  });

  it("a check name with spaces and digits is matched whole", () => {
    const s = selectStep(dot({ approver: 'wait_for="3 lint / eslint (20)"' }));
    expect(numbers(runSelect(s, [pr(1, 10)], head(1, [run("3 lint / eslint (20)")])))).toEqual([1]);
    expect(numbers(runSelect(s, [pr(1, 10)], head(1, [run("lint / eslint (20)")])))).toEqual([]);
  });

  it("name@app: only a run that app wrote satisfies the wait — not a job of that name the PR adds", () => {
    const s = selectStep(dot({ approver: 'wait_for="review-bot@review-app?300"' }));
    const forged = { name: "review-bot", status: "completed", app: { slug: "github-actions" } };
    const real = (status: string) => ({ name: "review-bot", status, app: { slug: "Review-App" } });
    // The PR's own workflow reports a check of that name: the pinned wait is not satisfied.
    const r = runSelect(s, [pr(1, 120)], head(1, [forged]));
    expect(numbers(r)).toEqual([]);
    expect(r.stdout).toContain("#1: review-bot has not reported yet");
    expect(numbers(runSelect(s, [pr(1, 120)], head(1, [forged, real("in_progress")])))).toEqual([]);
    expect(numbers(runSelect(s, [pr(1, 120)], head(1, [forged, real("completed")])))).toEqual([1]);
    // Unpinned, any app's run of that name satisfies it (documented).
    expect(numbers(runSelect(step(), [pr(1, 120)], head(1, [forged, run("lint")])))).toEqual([1]);
  });

  it("a name with an @ in it is matched whole, in the script too", () => {
    const s = selectStep(dot({ approver: 'wait_for="build (node@20), test @ ubuntu"' }));
    expect(s.env.WAIT_FOR).toBe("90 - build (node@20)\n90 - test @ ubuntu");
    expect(numbers(runSelect(s, [pr(1, 10)], head(1, [run("build (node@20)"), run("test @ ubuntu")])))).toEqual([1]);
    expect(numbers(runSelect(s, [pr(1, 10)], head(1, [run("build (node@20)")])))).toEqual([]);
  });

  it("fails closed: check runs that cannot be read leave the head for the next sweep", () => {
    const fx: Record<string, unknown> = head(1, [run("review-bot"), run("lint")]);
    delete fx[NAMED(1)];
    const r = runSelect(step(), [pr(1)], fx);
    expect(r.status).toBe(0);
    expect(numbers(r)).toEqual([]);
    expect(r.stdout).toContain("#1: could not read check-runs");
  });

  it("the other rules still hold: a decided head is not selected again", () => {
    const fx = {
      ...head(1, [run("review-bot"), run("lint")]),
      "repos/o/r/pulls/1/reviews?per_page=100": [{ user: { login: BOT }, commit_id: "sha1", submitted_at: "2026-11-20T10:00:00Z", body: "Fine.\n\n**Verdict:** APPROVE" }],
    };
    const r = runSelect(step(), [pr(1)], fx);
    expect(numbers(r)).toEqual([]);
    expect(r.stdout).toContain("#1: already decided");
  });

  it("explain_on: the waiting head carries the reason", () => {
    const s = selectStep(dot({ approver: 'wait_for="review-bot", explain_on="gate"' }));
    const r = runSelect(s, [pr(1)], head(1, [run("review-bot", "in_progress")]));
    expect(JSON.parse(r.get("waiting")!)).toEqual([{ number: 1, sha: "sha1", title: "Waiting: review-bot is still running" }]);
  });

  it("non-hybrid sweeps wait the same way", () => {
    const text = selectStep(dot({ approver: 'wait_for="review-bot"' }), false).run as string;
    expect(text).toContain("has not reported yet");
    expect(text).not.toContain("check-run(s) still running");
  });
});

describe("a run for one PR waits for the named checks", () => {
  const step = () => selectStep(dot({ approver: 'wait_for="review-bot?300"', edge: START }));
  // The sweep's own jobs are on the head in an event's run; they are not what it waits for.
  const own = [run("approver select", "in_progress")];
  const live = (o: Record<string, unknown> = {}) => ({ "repos/o/r/pulls/5": { state: "open", draft: false, head: { sha: "sha5" }, ...o } });

  it("polls until the check reports, then selects the head", () => {
    const fx = {
      ...head(5, [run("review-bot", "in_progress"), run("e2e", "in_progress"), ...own]),
      // From the third read on, the review bot has finished; e2e has not.
      [`${NAMED(5)}@@3`]: { check_runs: [run("review-bot"), run("e2e", "in_progress"), ...own] },
      ...live(),
    };
    const r = runSelect(step(), [pr(5, 5)], fx, { ONLY_PR: "5", EVENT_PR: "5" });
    expect(r.status).toBe(0);
    expect(numbers(r)).toEqual([5]);
  });

  it("gives up after the wait budget and leaves the head to the schedule", () => {
    const r = runSelect(step(), [pr(5, 5)], head(5, [run("review-bot", "in_progress"), ...own]), { ONLY_PR: "5", EVENT_PR: "5", WAIT_SECONDS: "0" });
    expect(r.status).toBe(0);
    expect(numbers(r)).toEqual([]);
    expect(r.stdout).toContain("#5: review-bot is still running");
  });

  it("after a wait the PR is read again: a head that moved, a PR closed or made a draft, is not selected", () => {
    const waited = { ...head(5, [run("review-bot", "in_progress")]), [`${NAMED(5)}@@2`]: { check_runs: [run("review-bot")] } };
    for (const now of [live({ head: { sha: "newer" } }), live({ state: "closed" }), live({ draft: true }), {}]) {
      const r = runSelect(step(), [pr(5)], { ...waited, ...now }, { ONLY_PR: "5", EVENT_PR: "5" });
      expect(r.status).toBe(0);
      expect(numbers(r)).toEqual([]);
    }
    // No wait, no second read: a check that had already reported needs none.
    expect(numbers(runSelect(step(), [pr(5)], head(5, [run("review-bot")]), { ONLY_PR: "5", EVENT_PR: "5" }))).toEqual([5]);
  });

  it("the tests that need no waiting come first: a decided or given-up head is passed over without a poll", () => {
    const pending = head(5, [run("review-bot", "in_progress")]);
    const decided = { ...pending, "repos/o/r/pulls/5/reviews?per_page=100": [{ user: { login: BOT }, commit_id: "sha5", submitted_at: "2026-11-20T10:00:00Z", body: "x\n\n**Verdict:** APPROVE" }] };
    const r = runSelect(step(), [pr(5)], decided, { ONLY_PR: "5", EVENT_PR: "5", WAIT_POLL_SECONDS: "30" });
    expect(r.stdout).toContain("#5: already decided");
    expect(r.stdout).not.toContain("review-bot");
    const failed = { name: "gp-foundry/sweep-failed (approver)", status: "completed", app: { slug: "github-actions" } };
    const spent = head(5, [run("review-bot", "in_progress"), failed, failed, failed]);
    const g = runSelect(step(), [pr(5)], spent, { ONLY_PR: "5", EVENT_PR: "5", WAIT_POLL_SECONDS: "30" });
    expect(g.stdout).toContain("gave up on sha5");
  });

  it("a dispatched run waits too; the scheduled sweep never does", () => {
    const fx = { ...head(5, [run("review-bot", "in_progress")]), [`${NAMED(5)}@@2`]: { check_runs: [run("review-bot")] }, ...live() };
    expect(numbers(runSelect(step(), [pr(5)], fx, { ONLY_PR: "5", EVENT_PR: "" }))).toEqual([5]);
    expect(numbers(runSelect(step(), [pr(5)], fx, { ONLY_PR: "", EVENT_PR: "" }))).toEqual([]);
  });
});

describe("validation", () => {
  it("a well-formed wait_for= on a sweep compiles clean", () => {
    expect(errors(dot({ approver: 'wait_for="review-bot?300, lint"' }))).toEqual([]);
  });

  it("a bad value", () => {
    expect(errors(dot({ approver: 'wait_for="ci.yml"' }))).toContain("node.bad-wait-for");
    expect(errors(dot({ approver: 'wait_for="bot?soon"' }))).toContain("node.bad-wait-for");
    expect(errors(dot({ approver: "wait_for=true" }))).toContain("node.bad-wait-for");
  });

  it("an unsupported node: only a sweep selects heads", () => {
    const event = `digraph t {
      start [type=start]
      reviewer [type=pr-review, role="agents/roles/reviewer.md", context="pr-diff", wait_for="review-bot"]
      start -> reviewer [on="pull_request.opened"]
    }`;
    expect(errors(event)).toContain("node.wait-for-unsupported");
    expect(errors(dot({ gate: 'wait_for="review-bot"' }))).toContain("node.wait-for-unsupported");
  });

  it("a conflicting combination: a check that itself waits on this lane's verdict", () => {
    expect(errors(dot({ approver: 'wait_for="gp-foundry/approval (gate)"' }))).toContain("node.wait-for-own-check");
    expect(errors(dot({ approver: 'wait_for="fletch/approval"', gate: 'check_name="fletch/approval"' }))).toContain("node.wait-for-own-check");
    expect(errors(dot({ approver: 'wait_for="gp-foundry/swept (approver)"' }))).toContain("node.wait-for-own-check");
  });

  it("warns when events start a sweep that still waits for all of CI", () => {
    const warn = (d: string) => diags(d).filter((x) => x.code === "node.sweep-start-waits-for-ci");
    expect(warn(dot({ edge: START }))).toHaveLength(1);
    expect(warn(dot({ edge: START }))[0]!.level).toBe("warning");
    expect(warn(dot({ approver: 'wait_for="review-bot"', edge: START }))).toEqual([]);
    expect(warn(dot())).toEqual([]);
  });
});
