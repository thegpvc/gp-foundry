/**
 * #66 D — a quiet verdict lane with no reviewer lane ahead of it. Its PRs carry
 * no bot review, so the gate's `reviewed-by:` search cannot find them; the gate
 * is told to also scan for the verdict check (`verdict-scan`). Here: the compiled
 * input, the validation, and the scan itself against a stub GraphQL. (The gate's
 * pass using it: actions/merge-gate/src/schedule.test.ts.)
 */
import { describe, it, expect } from "vitest";
import yaml from "js-yaml";
import { parseDot } from "../src/parser/parse.js";
import { loadConfig } from "../src/config/load.js";
import { compile } from "../src/index.js";
import { validate } from "../src/validate/validate.js";
import { scanVerdictCandidates, VERDICT_SCAN_CAP } from "../src/shared/candidates.js";
import type { FoundryConfig, Harness } from "../src/ir/types.js";

const APP = { app_id_secret: "AGENT_APP_ID", app_key_secret: "AGENT_APP_PRIVATE_KEY", bot_login: "agent-app[bot]" };
const dot = (approver = "", gate = 'merge="off"') => `digraph t {
  approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review"${approver ? ", " + approver : ""}]
  gate     [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", ${gate}]
}`;
function harness(d: string): Harness {
  const g = parseDot(d);
  expect(g.errors).toEqual([]);
  const config = { ...loadConfig(undefined), identity: APP, rollout: {} } as FoundryConfig;
  return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
}
const gateInputs = (d: string) =>
  (yaml.load(compile(harness(d)).files.find((f) => f.path.endsWith("/gate.yml"))!.contents) as any).jobs.gate.steps.find((s: any) => String(s.uses).includes("merge-gate")).with;
const codes = (d: string) => validate(harness(d)).map((x) => x.code);

describe("the compiled gate", () => {
  it("scans for the verdict check when a quiet lane has no reviewer lane ahead of it", () => {
    const w = gateInputs(dot('quiet_verdicts="APPROVE"'));
    expect(w["verdict-scan"]).toBe("true");
    expect(w["verdict-checks"]).toBe("gp-foundry/verdict (approver)");
  });

  it("not with requires_review=true (the bot's review is there to be searched for), nor without quiet verdicts", () => {
    expect(gateInputs(dot('quiet_verdicts="APPROVE", requires_review=true'))["verdict-scan"]).toBeUndefined();
    expect(gateInputs(dot())["verdict-scan"]).toBeUndefined();
  });
});

describe("validation", () => {
  it("a single gate finds the quiet verdict: no warning", () => {
    expect(codes(dot('quiet_verdicts="APPROVE"'))).not.toContain("node.quiet-verdicts-unfindable");
  });
  it("without a single gate nothing lists PRs by their verdict check: still a warning", () => {
    expect(codes(dot('quiet_verdicts="APPROVE"', 'mode="evaluate"'))).toContain("node.quiet-verdicts-unfindable");
  });
});

describe("scanVerdictCandidates", () => {
  const node = (n: number, suites: string[], over: Record<string, unknown> = {}) => ({
    number: n,
    title: `PR ${n}`,
    headRefOid: `sha${n}`,
    baseRefName: "main",
    isDraft: false,
    updatedAt: "2026-11-16T00:00:00Z",
    author: { __typename: "User", login: "alice" },
    labels: { nodes: [{ name: "x" }] },
    reviewRequests: { totalCount: 0 },
    commits: { nodes: [{ commit: { oid: `sha${n}`, checkSuites: { nodes: suites.map((slug) => ({ app: { slug } })) } } }] },
    ...over,
  });
  const api = (pages: unknown[][]) => {
    const calls: any[] = [];
    const graphql = async <T,>(_q: string, vars: Record<string, unknown>): Promise<T> => {
      calls.push(vars);
      const i = vars.cursor ? Number(vars.cursor) : 0;
      return { repository: { pullRequests: { pageInfo: { hasNextPage: i + 1 < pages.length, endCursor: String(i + 1) }, nodes: pages[i] ?? [] } } } as T;
    };
    return { graphql, calls };
  };
  const o = { owner: "o", repo: "r", base: "main", checks: ["gp-foundry/verdict (approver)"], app: "Agent-App" };

  it("keeps the PRs whose head carries the check from the harness App (slug compared without case)", async () => {
    const { graphql, calls } = api([[node(1, ["agent-app"]), node(2, []), node(3, ["someone-else"]), node(4, ["someone-else", "agent-app"])]]);
    const r = await scanVerdictCandidates(graphql, o);
    expect(r.candidates.map((c) => c.number)).toEqual([1, 4]);
    expect(r.candidates[0]).toMatchObject({ sha: "sha1", base: "main", author: "alice", labels: ["x"], draft: false });
    expect(r.truncated).toBe(false);
    expect(calls[0]).toMatchObject({ owner: "o", repo: "r", base: "main", check: "gp-foundry/verdict (approver)" });
  });

  it("a suite on a commit that is no longer the head does not count", async () => {
    const stale = node(1, ["agent-app"], { headRefOid: "newer" });
    expect((await scanVerdictCandidates(api([[stale]]).graphql, o)).candidates).toEqual([]);
  });

  it("pages through the open PRs, and says so when it stops at the cap", async () => {
    const pages = Array.from({ length: VERDICT_SCAN_CAP / 50 + 2 }, (_, i) => [node(i + 1, ["agent-app"])]);
    const { graphql, calls } = api(pages);
    const r = await scanVerdictCandidates(graphql, o);
    expect(calls).toHaveLength(VERDICT_SCAN_CAP / 50);
    expect(r.truncated).toBe(true);
    expect(r.candidates).toHaveLength(VERDICT_SCAN_CAP / 50);
  });

  it("a failed query throws: the caller decides what an incomplete list means", async () => {
    await expect(scanVerdictCandidates(async () => { throw new Error("rate limited"); }, o)).rejects.toThrow("rate limited");
  });
});
