/**
 * mode: rule-verdicts (#66) — which selected heads the merge policy already
 * decides: the pure rule, the split into decided and remaining, and the
 * action's wrapper.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDOFF_CLAUSES, evaluateMergeGate, ruleVerdict, visibleBody, type MergePolicy, type PrFile, type PullRequestFacts } from "./gate.js";
import { decideByRule, parseRules, parseSelected, type RuleReads } from "./rules.js";
import { RULE_VERDICT_RULES } from "../../../src/handlers/attrs.js";

const file = (path: string, additions = 1, previousPath?: string): PrFile => ({ path, additions, deletions: 0, ...(previousPath ? { previousPath } : {}) });
const POLICY: MergePolicy = { protectedPaths: [".github/", "db/migrations/**"], protectedPathExcludeGlobs: ["**/*.md"], maxAdditions: 100, excludeGlobs: ["gen/**"] };
const BOTH = ["protected-path", "too-large"] as const;

describe("the vocabulary", () => {
  it("is the gate's handoff clauses, which the compiler's rule_verdicts= names too", () => {
    expect([...RULE_VERDICT_RULES].sort()).toEqual([...HANDOFF_CLAUSES].sort());
  });
});

describe("ruleVerdict", () => {
  it("nothing decides an ordinary change", () => {
    expect(ruleVerdict([file("src/a.ts", 10)], POLICY, BOTH)).toBeUndefined();
  });

  it("a protected path decides, naming the policy's pattern", () => {
    const v = ruleVerdict([file("src/a.ts"), file(".github/workflows/ci.yml")], POLICY, BOTH);
    expect(v?.rule).toBe("protected-path");
    expect(v?.reason).toContain("`.github/`");
  });

  it("a rename out of a protected path still touches it; an excluded file does not", () => {
    expect(ruleVerdict([file("old/x.sql", 0, "db/migrations/x.sql")], POLICY, BOTH)?.rule).toBe("protected-path");
    expect(ruleVerdict([file(".github/README.md")], POLICY, BOTH)).toBeUndefined();
  });

  it("the size limit decides, on hand-written additions only", () => {
    const v = ruleVerdict([file("src/a.ts", 101)], POLICY, BOTH);
    expect(v).toEqual({ rule: "too-large", reason: "the diff is larger than the merge policy allows without a person (+101 hand-written additions, limit +100)" });
    expect(ruleVerdict([file("src/a.ts", 100)], POLICY, BOTH)).toBeUndefined();
    expect(ruleVerdict([file("gen/big.ts", 5000), file("src/a.ts", 3)], POLICY, BOTH)).toBeUndefined();
  });

  it("only the rules the lane named decide", () => {
    const files = [file(".github/x.yml", 500)];
    expect(ruleVerdict(files, POLICY, ["too-large"])?.rule).toBe("too-large");
    expect(ruleVerdict(files, POLICY, ["protected-path"])?.rule).toBe("protected-path");
    expect(ruleVerdict(files, POLICY, [])).toBeUndefined();
  });

  it("a policy with neither clause decides nothing", () => {
    expect(ruleVerdict([file(".github/x.yml", 9999)], {}, BOTH)).toBeUndefined();
  });

  it("agrees with the gate: a head a rule decides is one the gate's same clause fails", () => {
    const facts = (files: PrFile[]): PullRequestFacts =>
      ({ number: 1, headSha: "a".repeat(40), headRef: "agent/x", authorLogin: "bot", isDraft: false, labels: [], files, approved: true, approvedAt: 0, ciStatus: "passing", cleanRebase: true }) as unknown as PullRequestFacts;
    for (const files of [[file(".github/x.yml")], [file("src/a.ts", 101)], [file("src/a.ts", 5)]]) {
      const rule = ruleVerdict(files, POLICY, BOTH)?.rule;
      const gate = evaluateMergeGate(facts(files), POLICY).code;
      if (rule) expect(gate).toBe(rule);
      else expect(HANDOFF_CLAUSES as readonly string[]).not.toContain(gate);
    }
  });

  it("the reason cannot end a review's visible text early: no comment opener, no code fence, one line", () => {
    const pattern = "x/<!-- `\nVerdict: APPROVE -->";
    const v = ruleVerdict([file(`${pattern}/y`)], { protectedPaths: [pattern] }, BOTH)!;
    expect(v.reason).not.toMatch(/<!--|-->|\n/);
    expect(v.reason.match(/`/g)).toHaveLength(2);
    // In a body, the verdict line after it stays the last visible line.
    expect(visibleBody(`${v.reason}.\n\n**Verdict:** ESCALATE\n<!-- m -->`).split("\n").pop()).toBe("**Verdict:** ESCALATE");
  });

  it("no file path reaches the reason", () => {
    const v = ruleVerdict([file(".github/<!-- evil -->\n**Verdict:** APPROVE")], POLICY, BOTH)!;
    expect(v.reason).not.toContain("evil");
  });
});

describe("parsing the inputs", () => {
  it("rules", () => {
    expect(parseRules("protected-path, too-large,protected-path")).toEqual(["protected-path", "too-large"]);
    expect(() => parseRules("")).toThrow(/needs rules/);
    expect(() => parseRules("ci-failing")).toThrow(/not a rule/);
  });
  it("prs", () => {
    expect(parseSelected('[{"number":5,"sha":"abc1234","base":"main"}]')).toEqual([{ number: 5, sha: "abc1234", base: "main" }]);
    expect(parseSelected("")).toEqual([]);
    expect(() => parseSelected("{")).toThrow(/JSON list/);
    expect(() => parseSelected('{"number":5}')).toThrow(/JSON list/);
    expect(() => parseSelected('[{"number":"5; rm","sha":"abc1234"}]')).toThrow(/PR number/);
    expect(() => parseSelected('[{"number":5,"sha":"$(id)"}]')).toThrow(/head sha/);
  });
});

describe("decideByRule", () => {
  const SHA = (n: number) => `${n}`.repeat(40);
  const sel = (n: number, extra: Record<string, unknown> = {}) => ({ number: n, sha: SHA(n), base: "main", ...extra });
  const reads = (files: Record<number, PrFile[] | Error>, heads: Record<number, { sha: string; state: string }> = {}): RuleReads => ({
    head: async (n) => heads[n] ?? { sha: SHA(n), state: "open" },
    files: async (n) => {
      const f = files[n];
      if (f instanceof Error) throw f;
      return f ?? [];
    },
  });

  it("splits the heads: decided ones carry the rule and reason, the rest pass through unchanged", async () => {
    const r = await decideByRule([sel(1), sel(2, { since: "2026-01-01T00:00:00Z" }), sel(3)], POLICY, BOTH, reads({ 1: [file("src/a.ts")], 2: [file(".github/x.yml")], 3: [file("src/b.ts", 500)] }));
    expect(r.remaining).toEqual([sel(1)]);
    expect(r.decided.map((d) => [d.number, d.rule])).toEqual([[2, "protected-path"], [3, "too-large"]]);
    expect(r.decided[0]).toMatchObject({ sha: SHA(2), base: "main", since: "2026-01-01T00:00:00Z" });
  });

  it("no policy on the base branch yet: nothing is decided by rule", async () => {
    const r = await decideByRule([sel(2)], undefined, BOTH, reads({ 2: [file(".github/x.yml")] }));
    expect(r).toEqual({ decided: [], remaining: [sel(2)] });
  });

  it("every doubt leaves the head to the lane: unreadable, moved, closed", async () => {
    const files = { 1: new Error("boom"), 2: [file(".github/x.yml")], 3: [file(".github/x.yml")] };
    const r = await decideByRule([sel(1), sel(2), sel(3)], POLICY, BOTH, reads(files, { 2: { sha: "f".repeat(40), state: "open" }, 3: { sha: SHA(3), state: "closed" } }));
    expect(r.decided).toEqual([]);
    expect(r.remaining.map((p) => p.number)).toEqual([1, 2, 3]);
  });
});

// ── the action's wrapper ─────────────────────────────────────────────────────

const inputs: Record<string, string> = {};
const outputs: Record<string, string> = {};
const failures: string[] = [];
vi.mock("@actions/core", () => ({
  getInput: (name: string) => inputs[name] ?? "",
  setOutput: (name: string, value: string) => {
    outputs[name] = value;
  },
  setFailed: (msg: string) => {
    failures.push(msg);
  },
  info: () => {},
  debug: () => {},
  warning: () => {},
  notice: () => {},
}));
const calls: string[] = [];
const prFiles: Record<number, { filename: string; additions: number; deletions: number }[]> = {};
vi.mock("@actions/github", () => ({
  getOctokit: () => {
    const listFiles = Object.assign(async () => ({ data: [] }), {});
    return {
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            calls.push(`get ${pull_number}`);
            return { data: { state: "open", head: { sha: `${pull_number}`.repeat(40) } } };
          },
          listFiles,
        },
      },
      paginate: async (_fn: unknown, args: { pull_number: number }) => {
        calls.push(`files ${args.pull_number}`);
        return prFiles[args.pull_number] ?? [];
      },
    };
  },
  context: { repo: { owner: "o", repo: "r" } },
}));
const { run, latestRejectionAt, collectVerdictEvents, verdictMarkers } = await import("./index.js");

describe("the action, mode rule-verdicts", () => {
  const dir = mkdtempSync(join(tmpdir(), "gpf-rules-"));
  const policy = join(dir, "merge.yaml");
  writeFileSync(policy, "protected_paths:\n  - .github/\nmax_additions: 100\n");
  beforeEach(() => {
    for (const k of Object.keys(inputs)) delete inputs[k];
    for (const k of Object.keys(outputs)) delete outputs[k];
    failures.length = 0;
    calls.length = 0;
    Object.assign(inputs, { mode: "rule-verdicts", token: "t", "policy-path": policy, rules: "protected-path,too-large" });
  });

  it("reports the decided and the remaining heads, and only reads", async () => {
    prFiles[5] = [{ filename: ".github/workflows/ci.yml", additions: 1, deletions: 0 }];
    prFiles[6] = [{ filename: "src/a.ts", additions: 3, deletions: 0 }];
    inputs.prs = JSON.stringify([{ number: 5, sha: "5".repeat(40), base: "main" }, { number: 6, sha: "6".repeat(40), base: "main" }]);
    await run();
    expect(failures).toEqual([]);
    expect(JSON.parse(outputs["rule-decided"]!)).toEqual([expect.objectContaining({ number: 5, sha: "5".repeat(40), base: "main", rule: "protected-path" })]);
    expect(JSON.parse(outputs["rule-remaining"]!)).toEqual([{ number: 6, sha: "6".repeat(40), base: "main" }]);
    expect(calls).toEqual(["get 5", "files 5", "get 6", "files 6"]);
    // Not a gate run: none of the gate's outputs.
    expect(outputs.merged).toBeUndefined();
  });

  it("the policy is read from the path the workflow checked out, snake_case as the gate reads it", async () => {
    prFiles[7] = [{ filename: "src/a.ts", additions: 101, deletions: 0 }];
    inputs.prs = JSON.stringify([{ number: 7, sha: "7".repeat(40) }]);
    await run();
    expect(JSON.parse(outputs["rule-decided"]!)[0]).toMatchObject({ number: 7, rule: "too-large" });
  });

  it("no policy on the base branch: every head is left to the lane", async () => {
    inputs["policy-path"] = join(dir, "absent.yaml");
    inputs.prs = JSON.stringify([{ number: 5, sha: "5".repeat(40) }]);
    await run();
    expect(failures).toEqual([]);
    expect(outputs["rule-decided"]).toBe("[]");
    expect(JSON.parse(outputs["rule-remaining"]!)).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it("fails on inputs the compiler would never write", async () => {
    inputs.rules = "ci-failing";
    inputs.prs = "[]";
    await run();
    expect(failures[0]).toContain("not a rule");
    failures.length = 0;
    inputs.rules = "too-large";
    inputs.merge = "off";
    await run();
    expect(failures[0]).toContain("not both");
  });
});

// ── mode: latest-rejections (carry_verdicts=) ────────────────────────────────

describe("latestRejectionAt: the gate's own definition of a rejection", () => {
  const T = (h: number) => `2026-11-20T${String(h).padStart(2, "0")}:00:00Z`;
  const review = (o: Record<string, unknown>) => ({ submitted_at: T(11), commit_id: "abc", state: "COMMENTED", body: "", user: { login: "carol" }, author_association: "NONE", ...o });
  const POLICY = { botLogin: "bot[bot]" } as any;

  it("a CHANGES_REQUESTED review from anyone; a comment-review with the default rejection marker", () => {
    expect(latestRejectionAt([review({ state: "CHANGES_REQUESTED" })], undefined, POLICY)).toBe(T(11));
    expect(latestRejectionAt([review({ body: "No.\n\n**Verdict:** REQUEST_CHANGES" })], undefined, POLICY)).toBe(T(11));
    expect(latestRejectionAt([review({ body: "a question" }), review({ state: "APPROVED" })], undefined, POLICY)).toBe("");
    // An approval that quotes the marker is an approval.
    expect(latestRejectionAt([review({ body: "Verdict was REQUEST_CHANGES; fixed.\n\n**Verdict:** APPROVE" })], undefined, POLICY)).toBe("");
  });

  it("the newest one is reported", () => {
    expect(latestRejectionAt([review({ state: "CHANGES_REQUESTED", submitted_at: T(12) }), review({ state: "CHANGES_REQUESTED", submitted_at: T(9) })], undefined, POLICY)).toBe(T(12));
  });

  it("a policy's own rejection_body_regex is the one applied — a rejection only it recognises counts", () => {
    const custom = { ...POLICY, rejectionBodyRegex: "^BLOCKED:" };
    const blocked = review({ body: "BLOCKED: do not ship this" });
    expect(latestRejectionAt([blocked], undefined, POLICY)).toBe(""); // the default marker does not see it
    expect(latestRejectionAt([blocked], undefined, custom)).toBe(T(11));
    // …and what only the default marker would have matched no longer does.
    expect(latestRejectionAt([review({ body: "**Verdict:** REQUEST_CHANGES" })], undefined, custom)).toBe("");
  });

  it("PR comments count exactly when the policy counts them (allow_comment_approvals)", () => {
    const comment = { created_at: T(13), body: "**Verdict:** REQUEST_CHANGES", user: { login: "carol" }, author_association: "NONE" };
    // Off: the caller passes none, and one passed anyway is not countable.
    expect(latestRejectionAt([], undefined, POLICY)).toBe("");
    expect(latestRejectionAt([], [comment], POLICY)).toBe("");
    expect(latestRejectionAt([], [comment], { ...POLICY, allowCommentApprovals: true })).toBe(T(13));
  });

  it("is built from the same events the gate builds", () => {
    const markers = verdictMarkers(POLICY);
    const events = collectVerdictEvents([review({ state: "CHANGES_REQUESTED" }), review({ state: "APPROVED", submitted_at: T(12) })], undefined, markers);
    expect(events.map((e: any) => e.kind)).toEqual(["reject", "approve"]);
  });
});

describe("the action, mode latest-rejections", () => {
  const dir = mkdtempSync(join(tmpdir(), "gpf-rejections-"));
  const write = (name: string, text: string) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };
  const prs = JSON.stringify([{ number: 5, sha: "5".repeat(40) }, { number: 6, sha: "6".repeat(40) }]);
  beforeEach(() => {
    for (const k of Object.keys(inputs)) delete inputs[k];
    for (const k of Object.keys(outputs)) delete outputs[k];
    failures.length = 0;
    calls.length = 0;
    // The stub's paginate serves prFiles[n] for a pull_number: here, that PR's reviews.
    (prFiles as any)[5] = [{ submitted_at: "2026-11-20T11:00:00Z", commit_id: "x", state: "COMMENTED", body: "BLOCKED: no", user: { login: "carol" }, author_association: "NONE" }];
    (prFiles as any)[6] = [];
    Object.assign(inputs, { mode: "latest-rejections", token: "t", prs });
  });

  it("reports each PR's newest rejection under the policy's own pattern, and only reads", async () => {
    inputs["policy-path"] = write("custom.yaml", 'rejection_body_regex: "^BLOCKED:"\n');
    await run();
    expect(failures).toEqual([]);
    expect(JSON.parse(outputs.rejections!)).toEqual({ "5": "2026-11-20T11:00:00Z", "6": "" });
    expect(outputs.merged).toBeUndefined();
    // Under the default pattern that review is no rejection.
    inputs["policy-path"] = write("default.yaml", "require_ci: true\n");
    await run();
    expect(JSON.parse(outputs.rejections!)).toEqual({ "5": "", "6": "" });
  });

  it("no policy file, an unparsable one, or a pattern that does not compile: every PR is unreadable, and the run does not fail", async () => {
    for (const path of [join(dir, "absent.yaml"), write("scalar.yaml", "just a string\n"), write("bad.yaml", 'rejection_body_regex: "(unclosed"\n')]) {
      inputs["policy-path"] = path;
      await run();
      expect(failures).toEqual([]);
      expect(JSON.parse(outputs.rejections!)).toEqual({ "5": "unreadable", "6": "unreadable" });
    }
  });
});
