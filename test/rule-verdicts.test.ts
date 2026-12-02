/**
 * #66 C — rule_verdicts= on a verdict lane: where the merge policy's protected
 * paths or size limit already hand a head to a person, a `<node>_rules` job
 * posts the lane's ESCALATE verdict with the rule as the reason, and the agent
 * is not run on that head. Here: the compiled wiring, the post script against a
 * stub gh, and validation. (The rule itself: actions/merge-gate/src/rules.test.ts.)
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { parseDot } from "../src/parser/parse.js";
import { loadConfig } from "../src/config/load.js";
import { compile } from "../src/index.js";
import { validate } from "../src/validate/validate.js";
import { IS_VERDICT_JQ } from "../src/handlers/attrs.js";
import type { FoundryConfig, Harness } from "../src/ir/types.js";

const BOT = "agent-app[bot]";
const APP = { app_id_secret: "AGENT_APP_ID", app_key_secret: "AGENT_APP_PRIVATE_KEY", bot_login: BOT };

const dot = (o: { approver?: string; gate?: string; edge?: string; extra?: string } = {}) => `digraph t {
  start    [type=start]
  approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review"${o.approver ? ", " + o.approver : ""}]
  gate     [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", merge="off"${o.gate ? ", " + o.gate : ""}]
  ${o.edge ?? ""}
  ${o.extra ?? ""}
}`;
const ON = 'rule_verdicts="protected-path, too-large"';
function harness(d: string, cfg: Partial<FoundryConfig> = {}): Harness {
  const g = parseDot(d);
  expect(g.errors).toEqual([]);
  const config = { ...loadConfig(undefined), identity: APP, rollout: {}, ...cfg } as FoundryConfig;
  return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
}
const text = (d: string, name: string, cfg?: Partial<FoundryConfig>) =>
  compile(harness(d, cfg), {}, { specDir: ".github" }).files.find((f) => f.path.endsWith(`/${name}.yml`))!.contents;
const wf = (d: string, name: string, cfg?: Partial<FoundryConfig>): any => yaml.load(text(d, name, cfg));
const diags = (d: string, cfg?: Partial<FoundryConfig>) => validate(harness(d, cfg));
const errors = (d: string, cfg?: Partial<FoundryConfig>) => diags(d, cfg).filter((x) => x.level === "error").map((x) => x.code);

describe("the compiled workflow", () => {
  const w = () => wf(dot({ approver: ON }), "approver");

  it("a rules job sits between the select job and the lane", () => {
    expect(Object.keys(w().jobs)).toEqual(["approver_select", "approver_rules", "approver", "approver_mark"]);
    const rules = w().jobs.approver_rules;
    expect(rules.name).toBe("approver rules");
    expect(rules.needs).toEqual(["approver_select"]);
    expect(rules.if).toBe("needs.approver_select.outputs.count != '0'");
    expect(rules.outputs).toEqual({ prs: "${{ steps.post.outputs.prs }}", count: "${{ steps.post.outputs.count }}" });
  });

  it("the agent runs only on the heads the rules job left", () => {
    const lane = w().jobs.approver;
    expect(lane.needs).toEqual(["approver_rules"]);
    expect(lane.if).toBe("needs.approver_rules.outputs.count != '0'");
    expect(lane.strategy.matrix.pr).toBe("${{ fromJSON(needs.approver_rules.outputs.prs) }}");
    // …and the mark job records those heads, not the rule-decided ones.
    const mark = w().jobs.approver_mark;
    expect(mark.needs).toEqual(["approver_rules", "approver"]);
    expect(mark.steps[0].env.PRS).toBe("${{ needs.approver_rules.outputs.prs }}");
  });

  it("the rules job runs no agent and holds no agent secret", () => {
    const rules = w().jobs.approver_rules;
    expect(rules.steps.map((s: any) => s.name)).toEqual([
      "Mint app token",
      "Checkout the merge policy (base branch)",
      "Which heads does the merge policy already decide?",
      "Post the rule-decided verdicts",
    ]);
    const body = JSON.stringify(rules);
    expect(body).not.toContain("run-agent");
    expect(body).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(body).not.toContain("agent-setup");
  });

  it("the policy is the BASE branch's, on every trigger — never the PR's copy", () => {
    for (const edge of ["", 'start -> approver [on="pull_request.opened, pull_request.synchronize"]']) {
      const rules = wf(dot({ approver: ON, edge }), "approver").jobs.approver_rules;
      const checkout = rules.steps.find((s: any) => s.uses === "actions/checkout@v5");
      expect(checkout.with).toEqual({ ref: "main", "sparse-checkout": ".github/agents/policy", "fetch-depth": 1, token: "${{ github.token }}", "persist-credentials": false });
      const gate = rules.steps.find((s: any) => s.id === "rules");
      expect(gate.with).toEqual({
        mode: "rule-verdicts",
        rules: "protected-path,too-large",
        prs: "${{ needs.approver_select.outputs.prs }}",
        token: "${{ github.token }}",
        "policy-path": ".github/agents/policy/merge.yaml",
      });
    }
  });

  it("vendored: the action that decides comes from that base checkout too", () => {
    const rules = wf(dot({ approver: ON, edge: 'start -> approver [on="pull_request.opened"]' }), "approver", { runtime: { mode: "vendored" } as any }).jobs.approver_rules;
    const checkout = rules.steps.find((s: any) => s.name === "Checkout the merge policy (base branch)");
    expect(checkout.with.ref).toBe("main");
    expect(checkout.with["sparse-checkout"]).toBe(".github/agents/policy\n.github/actions/merge-gate");
    expect(rules.steps.find((s: any) => s.id === "rules").uses).toBe("./.github/actions/merge-gate");
    // The base checkout precedes the local action it provides.
    const names = rules.steps.map((s: any) => s.name);
    expect(names.indexOf("Checkout the merge policy (base branch)")).toBeLessThan(names.indexOf("Which heads does the merge policy already decide?"));
  });

  it("the verdict is posted with the lane's token, narrowed to pull requests; the job's own token only reads", () => {
    const rules = w().jobs.approver_rules;
    expect(rules.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    const mint = rules.steps.find((s: any) => s.id === "app-token");
    expect(mint.with["permission-pull-requests"]).toBe("write");
    expect(Object.keys(mint.with).filter((k) => k.startsWith("permission-"))).toEqual(["permission-pull-requests"]);
    const post = rules.steps.find((s: any) => s.id === "post");
    expect(post.env.GH_TOKEN).toBe("${{ steps.app-token.outputs.token }}");
    expect(post.env).toMatchObject({ NODE: "approver", BOT_LOGIN: BOT, VERDICT_LINE: "**Verdict:** ESCALATE", POST_MARKER: "PR #<n> head <sha>" });
    // Nothing from the run is spliced into the script.
    expect(post.run).not.toContain("${{");
  });

  it("github-token auth: the job's own token posts, so it may write pull requests", () => {
    const rules = wf(dot({ approver: ON }), "approver", { identity: { bot_login: "github-actions[bot]" } as any, auth: { mode: "github-token" } as any }).jobs.approver_rules;
    expect(rules.permissions["pull-requests"]).toBe("write");
  });

  it("the configured escalate word is the verdict", () => {
    const post = wf(dot({ approver: ON }), "approver", { verdicts: ["LGTM", "REWORK", "HUMAN"] as any }).jobs.approver_rules.steps.find((s: any) => s.id === "post");
    expect(post.env.VERDICT_LINE).toBe("**Verdict:** HUMAN");
  });

  it("dispatch= targets hear of a rule-decided verdict like any posted review", () => {
    const rules = wf(dot({ approver: `${ON}, dispatch="formal-approval.yml"` }), "approver").jobs.approver_rules;
    expect(rules.permissions.actions).toBe("write");
    const post = rules.steps.find((s: any) => s.id === "post");
    expect(post.env).toMatchObject({ DISPATCH_TARGETS: "formal-approval.yml pr", DISPATCH_TOKEN: "${{ github.token }}", BASE_BRANCH: "main" });
    expect(post.run).toContain('dispatch_to "$DISPATCH_TARGETS"');
  });

  it("the lane's own policy= wins over the gate's", () => {
    const d = dot({ approver: `${ON}, policy="agents/policy/merge.yaml"` });
    expect(wf(d, "approver").jobs.approver_rules.steps.find((s: any) => s.id === "rules").with["policy-path"]).toBe(".github/agents/policy/merge.yaml");
  });

  it("off: no rules job, and the workflow is the one every sweep had", () => {
    const off = wf(dot(), "approver");
    expect(Object.keys(off.jobs)).toEqual(["approver_select", "approver", "approver_mark"]);
    expect(off.jobs.approver.needs).toEqual(["approver_select"]);
    expect(off.jobs.approver_mark.needs).toEqual(["approver_select", "approver"]);
    // A malformed value compiles to off (validate reports it): the agent decides every head.
    expect(text(dot({ approver: 'rule_verdicts="nonsense"' }), "approver")).toBe(text(dot(), "approver"));
  });
});

// ── the post script, against a stub gh ───────────────────────────────────────

const GH_STUB = `#!/usr/bin/env bash
# Reads serve fixtures; a POST is recorded (and fails when FAIL_POST matches its path).
method=GET; path=""; jqe=""; input=""; fields=""
while [ $# -gt 0 ]; do case "$1" in
  --method) method="$2"; shift 2;; --jq) jqe="$2"; shift 2;; --input) input="$2"; shift 2;;
  --paginate) shift;; api) shift;; -f) fields="$fields $2"; shift 2;; -H) shift 2;; *) path="$1"; shift;; esac; done
if [ "$method" = "POST" ]; then
  if [ -n "\${FAIL_POST:-}" ] && [[ "$path" == *"$FAIL_POST"* ]]; then echo "gh: Unprocessable (HTTP 422)" >&2; exit 1; fi
  if [ -n "$input" ]; then jq -c --arg p "$path" '{path: $p, payload: .}' "$input" >> "$WRITES"; else jq -cn --arg p "$path" --arg f "$fields" '{path: $p, fields: $f}' >> "$WRITES"; fi
  echo '{}'; exit 0
fi
file="$FIXTURES/$(printf '%s' "$path" | sed 's/[^A-Za-z0-9]/_/g')"
[ -f "$file" ] || { echo "stub gh: no fixture for $path" >&2; exit 1; }
if [ -n "$jqe" ]; then jq -r "$jqe" "$file"; else cat "$file"; fi
`;

function runPost(step: any, env: Record<string, string>, fixtures: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "gpf-rules-"));
  const bin = join(dir, "bin");
  const fx = join(dir, "fx");
  mkdirSync(bin);
  mkdirSync(fx);
  writeFileSync(join(bin, "gh"), GH_STUB);
  chmodSync(join(bin, "gh"), 0o755);
  for (const [p, body] of Object.entries(fixtures)) writeFileSync(join(fx, p.replace(/[^A-Za-z0-9]/g, "_")), JSON.stringify(body));
  const out = join(dir, "out");
  const writes = join(dir, "writes");
  writeFileSync(out, "");
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(step.env as Record<string, string>)) if (!String(v).includes("${{")) base[k] = String(v);
  let stdout = "";
  let status = 0;
  try {
    stdout = execFileSync("bash", ["--noprofile", "--norc", "-c", step.run], {
      env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", FIXTURES: fx, WRITES: writes, GH_TOKEN: "t", DISPATCH_TOKEN: "t", ...base, ...env },
      encoding: "utf8",
    });
  } catch (e: any) {
    status = e.status ?? 1;
    stdout = (e.stdout ?? "") + (e.stderr ?? "");
  }
  const lines = readFileSync(out, "utf8").split("\n");
  const get = (k: string) => lines.find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1);
  const posted = existsSync(writes) ? readFileSync(writes, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { stdout, status, prs: JSON.parse(get("prs") ?? "null"), count: get("count"), posted };
}

describe("the post step", () => {
  const step = (approver = ON) => wf(dot({ approver }), "approver").jobs.approver_rules.steps.find((s: any) => s.id === "post");
  const SHA5 = "5".repeat(40);
  const decided = (extra: Record<string, unknown> = {}) => [{ number: 5, sha: SHA5, base: "main", rule: "protected-path", reason: "it touches the protected path `.github/`, which the merge policy reserves for a person", ...extra }];
  const remaining = [{ number: 6, sha: "6".repeat(40), base: "main" }];
  const REVIEWS = "repos/o/r/pulls/5/reviews?per_page=100";
  const env = (d: unknown = decided(), r: unknown = remaining) => ({ DECIDED: JSON.stringify(d), REMAINING: JSON.stringify(r) });

  it("posts the escalation on the decided head and hands the lane only the rest", () => {
    const r = runPost(step(), env(), { [REVIEWS]: [] });
    expect(r.status).toBe(0);
    expect(r.prs).toEqual(remaining);
    expect(r.count).toBe("1");
    expect(r.posted).toHaveLength(1);
    expect(r.posted[0].path).toBe("repos/o/r/pulls/5/reviews");
    const p = r.posted[0].payload;
    expect(p.commit_id).toBe(SHA5);
    expect(p.event).toBe("COMMENT");
    expect(p.body.split("\n")[0]).toBe(`PR #5 head ${SHA5}`);
    expect(p.body).toContain("it touches the protected path `.github/`");
    expect(p.body).toContain(`<!-- gp-foundry:posted:approver:${SHA5} -->`);
    expect(p.body).toContain("<!-- gp-foundry:rule-verdict:approver:protected-path -->");
  });

  it("what it posts is a verdict by the sweep's and the gate's own rule: the last visible line", () => {
    const body = runPost(step(), env(), { [REVIEWS]: [] }).posted[0].payload.body as string;
    const isVerdict = execFileSync("jq", ["-n", "--arg", "b", body, `{body: $b} | ${IS_VERDICT_JQ}`], { env: { ...process.env, VERDICT_LINES: "**Verdict:** APPROVE\n**Verdict:** REQUEST_CHANGES\n**Verdict:** ESCALATE" }, encoding: "utf8" }).trim();
    expect(isVerdict).toBe("true");
    const visible = body.replace(/<!--[\s\S]*?-->/g, "").trimEnd().split("\n");
    expect(visible[visible.length - 1]).toBe("**Verdict:** ESCALATE");
  });

  it("nothing decided: the lane gets every head and nothing is posted", () => {
    const r = runPost(step(), env([], [...remaining]), {});
    expect(r.status).toBe(0);
    expect(r.prs).toEqual(remaining);
    expect(r.posted).toEqual([]);
  });

  it("once per head: its own earlier verdict there is not posted again", () => {
    const mine = { user: { login: BOT }, commit_id: SHA5, submitted_at: "2026-11-20T10:00:00Z", body: `x\n\n**Verdict:** ESCALATE\n\n<!-- gp-foundry:posted:approver:${SHA5} -->` };
    const r = runPost(step(), env(), { [REVIEWS]: [mine] });
    expect(r.posted).toEqual([]);
    expect(r.prs).toEqual(remaining);
    // …unless a re-review was requested after it: then a fresh verdict is the answer.
    const again = runPost(step(), env(decided({ since: "2026-11-21T00:00:00Z" })), { [REVIEWS]: [mine] });
    expect(again.posted).toHaveLength(1);
    // Someone else's review, or the bot's on another head, is not this lane's verdict here.
    const other = runPost(step(), env(), { [REVIEWS]: [{ ...mine, user: { login: "mallory" } }, { ...mine, commit_id: "old" }] });
    expect(other.posted).toHaveLength(1);
  });

  it("a verdict that cannot be posted leaves the head to the agent, as without the rule", () => {
    const r = runPost(step(), { ...env(), FAIL_POST: "pulls/5/reviews" }, { [REVIEWS]: [] });
    expect(r.status).toBe(0);
    expect(r.prs).toEqual([...remaining, { number: 5, sha: SHA5, base: "main" }]);
    expect(r.count).toBe("2");
    expect(r.stdout).toContain("left to the lane's agent");
  });

  it("reviews that cannot be read: nothing posted, and no agent run on a head the rule decides", () => {
    const r = runPost(step(), env(), {});
    expect(r.status).toBe(0);
    expect(r.posted).toEqual([]);
    expect(r.prs).toEqual(remaining);
    expect(r.stdout).toContain("could not read its reviews");
  });

  it("a reason is data: shell and markdown metacharacters arrive as text", () => {
    const reason = "it touches the protected path `$(touch /tmp/x) \"; rm -rf ~ '\\`, which …";
    const r = runPost(step(), env(decided({ reason })), { [REVIEWS]: [] });
    expect(r.posted[0].payload.body).toContain(reason);
  });

  it("dispatch=: each posted verdict wakes the targets for its PR", () => {
    const r = runPost(step(`${ON}, dispatch="formal-approval.yml"`), env(), { [REVIEWS]: [] });
    expect(r.posted.map((p: any) => p.path)).toEqual(["repos/o/r/pulls/5/reviews", "repos/o/r/actions/workflows/formal-approval.yml/dispatches"]);
    expect(r.posted[1].fields).toContain("inputs[pr]=5");
  });
});

describe("validation", () => {
  it("a verdict lane with a gate's policy compiles clean", () => {
    expect(errors(dot({ approver: ON }))).toEqual([]);
    expect(errors(dot({ approver: 'rule_verdicts="protected-path"' }))).toEqual([]);
  });

  it("a bad value", () => {
    expect(errors(dot({ approver: 'rule_verdicts="ci-failing"' }))).toContain("node.bad-rule-verdicts");
    expect(errors(dot({ approver: 'rule_verdicts=""' }))).toContain("node.bad-rule-verdicts");
    expect(errors(dot({ approver: "rule_verdicts=true" }))).toContain("node.bad-rule-verdicts");
  });

  it("an unsupported node: only a verdict lane (a sweep with post=\"review\") has a step that posts for it", () => {
    const noPost = dot({ approver: ON }).replace(', post="review"', "");
    expect(errors(noPost)).toContain("node.rule-verdicts-unsupported");
    expect(errors(dot({ gate: ON }))).toContain("node.rule-verdicts-unsupported");
    const event = dot({ extra: `reviewer [type=pr-review, role="agents/roles/reviewer.md", context="pr-diff", post="review", ${ON}]\n  start -> reviewer [on="pull_request.opened"]` });
    expect(errors(event)).toContain("node.rule-verdicts-unsupported");
  });

  it("no policy to decide by", () => {
    const noGate = `digraph t { approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review", ${ON}] }`;
    expect(errors(noGate)).toContain("node.rule-verdicts-no-policy");
    const two = dot({ approver: ON, extra: 'gate2 [type=merge-gate, policy="agents/policy/other.yaml", schedule="*/10 * * * *", merge="off", check_name="other/approval"]' });
    expect(errors(two)).toContain("node.rule-verdicts-no-policy");
    // Naming one of them settles it.
    expect(errors(two.replace(ON, `${ON}, policy="agents/policy/other.yaml"`))).not.toContain("node.rule-verdicts-no-policy");
  });

  it("a conflicting combination: a policy the gate does not enforce", () => {
    expect(errors(dot({ approver: `${ON}, policy="agents/policy/strict.yaml"` }))).toContain("node.rule-verdicts-policy-mismatch");
  });

  it("vendored: the merge-gate action must be vendored for the rules job", () => {
    const noGate = `digraph t { approver [type=pr-review, role="agents/roles/approver.md", context="pr-review", select="sweep", schedule="*/15 * * * *", post="review", policy="agents/policy/merge.yaml", ${ON}] }`;
    const d = validate(harness(noGate, { runtime: { mode: "vendored" } as any }), { fileExists: (p) => !p.includes("actions/merge-gate") });
    expect(d.some((x) => x.code === "runtime.action-not-vendored" && x.message.includes("merge-gate"))).toBe(true);
  });
});
