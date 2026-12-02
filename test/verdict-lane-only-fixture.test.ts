/**
 * The verdict-lane-only fixture (test/fixtures/verdict-lane-only): the harness
 * issue #66 describes, with every new option on, and its generated workflows
 * checked in — so CI's workflow lint (actionlint over test/fixtures/**) sees the
 * rules job, the carry job, an event-started sweep, wait_for and recheck_on.
 * Here: the checked-in files are exactly what this compiler generates, and the
 * harness validates clean. Regenerate with the built CLI:
 *   npm run build && (cd test/fixtures/verdict-lane-only && node ../../../dist/cli/index.cjs build)
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadHarness } from "../src/config/load.js";
import { compile } from "../src/index.js";
import { validate } from "../src/validate/validate.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = join(root, "test/fixtures/verdict-lane-only");
const base = join(fixture, ".github");
const readFile = (rel: string) => {
  try {
    return readFileSync(join(base, rel), "utf8");
  } catch {
    return undefined;
  }
};
function load() {
  const { harness, parseErrors } = loadHarness(join(base, "harness.dot"), join(base, "agents/foundry.config.yaml"));
  expect(parseErrors).toEqual([]);
  return harness;
}

describe("the verdict-lane-only fixture", () => {
  it("validates with no errors and no warnings", () => {
    const d = validate(load(), { readFile, fileExists: (p) => readFile(p) !== undefined });
    expect(d.filter((x) => x.level !== "info").map((x) => `${x.level} ${x.code}`)).toEqual([]);
  });

  it("its checked-in workflows are what this compiler generates — every file, and no stray one", () => {
    const out = compile(load(), { readFile }, { specDir: ".github" }).files.filter((f) => f.path.includes("/workflows/"));
    expect(out.map((f) => f.path).sort()).toEqual([".github/workflows/approver.yml", ".github/workflows/gate.yml"]);
    const drift = out.filter((f) => readFileSync(join(fixture, f.path), "utf8") !== f.contents).map((f) => f.path);
    expect(drift).toEqual([]);
    expect(readdirSync(join(base, "workflows")).sort()).toEqual(["approver.yml", "gate.yml"]);
  });

  it("holds every job and trigger the new attributes add, for the lint to see", () => {
    const approver = yaml.load(readFileSync(join(base, "workflows/approver.yml"), "utf8")) as any;
    expect(Object.keys(approver.jobs)).toEqual(["approver_select", "approver_rules", "approver_carry", "approver", "approver_mark", "approver_explain"]);
    expect(approver.on.pull_request).toEqual({ types: ["opened", "synchronize", "ready_for_review"], branches: ["main"] });
    const select = approver.jobs.approver_select.steps.find((s: any) => s.id === "select");
    expect(select.env.WAIT_FOR).toBe("300 review-app review-bot");
    expect(approver.jobs.approver_rules.steps.some((s: any) => s.with?.mode === "rule-verdicts")).toBe(true);
    expect(approver.jobs.approver_carry.steps.some((s: any) => s.with?.mode === "latest-rejections")).toBe(true);
    expect(approver.jobs.approver.steps.find((s: any) => s.name === "Post the review").env.VERDICT_CHECK).toBe("gp-foundry/verdict (approver)");
    const gate = yaml.load(readFileSync(join(base, "workflows/gate.yml"), "utf8")) as any;
    expect(gate.on.workflow_run).toEqual({ workflows: ["CI"], types: ["completed"] });
    const step = gate.jobs.gate.steps.find((s: any) => String(s.uses).includes("merge-gate"));
    expect(step.with["lane-workflows"]).toBe(".github/workflows/approver.yml");
    expect(step.with["verdict-scan"]).toBe("true");
  });

  it("no pull-request or workflow-run value is spliced into any script", () => {
    for (const file of ["approver.yml", "gate.yml"]) {
      const w = yaml.load(readFileSync(join(base, "workflows", file), "utf8")) as any;
      for (const job of Object.values<any>(w.jobs)) for (const s of job.steps) if (s.run) expect(s.run).not.toContain("${{");
    }
  });
});
