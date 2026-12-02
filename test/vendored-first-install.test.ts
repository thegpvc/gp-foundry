/**
 * Vendored mode, on the PR that installs the harness: the base branch has no
 * `.github/actions/merge-gate` and no merge policy yet. The rules job
 * (rule_verdicts=) and the carry job (carry_verdicts=) both call that action
 * from a base-branch checkout; they must then decide nothing and SUCCEED, and
 * the lane must get every selected head — never the PR's own copy of either.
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
import type { FoundryConfig, Harness } from "../src/ir/types.js";

const DOT = `digraph t {
  start    [type=start]
  approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review", rule_verdicts="protected-path, too-large", carry_verdicts=true]
  gate     [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", merge="off"]
  start -> approver [on="pull_request.opened, pull_request.synchronize"]
}`;
function harness(mode: "vendored" | "pinned"): Harness {
  const g = parseDot(DOT);
  expect(g.errors).toEqual([]);
  const config = {
    ...loadConfig(undefined),
    identity: { app_id_secret: "A", app_key_secret: "B", bot_login: "agent-app[bot]" },
    rollout: {},
    ...(mode === "vendored" ? { runtime: { mode: "vendored" } } : {}),
  } as FoundryConfig;
  return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
}
const jobs = (mode: "vendored" | "pinned"): any =>
  (yaml.load(compile(harness(mode), {}, { specDir: ".github" }).files.find((f) => f.path.endsWith("/approver.yml"))!.contents) as any).jobs;
const POLICY = ".github/agents/policy/merge.yaml";

/** Run a step's script in `cwd`; any call to gh fails the script (nothing may be read or posted). */
function runStep(step: any, env: Record<string, string>, cwd = mkdtempSync(join(tmpdir(), "gpf-first-"))) {
  const bin = mkdtempSync(join(tmpdir(), "gpf-first-bin-"));
  writeFileSync(join(bin, "gh"), "#!/usr/bin/env bash\necho \"gh must not be called: $*\" >&2\nexit 97\n");
  chmodSync(join(bin, "gh"), 0o755);
  const out = join(bin, "out");
  writeFileSync(out, "");
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries((step.env ?? {}) as Record<string, string>)) if (!String(v).includes("${{")) base[k] = String(v);
  let status = 0;
  let stdout = "";
  try {
    stdout = execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
      cwd,
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", ...base, ...env },
      encoding: "utf8",
    });
  } catch (e: any) {
    status = e.status ?? 1;
    stdout = (e.stdout ?? "") + (e.stderr ?? "");
  }
  const lines = readFileSync(out, "utf8").split("\n");
  const get = (k: string) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1);
  return { status, stdout, get };
}

describe("the compiled jobs, vendored", () => {
  for (const [job, action] of [["approver_rules", "rules"], ["approver_carry", "rejections"]] as const) {
    it(`${job}: a probe of the base checkout comes before the local action, which runs only when the harness is there`, () => {
      const steps = jobs("vendored")[job].steps;
      const names = steps.map((s: any) => s.name);
      const checkout = names.indexOf("Checkout the merge policy (base branch)");
      const probe = names.indexOf("Is the harness on the base branch yet?");
      const act = steps.findIndex((s: any) => s.id === action);
      expect(checkout).toBeGreaterThanOrEqual(0);
      expect(probe).toBe(checkout + 1);
      expect(act).toBe(probe + 1);
      expect(steps[act].uses).toBe("./.github/actions/merge-gate");
      expect(steps[act].if).toBe("${{ steps.harness.outputs.ready == 'true' }}");
      // Only the base branch is ever checked out in this job: there is no PR copy to fall back to.
      const checkouts = steps.filter((s: any) => String(s.uses ?? "").startsWith("actions/checkout"));
      expect(checkouts).toHaveLength(1);
      expect(checkouts[0].with.ref).toBe("main");
      expect(JSON.stringify(steps)).not.toContain("github.event.pull_request.head");
    });
  }

  it("pinned mode has no probe: the action is not a local path and reports a missing policy itself", () => {
    for (const job of ["approver_rules", "approver_carry"]) {
      const steps = jobs("pinned")[job].steps;
      expect(steps.some((s: any) => s.id === "harness")).toBe(false);
      expect(steps.every((s: any) => !String(s.if ?? "").includes("harness"))).toBe(true);
      expect(JSON.stringify(steps)).not.toContain("HARNESS_READY");
    }
  });
});

describe("the probe", () => {
  const probe = () => jobs("vendored").approver_rules.steps.find((s: any) => s.id === "harness");
  const tree = (o: { action?: boolean; policy?: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), "gpf-first-tree-"));
    if (o.action) {
      mkdirSync(join(dir, ".github/actions/merge-gate"), { recursive: true });
      writeFileSync(join(dir, ".github/actions/merge-gate/action.yml"), "name: merge-gate\n");
    }
    if (o.policy) {
      mkdirSync(join(dir, ".github/agents/policy"), { recursive: true });
      writeFileSync(join(dir, POLICY), "require_ci: true\n");
    }
    return dir;
  };

  it("ready only when the base branch has both the vendored action and the policy", () => {
    expect(probe().env.POLICY).toBe(POLICY);
    expect(runStep(probe(), {}, tree({ action: true, policy: true })).get("ready")).toBe("true");
    for (const o of [{}, { action: true }, { policy: true }]) {
      const r = runStep(probe(), {}, tree(o));
      expect(r.status).toBe(0);
      expect(r.get("ready")).toBe("false");
      expect(r.stdout).toContain("only happens while the harness itself is being installed");
    }
  });
});

describe("the harness is not on the base branch yet", () => {
  const selected = JSON.stringify([{ number: 5, sha: "5".repeat(40), base: "main" }, { number: 6, sha: "6".repeat(40), base: "main" }]);

  it("the rules job decides nothing, succeeds, and hands the lane every selected head", () => {
    const post = jobs("vendored").approver_rules.steps.find((s: any) => s.id === "post");
    expect(post.env).toMatchObject({ HARNESS_READY: "${{ steps.harness.outputs.ready }}", SELECTED: "${{ needs.approver_select.outputs.prs }}" });
    // The action step was skipped: its outputs are empty.
    const r = runStep(post, { HARNESS_READY: "false", SELECTED: selected, DECIDED: "", REMAINING: "" });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.get("prs")!)).toEqual(JSON.parse(selected));
    expect(r.get("count")).toBe("2");
    // The probe step itself failing to say (an empty output) is treated the same way.
    expect(JSON.parse(runStep(post, { HARNESS_READY: "", SELECTED: selected, DECIDED: "", REMAINING: "" }).get("prs")!)).toHaveLength(2);
  });

  it("the carry job carries nothing, succeeds, and hands the lane every head it was given", () => {
    const carry = jobs("vendored").approver_carry.steps.find((s: any) => s.id === "carry");
    expect(carry.env.HARNESS_READY).toBe("${{ steps.harness.outputs.ready }}");
    const r = runStep(carry, { HARNESS_READY: "false", PRS: selected, REJECTIONS: "" });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.get("prs")!)).toEqual(JSON.parse(selected));
    expect(r.get("count")).toBe("2");
  });

  it("the lane and its mark job follow the carry job as always: an empty decision skips nothing", () => {
    const j = jobs("vendored");
    expect(j.approver.needs).toEqual(["approver_carry"]);
    expect(j.approver.if).toBe("needs.approver_carry.outputs.count != '0'");
  });

  it("once the harness is there the scripts go on as before (and do read)", () => {
    const post = jobs("vendored").approver_rules.steps.find((s: any) => s.id === "post");
    const r = runStep(post, { HARNESS_READY: "true", SELECTED: selected, DECIDED: "[]", REMAINING: selected });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.get("prs")!)).toHaveLength(2);
    const carry = jobs("vendored").approver_carry.steps.find((s: any) => s.id === "carry");
    // It tries to read the pull request: the stub gh refuses, and the head goes to the agent.
    const c = runStep(carry, { HARNESS_READY: "true", PRS: selected, REJECTIONS: "{}" });
    expect(c.stdout).toContain("could not read the pull request");
  });
});
