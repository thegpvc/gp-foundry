/**
 * gp-foundry — shared contracts (the "public headers").
 *
 * Every component (parser, validator, model-checker, handlers, wiring, assembler,
 * diagram, CLI) depends ONLY on the types in this file — never on another
 * component's implementation. This is what makes the pieces implementable
 * cleanroom and composable.
 */

// ────────────────────────────────────────────────────────────────────────────
// A2 — Harness IR (produced by the parser, consumed by everything downstream)
// ────────────────────────────────────────────────────────────────────────────

/**
 * The mechanical interaction a node has with GitHub. Domain-neutral: the *role*
 * (a job description in `roles/*.md`) carries the domain, not the type.
 *
 * `analyst` is the read-and-advise agent (comment/answer/plan/spec/draft, read-only
 * on code). `issue-agent` and `pr-review` are specializations of `analyst` by
 * context; they are kept as distinct types for now (see design D10).
 */
export type NodeType =
  | "start"
  | "exit"
  | "analyst"
  | "issue-agent"
  | "producer"
  | "pr-review"
  | "pr-fix"
  | "merge-gate"
  | "human-gate"
  | "scheduled-agent"
  | "parallel"
  | "fan_in";

export const AGENT_TYPES: readonly NodeType[] = [
  "analyst",
  "issue-agent",
  "producer",
  "pr-review",
  "pr-fix",
  "scheduled-agent",
];

/** What context an agent node is fed before it runs. */
export type ContextType = "issue" | "pr-diff" | "pr-review" | "codebase" | "none";

export type AttrValue = string | number | boolean;

/** A node in the harness graph. */
export interface HarnessNode {
  id: string;
  type: NodeType;
  /** Context source for agent nodes; defaults are derived from `type`. */
  context?: ContextType;
  /** Typed, small scalar attributes (max_attempts, schedule, environment, output, gates…). */
  attrs: Record<string, AttrValue>;
  /** Referenced content files (never inlined). `role` is the job description. */
  files: { role?: string; prompt?: string; policy?: string; tools?: string };
  /** Original DOT attributes verbatim (round-trip / debugging). */
  raw: Record<string, string>;
  /** 1-indexed source line in harness.dot, for diagnostics. */
  line?: number;
  /** true if introduced by a node statement; false/undefined if only seen in an edge. */
  declared?: boolean;
}

/**
 * A GitHub event that can trigger a node. Open string union so unusual events
 * pass through; the well-known ones are enumerated for guard inference.
 */
export type GithubEvent =
  | "issues.opened"
  | "issues.labeled"
  | "issue_comment.created"
  | "pull_request.opened"
  | "pull_request.synchronize"
  | "pull_request.labeled"
  | "pull_request.closed"
  | "pull_request_review.submitted"
  | "push"
  | "schedule"
  | "workflow_dispatch"
  | (string & {});

/** A directed transition/loop between two nodes. */
export interface HarnessEdge {
  from: string;
  to: string;
  /** GitHub event that fires this transition (explicit; may be inferred from `when`). */
  on?: GithubEvent;
  /** GitHub-observable guard: e.g. "label=agent", "verdict=approve", "ci=pass", "attempts>=3". */
  when?: string;
  /** Optional explicit dispatch action (e.g. cross-workflow `workflow_dispatch`). */
  do?: string;
  raw: Record<string, string>;
  line?: number;
}

/**
 * How the harness authenticates to GitHub for writes (commits, PRs, comments).
 *  - "app": GitHub App installation token (bot identity; downstream events cascade).
 *  - "pat": a fine-grained/classic PAT secret used directly (events cascade).
 *  - "github-token": the built-in GITHUB_TOKEN — zero setup, but pushes/PRs made
 *    with it do NOT trigger other workflows, so chained stages won't cascade.
 */
export interface AuthConfig {
  mode: "app" | "pat" | "github-token";
  app_id_secret?: string;
  app_key_secret?: string;
  /** name of the secret holding a PAT, for mode "pat". */
  token_secret?: string;
}

/** Consumer-repo global config (from foundry.config.yaml). */
export interface FoundryConfig {
  name: string;
  /** authentication for GitHub writes; falls back to app (if identity secrets set) else github-token. */
  auth?: AuthConfig;
  identity: {
    app_id_secret?: string;
    app_key_secret?: string;
    bot_login?: string;
    git_name?: string;
    git_email?: string;
  };
  agent: {
    cli: string;
    model: string;
    /** Secret holding the Claude Code OAuth token (bound to one subscription seat). */
    oauth_token_secret?: string;
    /** Secret holding an Anthropic API key. When set it is used INSTEAD of the OAuth token. */
    api_key_secret?: string;
    conventions?: string;
    secrets?: string[];
  };
  repo: {
    base_branch: string;
    branch_prefix: string;
    /** Only pull requests opened by these logins reach the PR lanes (case-insensitive). */
    authors?: string[];
  };
  /**
   * The rollout dial: which human PRs the pipeline looks at while it is being
   * brought to a repo. Absent means every PR. See src/shared/scope.ts.
   */
  rollout?: { authors?: string[]; bot_authors?: string[]; agent_authors?: string[]; opt_in_label?: string; skip_label?: string };
  /** semantic role -> repo label (the drift-killer). */
  labels: Record<string, string>;
  /** parseable markers shared by prompts + guards + enforcers. */
  markers?: Record<string, string>;
  /**
   * The verdict words, in order: approve, request changes, escalate (default
   * APPROVE, REQUEST_CHANGES, ESCALATE). A verdict is a review whose last line is
   * exactly `**Verdict:** <word>` — see src/shared/verdicts.ts.
   */
  verdicts?: string[];
  size?: { warn_additions?: number; hard_additions?: number; exclude_globs?: string[] };
  /** How generated workflows reference the runtime-core actions. */
  runtime?: {
    mode?: "pinned" | "vendored";
    ref?: string;
    owner_repo?: string;
    /** The runner label every generated job uses (default "ubuntu-latest"); a node's `runs_on=` overrides it. */
    runs_on?: string;
  };
  [k: string]: unknown;
}

/** The parsed, resolved harness. The single source of truth in memory. */
export interface Harness {
  name: string;
  nodes: HarnessNode[];
  edges: HarnessEdge[];
  config: FoundryConfig;
  sourcePath?: string;
}

/** A role/job-description (front-matter of roles/*.md). */
export interface RoleHandoff {
  to: string;
  when?: string;
}
export interface RoleSpec {
  role: string;
  type?: NodeType;
  mission?: string;
  accountable_for?: string[];
  inputs?: string[];
  outputs?: string[];
  handoffs?: RoleHandoff[];
  tools?: string;
  quality_bar?: string;
  [k: string]: unknown;
}

// ────────────────────────────────────────────────────────────────────────────
// B2 / B3 — Diagnostics
// ────────────────────────────────────────────────────────────────────────────

export type DiagLevel = "error" | "warning" | "info";

export interface Diagnostic {
  level: DiagLevel;
  /** stable machine code, e.g. "edge.unknown-node", "graph.unbounded-loop". */
  code: string;
  message: string;
  where?: { node?: string; edge?: [string, string]; file?: string; line?: number };
  hint?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// B4 / B6 — Emitter contracts (node-type handler -> job fragment -> YAML)
// ────────────────────────────────────────────────────────────────────────────

export type Permission = "read" | "write" | "none";

export interface UsesStep {
  uses: string;
  id?: string;
  name?: string;
  if?: string;
  /** step-level timeout; fails the step (not cancels the job) so guarded epilogues still run. */
  timeoutMinutes?: number;
  with?: Record<string, AttrValue>;
}

export interface RunStep {
  run: string;
  id?: string;
  name?: string;
  if?: string;
  /** step-level timeout; fails the step (not cancels the job) so guarded epilogues still run. */
  timeoutMinutes?: number;
  shell?: string;
  env?: Record<string, string>;
}

export type StepSpec = UsesStep | RunStep;

export function isUsesStep(s: StepSpec): s is UsesStep {
  return (s as UsesStep).uses !== undefined;
}

/** A single job, produced by a node-type Handler, consumed by the Assembler. */
export interface WorkflowJobFragment {
  jobId: string;
  name?: string;
  /** Emitted as the job's `name:` — set only where something reads the job by name. */
  displayName?: string;
  permissions: Record<string, Permission>;
  needs?: string[];
  /** GitHub Environment (for human-gate / protected deploys). */
  environment?: string;
  /** Job-level guard. */
  if?: string;
  /** Job outputs (name -> expression), read by a dependent job as `needs.<id>.outputs.<name>`. */
  outputs?: Record<string, string>;
  /** A matrix vector is a literal list, or one expression that yields the list at run time. */
  strategy?: { matrix?: Record<string, AttrValue[] | string>; "max-parallel"?: number; "fail-fast"?: boolean };
  steps: StepSpec[];
  timeoutMinutes?: number;
}

/** Everything a Handler needs, resolved by the compiler, to emit a fragment. */
export interface EmitContext {
  config: FoundryConfig;
  node: HarnessNode;
  outEdges: HarnessEdge[];
  inEdges: HarnessEdge[];
  /** Resolve a runtime-core action reference (pinned full path or vendored ./ path). */
  actionRef: (name: string) => string;
  /** Look up another node — a handler that must reason about its neighbours. */
  nodeById: (id: string) => HarnessNode | undefined;
  /** Every node of the harness — a handler that must reason about the whole graph. */
  nodes?: HarnessNode[];
  /** Every edge of the harness. */
  edges?: HarnessEdge[];
  /** Directory of harness.dot relative to the repo root (e.g. ".github"); prefixes file paths. */
  specDir: string;
  /**
   * Set once a lane has checked the harness files out from the BASE ref: the
   * workspace-relative directory that checkout lives in. Role, scope, comms and
   * the agent-setup composite then resolve under it instead of the PR head.
   */
  harnessRoot?: string;
  /** File name of the harness spec inside specDir (default "harness.dot"). */
  specFile?: string;
  /** The `tools:` front-matter of a node's role, when the compiler could read it. */
  roleTools?: (nodeId: string) => string | undefined;
  /**
   * Emit the lane's scheduled bot pass instead of its event job: the PRs come
   * from the bot-pass select job's matrix (rollout.bot_authors), and the agent
   * runs with the lane's own role. See botPassOf.
   */
  botPass?: boolean;
}

export interface Handler {
  type: NodeType;
  emit(node: HarnessNode, ir: Harness, ctx: EmitContext): WorkflowJobFragment;
}

// ────────────────────────────────────────────────────────────────────────────
// B5 — Wiring (edges -> per-workflow triggers + guards + dispatches)
// ────────────────────────────────────────────────────────────────────────────

/** The `on:`/`if:`/concurrency wiring the assembler needs for one node's workflow. */
export interface NodeWiring {
  nodeId: string;
  /** The `on:` block for the generated workflow file. */
  triggers: Record<string, unknown>;
  /** Job-level `if:` guard combining incoming edges' `when=`. */
  guard?: string;
  /** `cancel-in-progress` may be an expression, so one workflow can treat event and scheduled runs differently. */
  concurrency?: { group: string; "cancel-in-progress": boolean | string };
  /** Cross-workflow dispatches this node performs (e.g. Janitor -> Fixer). */
  dispatches: { toNode: string; when?: string }[];
}

export interface WiringPlan {
  /** One entry per node that owns a generated workflow file. */
  perNode: Record<string, NodeWiring>;
}

// ────────────────────────────────────────────────────────────────────────────
// B6 — Assembler output
// ────────────────────────────────────────────────────────────────────────────

export interface GeneratedFile {
  /** Path relative to the consumer repo, e.g. .github/workflows/builder.yml */
  path: string;
  contents: string;
  /** true for machine-generated, drift-checked files. */
  generated: boolean;
}
