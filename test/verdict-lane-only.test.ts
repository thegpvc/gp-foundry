/**
 * #66 — the harness the issue describes, with everything on at once: one verdict
 * lane and the single gate, no reviewer lane. The pieces are tested one by one
 * elsewhere; this is that they compile together, cleanly.
 */
import { describe, it, expect } from "vitest";
import yaml from "js-yaml";
import { parseDot } from "../src/parser/parse.js";
import { loadConfig } from "../src/config/load.js";
import { compile } from "../src/index.js";
import { validate } from "../src/validate/validate.js";
import type { FoundryConfig, Harness } from "../src/ir/types.js";

const DOT = `digraph t {
  start    [type=start]
  approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review",
            wait_for="review-bot?300", quiet_verdicts="APPROVE", explain_on="gate", rule_verdicts="protected-path, too-large"]
  gate     [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", merge="off", recheck_on="CI, approver"]
  start -> approver [on="pull_request.opened, pull_request.synchronize"]
}`;

function harness(): Harness {
  const g = parseDot(DOT);
  expect(g.errors).toEqual([]);
  const config = {
    ...loadConfig(undefined),
    identity: { app_id_secret: "AGENT_APP_ID", app_key_secret: "AGENT_APP_PRIVATE_KEY", bot_login: "agent-app[bot]" },
    rollout: {},
  } as FoundryConfig;
  return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
}

describe("a verdict lane with no reviewer lane", () => {
  it("validates with no errors and no warnings about the lane", () => {
    const d = validate(harness()).filter((x) => x.where?.node === "approver" || x.where?.node === "gate" || x.where?.edge);
    expect(d.map((x) => `${x.level} ${x.code}`)).toEqual([]);
  });

  it("the approver starts on a push, waits only for the named check, and delivers APPROVE as a check", () => {
    const files = compile(harness()).files;
    const approver = yaml.load(files.find((f) => f.path.endsWith("/approver.yml"))!.contents) as any;
    expect(approver.on.pull_request).toEqual({ types: ["opened", "synchronize", "ready_for_review"], branches: ["main"] });
    expect(approver.concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
    expect(Object.keys(approver.jobs)).toEqual(["approver_select", "approver_rules", "approver", "approver_mark", "approver_explain"]);
    const select = approver.jobs.approver_select.steps.find((s: any) => s.id === "select");
    expect(select.env.WAIT_FOR).toBe("300 - review-bot");
    const post = approver.jobs.approver.steps.find((s: any) => s.name === "Post the review");
    expect(post.env.VERDICT_CHECK).toBe("gp-foundry/verdict (approver)");
    // The only agent step is in the lane, which runs on what the rules job left.
    const agents = Object.entries<any>(approver.jobs).filter(([, j]) => j.steps.some((s: any) => String(s.uses ?? "").includes("run-agent"))).map(([id]) => id);
    expect(agents).toEqual(["approver"]);
    expect(approver.jobs.approver.needs).toEqual(["approver_rules"]);
  });

  it("the gate finds the quiet verdict by itself and is asked again when CI or the approver's run ends", () => {
    const gate = yaml.load(compile(harness()).files.find((f) => f.path.endsWith("/gate.yml"))!.contents) as any;
    expect(gate.on.workflow_run.workflows).toEqual(["CI", "approver"]);
    const step = gate.jobs.gate.steps.find((s: any) => String(s.uses).includes("merge-gate"));
    expect(step.with["verdict-scan"]).toBe("true");
    // The event-started sweep's jobs sit on the PR's head; the gate is told they are not CI.
    expect(step.with["lane-workflows"]).toBe(".github/workflows/approver.yml");
    expect(step.with["lane-checks"]).toBe("approver select\napprover rules\napprover carry\napprover mark\napprover explain\napprover #*");
    expect(step.with["verdict-checks"]).toBe("gp-foundry/verdict (approver)");
  });
});
