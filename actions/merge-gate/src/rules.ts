/**
 * `mode: rule-verdicts` (#66): which of the heads a verdict lane selected does
 * the merge policy already decide?
 *
 * The policy's protected paths and size limit hand a change to a person
 * whatever a reviewer says, and the gate enforces them. Running the lane's
 * agent on such a head only restates the rule. With `rule_verdicts=` on the
 * lane, a job ahead of the agent asks this mode instead: it reads each selected
 * PR's changed files and tests them against the policy — the policy file of the
 * BASE branch, which the workflow checks out, never the PR's copy — and returns
 * the heads a named rule decides (with the rule and a reason) and the ones left
 * for the agent.
 *
 * It only reads and reports. The workflow posts the ESCALATE verdict, with the
 * lane's own token, so the verdict is the bot's like any other.
 *
 * Every doubt leaves the head to the agent: a PR that cannot be read, a head
 * that moved since it was selected, more files than the API lists. The gate
 * applies the same clauses to every head either way, so a rule this mode
 * misses still holds the merge.
 */
import { HANDOFF_CLAUSES, ruleVerdict, type HandoffClause, type MergePolicy, type PrFile } from "./gate.js";

/** GitHub lists at most this many files for one pull request. */
export const PR_FILES_CAP = 3000;

/** One head the lane's select job chose: at least its PR number and head SHA. */
export interface SelectedHead {
  number: number;
  sha: string;
  [k: string]: unknown;
}

export interface RuleDecided extends SelectedHead {
  rule: HandoffClause;
  reason: string;
}

/** What this mode reads from GitHub, so tests can stand in for it. */
export interface RuleReads {
  /** The PR's current head SHA and state. */
  head(number: number): Promise<{ sha: string; state: string }>;
  /** The PR's changed files, as the gate reads them. */
  files(number: number): Promise<PrFile[]>;
}

/** Throws unless `raw` is a comma-separated list of rule names. */
export function parseRules(raw: string): HandoffClause[] {
  const out: HandoffClause[] = [];
  for (const r of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!(HANDOFF_CLAUSES as readonly string[]).includes(r)) throw new Error(`rules: '${r}' is not a rule a verdict can be decided by — only ${HANDOFF_CLAUSES.join(" and ")}`);
    if (!out.includes(r as HandoffClause)) out.push(r as HandoffClause);
  }
  if (!out.length) throw new Error("mode: rule-verdicts needs rules, e.g. protected-path,too-large");
  return out;
}

/** Throws unless `raw` is the select job's JSON list of heads. */
export function parseSelected(raw: string): SelectedHead[] {
  let list: unknown;
  try {
    list = JSON.parse(raw || "[]");
  } catch {
    throw new Error("prs must be the JSON list the select job wrote");
  }
  if (!Array.isArray(list)) throw new Error("prs must be a JSON list");
  for (const p of list) {
    const e = p as SelectedHead;
    if (!e || typeof e !== "object" || !Number.isInteger(e.number) || typeof e.sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(e.sha)) {
      throw new Error("prs: each entry needs a PR number and a head sha");
    }
  }
  return list as SelectedHead[];
}

/**
 * Split the selected heads into those a rule decides and those left for the
 * agent. `policy` undefined: the base branch has no policy file yet, and
 * nothing is decided by rule.
 */
export async function decideByRule(
  selected: SelectedHead[],
  policy: MergePolicy | undefined,
  rules: readonly HandoffClause[],
  reads: RuleReads,
  log: (msg: string) => void = () => {},
): Promise<{ decided: RuleDecided[]; remaining: SelectedHead[] }> {
  const decided: RuleDecided[] = [];
  const remaining: SelectedHead[] = [];
  for (const p of selected) {
    if (!policy) {
      remaining.push(p);
      continue;
    }
    try {
      const head = await reads.head(p.number);
      if (head.state !== "open" || head.sha !== p.sha) {
        log(`#${p.number}: the head moved (or the PR closed) since it was selected — left to the lane`);
        remaining.push(p);
        continue;
      }
      const files = await reads.files(p.number);
      const verdict = ruleVerdict(files, policy, rules);
      if (verdict) {
        log(`#${p.number}: decided by rule (${verdict.rule}): ${verdict.reason}`);
        decided.push({ ...p, ...verdict });
      } else {
        if (files.length >= PR_FILES_CAP) log(`#${p.number}: ${files.length} changed files, as many as GitHub lists — a rule may apply to one it did not list`);
        remaining.push(p);
      }
    } catch (e) {
      log(`#${p.number}: could not read the pull request (${(e as Error).message}) — left to the lane`);
      remaining.push(p);
    }
  }
  return { decided, remaining };
}
