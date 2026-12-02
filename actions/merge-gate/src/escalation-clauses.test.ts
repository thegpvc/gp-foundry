/**
 * #65 — a person's sign-off of an escalation also clears `protected-path` and
 * `too-large` on that head: the path or the size is what the head was escalated
 * for. On a head that was not escalated the two clauses decide as before,
 * whoever approves. The issue's outcome table, row by row.
 */
import { describe, it, expect, vi } from "vitest";
import { checkVerdict, evaluateMergeGate, ESCALATION_CLAUSES, type HeadVerdict, type MergePolicy, type PullRequestFacts } from "./gate.js";

vi.mock("@actions/core", () => ({ getInput: () => "", setOutput: () => {}, setFailed: () => {}, info: () => {}, debug: () => {}, warning: () => {}, notice: () => {} }));
vi.mock("@actions/github", () => ({ getOctokit: () => ({}), context: { repo: { owner: "o", repo: "r" } } }));
const { renderCheckOutput } = await import("./index.js");

const NOW = Date.parse("2026-07-01T12:00:00Z");
const SHA = "abc1234def5678";
const BASE: MergePolicy = { protectedPaths: ["db/migrations/"], maxAdditions: 1000, requireCi: true };

type Verdict = "ESCALATE" | "APPROVE" | "REQUEST_CHANGES" | "none";
type Signoff = "none" | "person" | "app";
const HEADS = {
  "protected-path": [{ path: "db/migrations/0002.sql", additions: 3, deletions: 0 }],
  "too-large": [{ path: "src/big.ts", additions: 5000, deletions: 0 }],
} as const;
type Clause = keyof typeof HEADS;

/** A head on which everything passes except the clause under test, with the agent's verdict as given. */
function head(clause: Clause, verdict: Verdict, signoff: Signoff, over: Partial<PullRequestFacts> = {}): PullRequestFacts {
  const headVerdict: HeadVerdict | undefined = verdict === "ESCALATE" ? "escalate" : verdict === "APPROVE" ? "approve" : verdict === "REQUEST_CHANGES" ? "reject" : undefined;
  return {
    number: 7,
    title: "Change",
    headSha: SHA,
    headRefName: "feature/x",
    labels: [],
    ciStatus: "passing",
    // Only an APPROVE satisfies the approval clause.
    approvedAt: verdict === "APPROVE" ? new Date(NOW - 3600_000).toISOString() : null,
    files: [...HEADS[clause]],
    cleanRebase: true,
    ...(headVerdict ? { headVerdict } : {}),
    escalated: verdict === "ESCALATE",
    // A trusted person's approval names them; another App's approval is a sign-off with no person.
    ...(signoff === "person" ? { signoff: { reviewer: "alice", sha: SHA, person: "alice" } } : signoff === "app" ? { signoff: { reviewer: "other-app[bot]", sha: SHA } } : {}),
    ...over,
  } as PullRequestFacts;
}
const conclusion = (pr: PullRequestFacts, p: MergePolicy) => checkVerdict(pr, p, NOW).conclusion;
const row = (clause: Clause, verdict: Verdict, p: MergePolicy, over: Partial<PullRequestFacts> = {}) =>
  (["none", "person", "app"] as const).map((s) => conclusion(head(clause, verdict, s, over), p));

describe("the fixed set", () => {
  it("is protected-path and too-large, nothing else", () => {
    expect([...ESCALATION_CLAUSES]).toEqual(["protected-path", "too-large"]);
  });
});

for (const clause of ["protected-path", "too-large"] as const) {
  describe(`a ${clause} head`, () => {
    describe("signoff_clears: [agent-escalate], no handoff_clauses — the issue's table", () => {
      const p: MergePolicy = { ...BASE, signoffClears: ["agent-escalate"] };
      //                                             no sign-off        trusted person   another App
      it("ESCALATE:        action_required | success | action_required", () => {
        expect(row(clause, "ESCALATE", p)).toEqual(["action_required", "success", "action_required"]);
      });
      it("APPROVE:         failure | failure | failure — the backstop for a wrong APPROVE holds, whoever approves", () => {
        expect(row(clause, "APPROVE", p)).toEqual(["failure", "failure", "failure"]);
        expect(checkVerdict(head(clause, "APPROVE", "person"), p, NOW).decision.code).toBe(clause);
      });
      it("REQUEST_CHANGES: failure | failure | failure", () => {
        expect(row(clause, "REQUEST_CHANGES", p)).toEqual(["failure", "failure", "failure"]);
      });
      it("none:            failure | failure | failure (not approved, and the clause)", () => {
        expect(row(clause, "none", p)).toEqual(["failure", "failure", "failure"]);
        const v = checkVerdict(head(clause, "none", "person"), p, NOW);
        expect(v.clearedWithEscalation).toEqual([]);
        // With no_verdict_conclusion: neutral it is "awaiting the approver", and the clause is still listed.
        const neutral = checkVerdict(head(clause, "none", "person"), { ...p, noVerdictConclusion: "neutral" }, NOW);
        expect(neutral.conclusion).toBe("neutral");
        expect(neutral.alsoFailing!.map((d) => d.code)).toEqual([clause]);
      });

      it("the person's sign-off is what cleared it, once", () => {
        const v = checkVerdict(head(clause, "ESCALATE", "person"), p, NOW);
        expect(v.escalationSignedOff).toBe(true);
        expect(v.clearedWithEscalation.map((d) => d.code)).toEqual([clause]);
        expect(v.signedOff).toEqual([]);
        expect(v.escalated).toBe(false);
        expect(v.decision.code).toBe("ready-to-merge");
      });

      it("every other clause still decides on the answered head", () => {
        const v = checkVerdict(head(clause, "ESCALATE", "person", { ciStatus: "failing" }), p, NOW);
        expect(v.conclusion).toBe("failure");
        expect(v.decision.code).toBe("ci-not-passing");
      });

      it("the check names the person and says the rule was cleared by their sign-off of the escalation", () => {
        const out = renderCheckOutput({ action: "skip", code: "x", reason: "" } as any, head(clause, "ESCALATE", "person"), p as any, "gate/check");
        expect(out.conclusion).toBe("success");
        expect(out.title).toBe("Ready to merge — signed off by @alice");
        expect(out.summary).toContain(`\`${clause}\``);
        expect(out.summary).toContain("cleared by @alice's sign-off of the escalation");
        expect(out.summary).toContain(clause === "protected-path" ? "the protected-path rule" : "the size rule");
        // Not on a head nobody answered.
        const held = renderCheckOutput({ action: "skip", code: "x", reason: "" } as any, head(clause, "ESCALATE", "app"), p as any, "gate/check");
        expect(held.conclusion).toBe("action_required");
        expect(held.summary).not.toContain("cleared by");
      });
    });

    describe("without agent-escalate nothing changes", () => {
      it("default signoff_clears: an escalation is never answered, and the clause is not cleared", () => {
        expect(row(clause, "ESCALATE", BASE)).toEqual(["action_required", "action_required", "action_required"]);
        expect(row(clause, "APPROVE", BASE)).toEqual(["failure", "failure", "failure"]);
        expect(checkVerdict(head(clause, "ESCALATE", "person"), BASE, NOW).clearedWithEscalation).toEqual([]);
      });
    });

    describe("with handoff_clauses: [protected-path, too-large] and signoff_clears: [handoff-clauses, agent-escalate]", () => {
      const p: MergePolicy = { ...BASE, handoffClauses: ["protected-path", "too-large"], signoffClears: ["handoff-clauses", "agent-escalate"] };
      it("ESCALATE:        action_required | success | action_required — and the clause is counted once, as the handoff", () => {
        expect(row(clause, "ESCALATE", p)).toEqual(["action_required", "success", "action_required"]);
        const v = checkVerdict(head(clause, "ESCALATE", "person"), p, NOW);
        expect(v.signedOff.map((d) => d.code)).toEqual([clause]);
        expect(v.clearedWithEscalation).toEqual([]);
      });
      it("APPROVE:         action_required | success | success — handoff_clauses' own, looser rule, untouched", () => {
        expect(row(clause, "APPROVE", p)).toEqual(["action_required", "success", "success"]);
      });
      it("REQUEST_CHANGES and none: failure in every column — a sign-off clears the handoff, not the missing approval", () => {
        expect(row(clause, "REQUEST_CHANGES", p)).toEqual(["failure", "failure", "failure"]);
        expect(row(clause, "none", p)).toEqual(["failure", "failure", "failure"]);
      });
      it("handoff_clauses without handoff-clauses in signoff_clears: the answered escalation clears the clause; nothing else does", () => {
        const q: MergePolicy = { ...BASE, handoffClauses: ["protected-path", "too-large"], signoffClears: ["agent-escalate"] };
        expect(row(clause, "ESCALATE", q)).toEqual(["action_required", "success", "action_required"]);
        const v = checkVerdict(head(clause, "ESCALATE", "person"), q, NOW);
        expect(v.outstanding).toEqual([]);
        expect(v.clearedWithEscalation.map((d) => d.code)).toEqual([clause]);
        // Not escalated: the handoff stays outstanding, whoever approves.
        expect(row(clause, "APPROVE", q)).toEqual(["action_required", "action_required", "action_required"]);
      });
    });

    describe("with an escalation label", () => {
      const labelled = { labels: ["needs-human"], escalated: true };
      const both: MergePolicy = { ...BASE, escalationLabels: ["needs-human"], signoffClears: ["agent-escalate", "escalation-label"] };

      it("the label beside the reviewer's ESCALATE, both clearable: action_required | success | action_required", () => {
        expect(row(clause, "ESCALATE", both, labelled)).toEqual(["action_required", "success", "action_required"]);
      });
      it("the label is not clearable: it still holds the head a person answered", () => {
        const onlyAgent: MergePolicy = { ...BASE, escalationLabels: ["needs-human"], signoffClears: ["agent-escalate"] };
        expect(row(clause, "ESCALATE", onlyAgent, labelled)).toEqual(["action_required", "action_required", "action_required"]);
      });
      it("the reviewer's ESCALATE is not clearable: it still holds the head whose label a person signed off", () => {
        const onlyLabel: MergePolicy = { ...BASE, escalationLabels: ["needs-human"], signoffClears: ["escalation-label"] };
        expect(row(clause, "ESCALATE", onlyLabel, labelled)).toEqual(["action_required", "action_required", "action_required"]);
      });
      it("the label alone, on a head the agent did NOT escalate: signing the label off clears its own hold and nothing more — the clause still fails", () => {
        const onlyLabel: MergePolicy = { ...BASE, escalationLabels: ["needs-human"], signoffClears: ["escalation-label"] };
        // An agent APPROVE on a protected-path / oversized head is exactly what the backstop is for.
        expect(row(clause, "APPROVE", onlyLabel, labelled)).toEqual(["action_required", "failure", "action_required"]);
        const v = checkVerdict(head(clause, "APPROVE", "person", labelled), onlyLabel, NOW);
        expect(v.signedOff.map((d) => d.code)).toEqual(["escalated"]);
        expect(v.clearedWithEscalation).toEqual([]);
        expect(v.decision.code).toBe(clause);
        const out = renderCheckOutput({ action: "skip", code: "x", reason: "" } as any, head(clause, "APPROVE", "person", labelled), onlyLabel as any, "gate/check");
        expect(out.title).toBe(`Not ready: ${clause}`);
        expect(out.summary).not.toContain("cleared by");
        // The same with every clearing on, and for a head with a rejection or no verdict.
        const all: MergePolicy = { ...BASE, escalationLabels: ["needs-human"], signoffClears: ["agent-escalate", "escalation-label"] };
        expect(row(clause, "APPROVE", all, labelled)).toEqual(["action_required", "failure", "action_required"]);
        expect(row(clause, "REQUEST_CHANGES", all, labelled)).toEqual(["action_required", "failure", "action_required"]);
        expect(row(clause, "none", all, labelled)).toEqual(["action_required", "failure", "action_required"]);
      });
      it("the label beside an ESCALATE: the clause clears because the VERDICT's escalation is signed off", () => {
        const v = checkVerdict(head(clause, "ESCALATE", "person", labelled), both, NOW);
        expect(v.escalationSignedOff).toBe(true);
        expect(v.clearedWithEscalation.map((d) => d.code)).toEqual([clause]);
        expect(v.signedOff.map((d) => d.code)).toEqual(["escalated"]);
      });
      it("the label alone, not clearable: the clause is not cleared", () => {
        const onlyAgent: MergePolicy = { ...BASE, escalationLabels: ["needs-human"], signoffClears: ["agent-escalate"] };
        expect(row(clause, "APPROVE", onlyAgent, labelled)).toEqual(["action_required", "action_required", "action_required"]);
        expect(checkVerdict(head(clause, "APPROVE", "person", labelled), onlyAgent, NOW).clearedWithEscalation).toEqual([]);
      });
    });

    describe("a rule-decided ESCALATE (rule_verdicts=) is an ESCALATE verdict", () => {
      const ruled = { ruleEscalation: clause } as Partial<PullRequestFacts>;
      it("under agent-escalate, with no handoff_clauses: action_required | success | action_required", () => {
        const p: MergePolicy = { ...BASE, signoffClears: ["agent-escalate"] };
        expect(row(clause, "ESCALATE", p, ruled)).toEqual(["action_required", "success", "action_required"]);
        const v = checkVerdict(head(clause, "ESCALATE", "person", ruled), p, NOW);
        expect(v.escalationSignedOff).toBe(true);
        expect(v.ruleSignedOff).toBe(false);
        expect(v.clearedWithEscalation.map((d) => d.code)).toEqual([clause]);
      });
      it("the handoff route under the default signoff_clears: a person's sign-off of the handoff clears it, another App's never does", () => {
        const p: MergePolicy = { ...BASE, handoffClauses: ["protected-path", "too-large"] };
        expect(row(clause, "ESCALATE", p, ruled)).toEqual(["action_required", "success", "action_required"]);
        const v = checkVerdict(head(clause, "ESCALATE", "person", ruled), p, NOW);
        expect(v.ruleSignedOff).toBe(true);
        expect(v.escalationSignedOff).toBe(false);
        expect(v.clearedWithEscalation).toEqual([]);
      });
      it("both routes on: the same result, the clause counted once", () => {
        const p: MergePolicy = { ...BASE, handoffClauses: ["protected-path", "too-large"], signoffClears: ["handoff-clauses", "agent-escalate"] };
        const v = checkVerdict(head(clause, "ESCALATE", "person", ruled), p, NOW);
        expect(v.conclusion).toBe("success");
        expect(v.signedOff.map((d) => d.code)).toEqual([clause]);
        expect(v.clearedWithEscalation).toEqual([]);
      });
    });

    it("unchanged: evaluateMergeGate ignores sign-offs and keeps reporting the clause (the dry run, and what merging reads)", () => {
      const p: MergePolicy = { ...BASE, signoffClears: ["agent-escalate"] };
      // Approved, so the clause is the first one failing.
      const d = evaluateMergeGate(head(clause, "APPROVE", "person", { headVerdict: "escalate", escalated: true }), p, NOW);
      expect(d.action).not.toBe("merge");
      expect(d.code).toBe(clause);
    });
  });
}

describe("both clauses on one escalated head", () => {
  it("one person's sign-off of the escalation clears both", () => {
    const p: MergePolicy = { ...BASE, signoffClears: ["agent-escalate"] };
    const pr = head("protected-path", "ESCALATE", "person", { files: [{ path: "db/migrations/big.sql", additions: 5000, deletions: 0 }] });
    const v = checkVerdict(pr, p, NOW);
    expect(v.conclusion).toBe("success");
    expect(v.clearedWithEscalation.map((d) => d.code).sort()).toEqual(["protected-path", "too-large"]);
    const out = renderCheckOutput({ action: "skip", code: "x", reason: "" } as any, pr, p as any, "gate/check");
    expect(out.summary).toContain("the size rule and the protected-path rule are what a head is escalated for");
  });
});
