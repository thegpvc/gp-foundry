/**
 * B6 — Assembler / serializer. fragments + wiring + top-level scaffold → workflow YAML.
 * Every generated file carries the GENERATED header and is drift-checked.
 *
 * parallel/fan_in diamonds assemble into ONE workflow: the legs as sibling jobs plus
 * the fan_in job joined with GitHub's native `needs:` (see src/wiring/diamond.ts).
 */
import yaml from "js-yaml";
import type {
  EmitContext,
  FoundryConfig,
  GeneratedFile,
  Harness,
  HarnessNode,
  StepSpec,
  WiringPlan,
  WorkflowJobFragment,
} from "../ir/types.js";
import { isUsesStep } from "../ir/types.js";
import { emitFanIn, emitNode } from "../handlers/index.js";
import { emitBotPassMark, emitBotPassSelect, emitMidJobs, emitPostJobs, emitPreJob } from "../handlers/prejob.js";
import { detectDiamonds } from "../wiring/diamond.js";
import { IMMUTABLE_PATHS_AWK } from "../shared/immutable-paths.js";
import { releaseTag } from "../shared/version.js";
import { botPassOf, runnerOf } from "../handlers/attrs.js";

/** First line of every generated workflow — how a stale one is told from a hand-written one. */
export const GENERATED_MARKER = "# GENERATED FROM harness.dot — DO NOT EDIT.";

const HEADER =
  `${GENERATED_MARKER}\n` +
  "# Edit harness.dot / roles / foundry.config.yaml and run `gp-foundry build`.\n";

export function makeActionRef(cfg: FoundryConfig): (name: string) => string {
  const rt = cfg.runtime ?? {};
  if (rt.mode === "vendored") return (n) => `./.github/actions/${n}`;
  const ownerRepo = rt.owner_repo ?? "thegpvc/gp-foundry";
  // No ref named: this compiler's own release tag, so the generated workflows and
  // the actions they call always come from the same version. (It used to be a
  // floating "v1", which let the two drift apart by months.)
  const ref = rt.ref ?? releaseTag();
  return (n) => `${ownerRepo}/actions/${n}@${ref}`;
}

function stepToObject(s: StepSpec): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  if (s.name) o.name = s.name;
  if (s.id) o.id = s.id;
  if (s.if) o.if = s.if;
  if (s.timeoutMinutes) o["timeout-minutes"] = s.timeoutMinutes;
  if (isUsesStep(s)) {
    o.uses = s.uses;
    if (s.with && Object.keys(s.with).length) o.with = s.with;
  } else {
    if (s.shell) o.shell = s.shell;
    if (s.env && Object.keys(s.env).length) o.env = s.env;
    o.run = s.run;
  }
  return o;
}

/**
 * The workflow's `name:` — what a PR check reads as `<name> / <job>`. `title=`
 * (or its older spelling `name=`) lets a lane present as the product it is
 * ("Fletch / reviewer") instead of repeating the node id ("reviewer / reviewer").
 */
function displayName(node: HarnessNode): string {
  return String(node.attrs.title ?? node.attrs.name ?? node.id);
}

/**
 * A PR check that fails when an agent branch touches an `immutable_paths` entry.
 *
 * scope.yaml calls those paths "CI-enforced", but nothing in the generated output
 * enforced them for PR lanes: agent-fallback strips such edits on the way out,
 * and the merge gate can label a protected-path PR, but neither is a check a
 * reviewer or a branch-protection rule can see. This is that check — scoped to
 * agent branches, since a human editing the harness is the point.
 */
function immutableGuardWorkflow(cfg: FoundryConfig, specDir: string): Record<string, unknown> {
  const scopePath = specDir ? `${specDir.replace(/\/+$/, "")}/agents/scope.yaml` : "agents/scope.yaml";
  return {
    name: "immutable-paths guard",
    on: { pull_request: { types: ["opened", "synchronize", "reopened"] } },
    permissions: { contents: "read" },
    jobs: {
      "immutable-paths": {
        "runs-on": runnerOf(undefined, cfg),
        if: `startsWith(github.event.pull_request.head.ref, '${cfg.repo.branch_prefix}')`,
        "timeout-minutes": 5,
        steps: [
          { name: "Checkout", uses: "actions/checkout@v5", with: { "fetch-depth": 0 } },
          {
            name: "Fail if the PR touches an immutable path",
            shell: "bash",
            env: {
              SCOPE_PATH: scopePath,
              BASE_SHA: "${{ github.event.pull_request.base.sha }}",
              HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
            },
            run: [
              `# The immutable_paths list, read without a YAML parser. This scan is`,
              `# shared with the agent-fallback composite (src/shared/immutable-paths.ts);`,
              `# a test fails if the two copies drift.`,
              `PATHS=""`,
              `HAS_KEY=""`,
              `if [ -f "$SCOPE_PATH" ]; then`,
              `  grep -q '^immutable_paths[[:space:]]*:' "$SCOPE_PATH" && HAS_KEY=1`,
              `  PATHS=$(awk '`,
              ...IMMUTABLE_PATHS_AWK,
              `  ' "$SCOPE_PATH")`,
              `fi`,
              `if [ -z "$PATHS" ]; then`,
              `  # An absent key falls back to the workflows directory. A key that IS`,
              `  # present but yields nothing means the scan could not read it (e.g. a`,
              `  # flow-style list) — silently guarding a different set of paths than`,
              `  # the file names is how a green check comes to mean nothing.`,
              `  if [ -n "$HAS_KEY" ]; then`,
              `    echo "::error::$SCOPE_PATH declares immutable_paths but none could be read."`,
              `    echo "Write it as a block list, one '- path/' entry per line; this guard"`,
              `    echo "refuses to run against a list it cannot parse."`,
              `    exit 1`,
              `  fi`,
              `  PATHS=".github/workflows/"`,
              `fi`,
              ``,
              `# Three-dot: compare against the MERGE BASE, so edits that landed on the`,
              `# base branch after this PR forked are not blamed on the PR. --no-renames`,
              `# keeps a rename visible as a delete of the protected path, which is`,
              `# exactly the move this guard must catch.`,
              `VIOLATIONS=""`,
              `while IFS= read -r P; do`,
              `  [ -z "$P" ] && continue`,
              `  # A git pathspec, not a substring: "$P" anchors at the repo root and`,
              `  # understands the glob forms scope.yaml is written in.`,
              `  HITS=$(git diff --no-renames --name-only "$BASE_SHA...$HEAD_SHA" -- "$P" || true)`,
              `  [ -n "$HITS" ] && VIOLATIONS="$VIOLATIONS$HITS"$'\\n'`,
              `done <<< "$PATHS"`,
              ``,
              `if [ -n "$(printf '%s' "$VIOLATIONS" | tr -d '[:space:]')" ]; then`,
              `  echo "::error::This branch changes paths scope.yaml marks immutable:"`,
              `  printf '%s\\n' "$VIOLATIONS" | sed '/^$/d' | sort -u | sed 's/^/  - /'`,
              `  echo "Agents must never modify these. If the change is intentional, a human"`,
              `  echo "should make it on their own branch."`,
              `  exit 1`,
              `fi`,
              `echo "No immutable paths touched."`,
            ].join("\n"),
          },
        ],
      },
    },
  };
}

/** Does any lane commit? (producer, pr-fix, or a scheduled agent that persists its output.) */
export function writesCode(ir: Harness): boolean {
  return ir.nodes.some(
    (n) =>
      n.type === "producer" ||
      n.type === "pr-fix" ||
      (n.type === "scheduled-agent" && n.attrs.commit !== "none"),
  );
}

export function assemble(
  ir: Harness,
  wiring: WiringPlan,
  specDir = "",
  extra: Pick<EmitContext, "roleTools"> = {},
): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const actionRef = makeActionRef(ir.config);
  const byId = new Map(ir.nodes.map((n) => [n.id, n] as const));
  const outByNode = new Map<string, typeof ir.edges>();
  const inByNode = new Map<string, typeof ir.edges>();
  for (const n of ir.nodes) {
    outByNode.set(n.id, []);
    inByNode.set(n.id, []);
  }
  for (const e of ir.edges) {
    outByNode.get(e.from)?.push(e);
    inByNode.get(e.to)?.push(e);
  }

  const mkCtx = (node: HarnessNode): EmitContext => ({
    config: ir.config,
    node,
    outEdges: outByNode.get(node.id) ?? [],
    inEdges: inByNode.get(node.id) ?? [],
    actionRef,
    nodeById: (id: string) => byId.get(id),
    nodes: ir.nodes,
    edges: ir.edges,
    specDir,
    specFile: (ir.sourcePath ?? "harness.dot").split(/[\\/]/).pop() || "harness.dot",
    roleTools: extra.roleTools,
  });

  // `owner` is the node the job belongs to (a guard or mark job follows its lane).
  const fragmentToJob = (fragment: WorkflowJobFragment, owner: HarnessNode, guard?: string): Record<string, unknown> => {
    const job: Record<string, unknown> = {};
    if (fragment.displayName) job.name = fragment.displayName;
    job["runs-on"] = runnerOf(owner, ir.config);
    const g = fragment.if ?? guard;
    if (g) job.if = g;
    if (fragment.environment) job.environment = fragment.environment;
    if (fragment.permissions && Object.keys(fragment.permissions).length) {
      job.permissions = fragment.permissions;
    }
    if (fragment.timeoutMinutes) job["timeout-minutes"] = fragment.timeoutMinutes;
    if (fragment.needs?.length) job.needs = fragment.needs;
    if (fragment.outputs && Object.keys(fragment.outputs).length) job.outputs = fragment.outputs;
    if (fragment.strategy) job.strategy = fragment.strategy;
    job.steps = fragment.steps.map(stepToObject);
    return job;
  };

  const emitFile = (nodeId: string, workflow: Record<string, unknown>): void => {
    const body = yaml.dump(workflow, { lineWidth: -1, noRefs: true, quotingType: '"' });
    files.push({ path: `.github/workflows/${nodeId}.yml`, contents: HEADER + body, generated: true });
  };

  const diamonds = detectDiamonds(ir);

  // The claim scope.yaml makes ("CI-enforced") has to be true out of the box —
  // wherever there is something to enforce. A harness with no lane that writes
  // code (a review-only factory) has no agent branch for the guard to police,
  // and all it could then do is fail the PRs humans open against a prefix that
  // was never reserved for agents.
  if (writesCode(ir)) emitFile("immutable-guard", immutableGuardWorkflow(ir.config, specDir));

  for (const node of ir.nodes) {
    if (diamonds.memberIds.has(node.id)) continue; // legs/parallel ride in the fan_in's file
    const nw = wiring.perNode[node.id];
    if (!nw || Object.keys(nw.triggers).length === 0) continue;

    const diamond = diamonds.byFanin.get(node.id);
    if (diamond) {
      const jobs: Record<string, unknown> = {};
      for (const legId of diamond.legIds) {
        // skip= / select= need a pre-job of their own, which a diamond has no
        // place for (validate() errors on them); drop the attrs so a leg can
        // never be emitted `needs:`-chained to a job that does not exist.
        const { skip: _skip, select: _select, ...legAttrs } = byId.get(legId)!.attrs;
        const leg: HarnessNode = { ...byId.get(legId)!, attrs: legAttrs };
        const legFragment = emitNode(leg, ir, mkCtx(leg));
        // The entry-edge guard gates the LEGS; the fan_in is gated by `needs:` instead.
        if (legFragment) jobs[legFragment.jobId] = fragmentToJob(legFragment, leg, nw.guard);
      }
      const prScoped = JSON.stringify(nw.triggers).includes('"pull_request"');
      const fragment = emitFanIn(mkCtx(node), diamond.legIds, prScoped);
      jobs[fragment.jobId] = fragmentToJob(fragment, node);
      emitFile(node.id, {
        name: displayName(node),
        on: nw.triggers,
        ...(nw.concurrency ? { concurrency: nw.concurrency } : {}),
        permissions: { contents: "read" },
        jobs,
      });
      continue;
    }

    const fragment = emitNode(node, ir, mkCtx(node));
    if (!fragment) continue;
    // A skip guard / sweep selector runs FIRST and carries the wiring guard; the
    // node's own job is `needs:`-chained behind it and gated on its outputs (the
    // handler sets that `if:`), so a guard the wiring skips skips the lane too.
    const pre = emitPreJob(mkCtx(node));
    const jobs: Record<string, unknown> = pre
      ? {
          [pre.jobId]: fragmentToJob(pre, node, nw.guard),
          // Jobs between the select job and the lane (rule_verdicts=); none: as before.
          ...Object.fromEntries(emitMidJobs(mkCtx(node)).map((mid) => [mid.jobId, fragmentToJob(mid, node)])),
          [fragment.jobId]: fragmentToJob(fragment, node),
        }
      : { [fragment.jobId]: fragmentToJob(fragment, node, nw.guard) };
    for (const post of emitPostJobs(mkCtx(node))) jobs[post.jobId] = fragmentToJob(post, node);
    // rollout.bot_authors: the lane's scheduled bot pass, in the same workflow —
    // select the bots' PRs, run the lane on each (a matrix), record the heads.
    if (botPassOf(node, ir.config, inByNode.get(node.id) ?? [])) {
      const select = emitBotPassSelect(mkCtx(node));
      const lane = emitNode(node, ir, { ...mkCtx(node), botPass: true });
      const mark = emitBotPassMark(mkCtx(node));
      jobs[select.jobId] = fragmentToJob(select, node);
      if (lane) jobs[lane.jobId] = fragmentToJob(lane, node);
      jobs[mark.jobId] = fragmentToJob(mark, node);
    }
    emitFile(node.id, {
      name: displayName(node),
      on: nw.triggers,
      ...(nw.concurrency ? { concurrency: nw.concurrency } : {}),
      permissions: { contents: "read" },
      jobs,
    });
  }

  return files;
}
