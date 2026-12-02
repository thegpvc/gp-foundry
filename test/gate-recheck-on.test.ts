/**
 * #66 E — recheck_on= on a single gate: when a run of a named workflow completes
 * for a pull request, the gate evaluates that PR at once (GitHub's workflow_run
 * event), so a verdict that landed before CI finished does not wait for the cron.
 */
import { describe, it, expect } from "vitest";
import yaml from "js-yaml";
import { parseDot } from "../src/parser/parse.js";
import { loadConfig } from "../src/config/load.js";
import { compile } from "../src/index.js";
import { validate } from "../src/validate/validate.js";
import type { FoundryConfig, Harness } from "../src/ir/types.js";

const APP = { app_id_secret: "AGENT_APP_ID", app_key_secret: "AGENT_APP_PRIVATE_KEY", bot_login: "agent-app[bot]" };
const dot = (gate = "", approver = "") => `digraph t {
  approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review"${approver ? ", " + approver : ""}]
  gate     [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", merge="off"${gate ? ", " + gate : ""}]
}`;
function harness(d: string): Harness {
  const g = parseDot(d);
  expect(g.errors).toEqual([]);
  const config = { ...loadConfig(undefined), identity: APP, rollout: {} } as FoundryConfig;
  return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
}
const text = (d: string, name = "gate") => compile(harness(d)).files.find((f) => f.path.endsWith(`/${name}.yml`))!.contents;
const wf = (d: string): any => yaml.load(text(d));
const errors = (d: string) => validate(harness(d)).filter((x) => x.level === "error").map((x) => x.code);
const WF_PR = "(github.event.workflow_run.head_repository.full_name == github.repository && github.event.workflow_run.pull_requests[0].number)";
const ON = 'recheck_on="CI, Lint / all"';

describe("the compiled gate", () => {
  it("hears the named workflows complete, beside the events it already had", () => {
    const w = wf(dot(ON));
    expect(w.on.workflow_run).toEqual({ workflows: ["CI", "Lint / all"], types: ["completed"] });
    expect(w.on.schedule).toBeTruthy();
    expect(w.on.pull_request).toBeTruthy();
    expect(w.on.pull_request_review).toBeTruthy();
  });

  it("evaluates the PR the completed run belongs to", () => {
    const step = wf(dot(ON)).jobs.gate.steps.find((s: any) => String(s.uses).includes("merge-gate"));
    // (The workflow_run term is false when it does not apply: the trailing '' keeps the input empty then.)
    expect(step.with["pr-number"]).toBe(`\${{ github.event.pull_request.number || ${WF_PR} || '' }}`);
    // A gate that also takes a PR by dispatch keeps that, last.
    const nudged = wf(dot(ON, 'quiet_verdicts="APPROVE"')).jobs.gate.steps.find((s: any) => String(s.uses).includes("merge-gate"));
    expect(nudged.with["pr-number"]).toBe(`\${{ github.event.pull_request.number || ${WF_PR} || inputs.pr }}`);
  });

  it("a run with no PR (a fork's, a scheduled one) does nothing; every other run is admitted as before", () => {
    const off = wf(dot()).jobs.gate.if as string;
    const on = wf(dot(ON)).jobs.gate.if as string;
    // Only from a run of this repository's own branch is a PR number taken at all.
    expect(on).toBe(`${off} || (github.event_name == 'workflow_run' && ${WF_PR})`);
  });

  it("the run takes that PR's slot, newest wins, like any event on the PR", () => {
    const pr = `(github.event.pull_request.number || ${WF_PR} || '')`;
    expect(wf(dot(ON)).concurrency).toEqual({
      // A workflow_run with no PR never takes the scheduled pass's slot ('gate'), where it would replace a waiting pass.
      group: `\${{ ${pr} && format('gate-pr-{0}', ${pr}) || github.event_name == 'workflow_run' && format('gate-noop-{0}', github.run_id) || 'gate' }}`,
      "cancel-in-progress": `\${{ ${pr} && true || false }}`,
    });
  });

  it("nothing from the workflow_run payload reaches a script's text", () => {
    for (const job of Object.values<any>(wf(dot(`${ON}, dispatch="approver"`)).jobs)) for (const s of job.steps) if (s.run) expect(s.run).not.toContain("github.event");
  });

  it("off: the gate is byte-identical", () => {
    expect(text(dot('recheck_on=""'))).toBe(text(dot()));
    expect(wf(dot()).on.workflow_run).toBeUndefined();
  });
});

describe("validation", () => {
  it("workflow names on a single gate compile clean", () => {
    expect(errors(dot(ON))).toEqual([]);
  });
  it("a bad value: empty, or a file where a name is needed", () => {
    expect(errors(dot('recheck_on=""'))).toContain("node.bad-recheck-on");
    expect(errors(dot('recheck_on="ci.yml"'))).toContain("node.bad-recheck-on");
    expect(errors(dot("recheck_on=true"))).toContain("node.bad-recheck-on");
  });
  it("an unsupported node: only a scheduled single gate", () => {
    expect(errors(dot("", ON))).toContain("node.recheck-on-unsupported");
    const evaluate = dot(ON).replace('merge="off"', 'mode="evaluate"');
    expect(errors(evaluate)).toContain("node.recheck-on-unsupported");
  });
  it("a conflicting combination: the gate's own workflow would restart itself for ever", () => {
    expect(errors(dot('recheck_on="CI, gate"'))).toContain("node.recheck-on-self");
    expect(errors(dot('title="Fletch gate", recheck_on="Fletch gate"'))).toContain("node.recheck-on-self");
  });
});
