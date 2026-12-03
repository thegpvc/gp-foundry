/**
 * B2 — Validator. IR → Diagnostic[] for referential integrity, node requirements,
 * file existence, and the role-handoff ↔ out-edge cross-check.
 *
 * Pure: file existence and role specs are injected so this stays testable.
 */
import type { Diagnostic, Harness, HarnessEdge, HarnessNode, RoleSpec } from "../ir/types.js";
import { AGENT_TYPES } from "../ir/types.js";
import { resolveAuth } from "../auth/auth.js";
import { parsePermissionsAttr } from "../handlers/index.js";
import {
  parseRunner,
  hasSkipGuard,
  isHybrid,
  isWritingPrLane,
  botPassOf,
  parseMergeBots,
  rolloutOf,
  KNOWN_EDGE_ATTRS,
  KNOWN_NODE_ATTRS,
  hasPrContext,
  isEvaluateGate,
  parseMergeSetting,
  publishesCheck,
  isSweep,
  isSweepStartEdge,
  isRedundantScheduleEdge,
  addedEvents,
  SWEEP_START_EVENTS,
  sweepStartEventsOf,
  parseWaitFor,
  carriesVerdicts,
  parseRecheckOn,
  parseRuleVerdicts,
  ruleVerdictPolicyOf,
  ruleVerdictsOf,
  sweptCheckName,
  sweepFailedCheckName,
  sweepIdleCheckName,
  quietVerdictsRaw,
  dispatchRaw,
  mergeSettingOf,
  dispatchTargetKind,
  WORKFLOW_FILE_RE,
  verdictCheckName,
  sweepRequiresReview,
  botAppSlug,
  parsePostMarker,
  postsReview,
  parseOptInLabel,
  nearestAttr,
  parseAuthors,
  parseConfigAuthors,
  parseEvaluateCheckName,
  parseGates,
  parseMergeGateMode,
  parseSkip,
  takesAuthors,
} from "../handlers/attrs.js";
import { parseRollout } from "../shared/scope.js";
import { STALE_DEFAULT_REF, releaseTag } from "../shared/version.js";
import { detectDiamonds } from "../wiring/diamond.js";
import { parseVerdictWords } from "../shared/verdicts.js";
import { roleCanUseGh } from "../handlers/steps.js";
import { parseRoleFrontmatter } from "../roles/role.js";

export interface ValidateDeps {
  /** returns true if a consumer-repo-relative path exists. Omit to skip file checks. */
  fileExists?: (relPath: string) => boolean;
  /** parsed role specs keyed by node id. Omit to skip the handoff cross-check. */
  roles?: Map<string, RoleSpec>;
  /**
   * Read a spec-relative file (a role), or undefined if it cannot be read. Lets
   * the compiler see a role's `tools:` — which decides whether the lane's agent
   * is handed a GitHub token. Omit and every agent is handed one.
   */
  readFile?: (relPath: string) => string | undefined;
}

const AGENT = new Set(AGENT_TYPES);

export function validate(ir: Harness, deps: ValidateDeps = {}): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const byId = new Map(ir.nodes.map((n) => [n.id, n] as const));
  const diamondMembers = detectDiamonds(ir).memberIds;

  // Referential: every edge endpoint must be a declared node.
  for (const n of ir.nodes) {
    if (!n.declared) {
      diags.push({
        level: "error",
        code: "node.undeclared",
        message: `node '${n.id}' is referenced in an edge but never declared`,
        where: { node: n.id, line: n.line },
        hint: `add a node statement, e.g. ${n.id} [type=...]`,
      });
    }
  }

  // Unknown attributes. The parser keeps whatever it is handed, so without this
  // a typo or an attribute from a newer gp-foundry compiles cleanly and does
  // nothing — fatal when the attribute was a restriction the user is relying on.
  const unknownAttr = (name: string, known: ReadonlySet<string>, on: string, where: Diagnostic["where"]): void => {
    const near = nearestAttr(name, known);
    diags.push({
      level: "error",
      code: "attr.unknown",
      message: `unknown attribute '${name}=' on ${on} — it would be silently ignored`,
      where,
      hint: near
        ? `did you mean '${near}='?`
        : "see reference/node-types.md for the attributes this version of gp-foundry understands",
    });
  };
  for (const n of ir.nodes) {
    for (const k of Object.keys(n.raw)) {
      if (!KNOWN_NODE_ATTRS.has(k)) unknownAttr(k, KNOWN_NODE_ATTRS, `node '${n.id}'`, { node: n.id, line: n.line });
    }
  }
  for (const e of ir.edges) {
    for (const k of Object.keys(e.raw)) {
      if (!KNOWN_EDGE_ATTRS.has(k)) {
        unknownAttr(k, KNOWN_EDGE_ATTRS, `edge '${e.from} -> ${e.to}'`, { edge: [e.from, e.to], line: e.line });
      }
    }
  }

  // A trigger edge into a scheduled node (#66). Such a node runs on its cron and
  // on dispatch; an `on=` edge into it used to compile cleanly and add no
  // trigger, so the lane the graph shows starting on a push started only on the
  // cron. The one supported case: a pull request opening, moving or leaving
  // draft starts a sweep for that PR. (`when=`-only edges into a scheduled node
  // are the graph's record of a handoff and never were triggers.)
  for (const e of ir.edges) {
    const target = byId.get(e.to);
    if (!target || target.attrs.schedule === undefined || !e.on || isRedundantScheduleEdge(e)) continue;
    if (isSweepStartEdge(target, e) && !diamondMembers.has(target.id)) continue;
    const where = { edge: [e.from, e.to] as [string, string], line: e.line };
    if (isSweep(target)) {
      const bad = addedEvents(e).filter((ev) => !SWEEP_START_EVENTS.has(ev));
      diags.push({
        level: "error",
        code: "edge.trigger-ignored",
        message: bad.length
          ? `edge '${e.from} -> ${e.to}': on="${bad.join(", ")}" cannot start the sweep '${e.to}' — it would be silently ignored`
          : `edge '${e.from} -> ${e.to}': when="${e.when}" on an edge that starts the sweep '${e.to}' is not supported — the edge would be silently ignored`,
        where,
        hint: `a sweep is started for one PR by on="pull_request.opened, pull_request.synchronize, pull_request.ready_for_review" (no when=); anything else reaches it through its schedule or another node's dispatch=`,
      });
    } else {
      diags.push({
        level: "error",
        code: "edge.trigger-ignored",
        message: `edge '${e.from} -> ${e.to}': on="${e.on}" adds no trigger — '${e.to}' has schedule=, so it runs on its cron and on dispatch only, and the edge would be silently ignored`,
        where,
        hint:
          target.type === "merge-gate" && mergeSettingOf(target) !== undefined
            ? "a single gate (merge=) already evaluates a PR on its own events (reviews, labels, pushes); drop on= from the edge"
            : target.type === "merge-gate"
              ? `a merge gate with schedule= polls on its cron and hears no PR events; drop on= from the edge (a single gate, merge="off" or "agent-only", evaluates a PR on its events)`
            : `drop on= from the edge (or schedule= from '${e.to}'); only a select="sweep" lane can be started by a pull_request event as well as its schedule`,
      });
    }
  }

  try {
    parseVerdictWords(ir.config.verdicts);
  } catch (e) {
    diags.push({
      level: "error",
      code: "config.bad-verdicts",
      message: (e as Error).message,
      hint: "verdicts: [APPROVE, REQUEST_CHANGES, ESCALATE] — approve, request changes, escalate, in that order",
    });
  }

  // The rollout dial. A malformed one must stop the build: it decides whose PRs
  // the pipeline touches, and "everyone" or "no one" by accident is the failure.
  try {
    parseRollout(ir.config.rollout, ir.config.labels);
  } catch (e) {
    diags.push({
      level: "error",
      code: "config.bad-rollout",
      message: (e as Error).message,
      hint: "rollout: { authors: [alice], opt_in_label: agent-review, skip_label: no-agent-review } — every key optional",
    });
  }

  // A hybrid harness has ONE scope: the rollout block. Every other way of saying
  // whose PRs a lane looks at is an error there, not a second opinion — a lane
  // and the gate that could disagree about a PR is the bug this model removes.
  const hybrid = isHybrid(ir.config);
  if (hybrid) {
    if (ir.config.repo?.authors !== undefined) {
      diags.push({
        level: "error",
        code: "config.authors-and-rollout",
        message: "repo.authors and rollout are both set — with a rollout block, scope is rollout.authors",
        hint: "move the logins to rollout.authors and delete repo.authors",
      });
    }
    for (const n of ir.nodes) {
      const where = { node: n.id, line: n.line };
      for (const attr of ["authors", "opt_in_label"] as const) {
        if (n.attrs[attr] !== undefined && n.type !== "merge-gate") {
          diags.push({
            level: "error",
            code: "node.scope-attr-with-rollout",
            message: `${attr}= on '${n.id}' does not apply in a harness with a rollout block — every lane takes its scope from it`,
            where,
            hint: "move it to rollout: { authors, opt_in_label, skip_label } in foundry.config.yaml",
          });
        }
      }
      if (n.attrs.skip !== undefined && n.type !== "merge-gate") {
        let conds: ReturnType<typeof parseSkip> = [];
        try {
          conds = parseSkip(n);
        } catch {
          // reported per node below
        }
        const scopeKinds = conds.filter((c) => c.kind !== "unchanged-diff").map((c) => (c.kind === "label" ? `label:${c.label}` : c.kind));
        if (scopeKinds.length) {
          diags.push({
            level: "error",
            code: "node.scope-attr-with-rollout",
            message: `skip="${scopeKinds.join(",")}" on '${n.id}' does not apply in a harness with a rollout block — drafts and other bots' PRs are always skipped, and the skip label is rollout.skip_label`,
            where,
            hint: `keep only skip="unchanged-diff" on the node, if it is there`,
          });
        }
      }
      if (isWritingPrLane(n) && !ir.config.identity?.bot_login) {
        diags.push({
          level: "error",
          code: "node.writing-lane-needs-bot-login",
          message: `'${n.id}' (type ${n.type}) only pushes to PRs the pipeline wrote, but identity.bot_login is unset — no PR could be attributed to it`,
          where,
          hint: "set identity.bot_login in foundry.config.yaml to the login that opens the agent PRs",
        });
      }
    }
  } else {
    // The gate with merge= takes its scope from the rollout; without the block
    // the lanes would still be scoped the old way, and the two would disagree.
    for (const n of ir.nodes) {
      if (n.type === "merge-gate" && n.attrs.merge !== undefined) {
        diags.push({
          level: "error",
          code: "node.merge-needs-rollout",
          message: `merge= on '${n.id}' needs a rollout block in foundry.config.yaml — it is what puts the gate and every lane on one scope`,
          where: { node: n.id, line: n.line },
          hint: "add `rollout: {}` (every PR), or rollout: { authors: [...], opt_in_label: ..., skip_label: ... }",
        });
      }
    }
  }

  // rollout.bot_authors and the lane attributes that serve it.
  const botAuthors = hybrid ? (rolloutOf(ir.config)?.botAuthors ?? []) : [];
  const botLogin = ir.config.identity?.bot_login;
  if (botLogin && botAuthors.includes(botLogin.toLowerCase())) {
    diags.push({
      level: "error",
      code: "config.bot-authors-names-harness",
      message: `rollout.bot_authors names identity.bot_login ('${botLogin}') — the pipeline's own PRs are always in scope, and are not a bot author's`,
      hint: "remove it from rollout.bot_authors",
    });
  }
  // rollout.agent_authors: PRs reviewed like a person's — never merged by a grant.
  const agentAuthors = hybrid ? (rolloutOf(ir.config)?.agentAuthors ?? []) : [];
  if (botLogin && agentAuthors.includes(botLogin.toLowerCase())) {
    diags.push({
      level: "error",
      code: "config.agent-authors-names-harness",
      message: `rollout.agent_authors names identity.bot_login ('${botLogin}') — the pipeline's own PRs are always in scope, and are not an agent author's`,
      hint: "remove it from rollout.agent_authors",
    });
  }
  // The original gate merges every approved PR on an agent branch, whoever opened
  // it: an agent author's PR, once approved, would be merged by the pipeline.
  if (agentAuthors.length) {
    for (const n of ir.nodes.filter((n) => n.type === "merge-gate" && mergeSettingOf(n) === undefined && !isEvaluateGate(n))) {
      diags.push({
        level: "error",
        code: "node.agent-authors-merging-gate",
        message: `rollout.agent_authors is set, but merge-gate '${n.id}' has no merge= — it merges any approved PR on a '${ir.config.repo.branch_prefix}' branch, an agent author's included, which a person must merge`,
        where: { node: n.id, line: n.line },
        hint: `set merge="off" or merge="agent-only" on '${n.id}'`,
      });
    }
  }
  for (const n of ir.nodes) {
    const where = { node: n.id, line: n.line };
    if (n.attrs.merge_bots !== undefined) {
      let bots: string[] = [];
      try {
        bots = parseMergeBots(n);
      } catch (e) {
        diags.push({ level: "error", code: "node.bad-merge-bots", message: (e as Error).message, where, hint: `e.g. merge_bots="dependabot[bot]"` });
      }
      if (n.type !== "merge-gate" || mergeSettingOf(n) === undefined) {
        diags.push({
          level: "error",
          code: "node.merge-bots-needs-single-gate",
          message: `merge_bots= on '${n.id}' applies only to a merge-gate with merge= (the single gate)`,
          where,
          hint: "move it to the gate node, which needs merge=\"off\" or merge=\"agent-only\"",
        });
      }
      for (const b of bots.filter((b) => agentAuthors.includes(b))) {
        diags.push({
          level: "error",
          code: "node.merge-bots-agent-author",
          message: `merge_bots= on '${n.id}' names ${b}, which rollout.agent_authors names — an agent author's PR is treated like a person's, and a person merges it`,
          where,
          hint: `remove "${b}" from merge_bots=`,
        });
      }
      for (const b of bots.filter((b) => !botAuthors.includes(b) && !agentAuthors.includes(b))) {
        diags.push({
          level: "error",
          code: "node.merge-bots-not-bot-author",
          message: `merge_bots= on '${n.id}' names ${b}, which rollout.bot_authors does not — the gate merges only bots the rollout admits`,
          where,
          hint: `add "${b}" to rollout.bot_authors, or remove it from merge_bots=`,
        });
      }
    }
    if (n.attrs.bot_schedule !== undefined && !botPassOf(n, ir.config, ir.edges.filter((e) => e.to === n.id))) {
      diags.push({
        level: "warning",
        code: "node.bot-schedule-ignored",
        message: `bot_schedule= on '${n.id}' has no effect: only a PR-reading lane entered when a PR opens or its head moves, in a harness whose rollout names bot_authors, has a bot pass to schedule`,
        where,
        hint: "remove bot_schedule= (a sweep runs on its own schedule=)",
      });
    } else if (n.attrs.bot_schedule !== undefined && (typeof n.attrs.bot_schedule !== "string" || n.attrs.bot_schedule.trim().split(/\s+/).length !== 5)) {
      diags.push({
        level: "error",
        code: "node.bad-bot-schedule",
        message: `bot_schedule= on '${n.id}' must be a five-field cron expression, got ${JSON.stringify(n.attrs.bot_schedule)}`,
        where,
        hint: `e.g. bot_schedule="*/15 * * * *"`,
      });
    }
  }

  if (ir.config.labels?.re_review && !hybrid) {
    diags.push({
      level: "warning",
      code: "config.rereview-ignored",
      message: `labels.re_review ('${ir.config.labels.re_review}') has no effect: the re-review label works only in a harness with a rollout block`,
      hint: "add `rollout: {}` (or a rollout dial) to foundry.config.yaml, or remove labels.re_review",
    });
  }

  // repo.authors (config-wide allowlist) is checked once, not per node.
  try {
    parseConfigAuthors(ir.config);
  } catch (e) {
    diags.push({
      level: "error",
      code: "config.bad-authors",
      message: (e as Error).message,
      hint: "repo.authors is a list of GitHub logins, e.g. authors: [dpup]",
    });
  }

  // Two evaluate gates publishing under one check name would overwrite each
  // other's result on every tick (each PATCHes the run it finds by name).
  const evalGateByCheck = new Map<string, string>();
  for (const n of ir.nodes) {
    if (!publishesCheck(n)) continue;
    let name: string;
    try {
      name = parseEvaluateCheckName(n);
    } catch {
      continue; // reported per node below
    }
    const other = evalGateByCheck.get(name);
    if (other) {
      diags.push({
        level: "error",
        code: "node.duplicate-check-name",
        message: `merge gates '${other}' and '${n.id}' both publish the check '${name}'`,
        where: { node: n.id, line: n.line },
        hint: "give each gate its own check_name=",
      });
    } else {
      evalGateByCheck.set(name, n.id);
    }
  }

  // Per-node requirements.
  for (const n of ir.nodes) {
    if (n.attrs.authors !== undefined) {
      if (!takesAuthors(n) || diamondMembers.has(n.id)) {
        // An error for the same reason an unknown attribute is: an allowlist
        // that binds nothing reads, in the spec, exactly like one that does.
        diags.push({
          level: "error",
          code: "node.authors-unsupported",
          message: `authors= on '${n.id}' is not supported here — it binds a standalone pr-review / pr-fix node, an analyst with context="pr-diff" or "pr-review", or a merge-gate with mode="evaluate"`,
          where: { node: n.id, line: n.line },
          hint: diamondMembers.has(n.id)
            ? "a diamond is bound by repo.authors in foundry.config.yaml"
            : "to restrict every PR lane at once, set repo.authors in foundry.config.yaml",
        });
      } else {
        try {
          parseAuthors(n, ir.config);
        } catch (e) {
          diags.push({
            level: "error",
            code: "node.bad-authors",
            message: (e as Error).message,
            where: { node: n.id, line: n.line },
            hint: `comma-separated GitHub logins, e.g. authors="dpup, octocat"`,
          });
        }
      }
    }
    if (n.attrs.opt_in_label !== undefined) {
      if (!takesAuthors(n) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.opt-in-label-unsupported",
          message: `opt_in_label= on '${n.id}' is not supported here — it widens the allowlist of a standalone pr-review / pr-fix node, an analyst with context="pr-diff" or "pr-review", or a merge-gate with mode="evaluate"`,
          where: { node: n.id, line: n.line },
        });
      } else {
        try {
          parseOptInLabel(n, ir.config);
        } catch (e) {
          diags.push({
            level: "error",
            code: "node.bad-opt-in-label",
            message: (e as Error).message,
            where: { node: n.id, line: n.line },
            hint: `a key into labels: in foundry.config.yaml (or a literal label), e.g. opt_in_label="agent_review"`,
          });
        }
        let allowlist: string[] | undefined;
        try {
          allowlist = parseAuthors(n, ir.config);
        } catch {
          allowlist = []; // malformed: already reported above (or as config.bad-authors)
        }
        if (allowlist === undefined) {
          diags.push({
            level: "error",
            code: "node.opt-in-without-authors",
            message: `opt_in_label= on '${n.id}' has no allowlist to widen — the lane already runs for every author`,
            where: { node: n.id, line: n.line },
            hint: "opt_in_label= widens an allowlist; set authors= or repo.authors, or drop the label to run for everyone",
          });
        }
      }
    }
    if (AGENT.has(n.type) && !n.files.role) {
      diags.push({
        level: "error",
        code: "node.missing-role",
        message: `agent node '${n.id}' (type ${n.type}) needs a role="..." job description`,
        where: { node: n.id, line: n.line },
      });
    }
    if (n.attrs.permissions !== undefined) {
      try {
        parsePermissionsAttr(n);
      } catch (e) {
        diags.push({
          level: "error",
          code: "node.bad-permissions",
          message: (e as Error).message,
          where: { node: n.id, line: n.line },
          hint: `write scopes as '<scope>: read|write|none', comma-separated — e.g. permissions="id-token: write"`,
        });
      }
      // A scope granted on a node that emits no job would vanish silently, and the
      // user would discover it as a cryptic runtime failure (e.g. OIDC federation
      // erroring in a lane that never got id-token). Say so at build time instead.
      if (n.type === "start" || n.type === "exit" || n.type === "parallel") {
        diags.push({
          level: "warning",
          code: "node.permissions-ignored",
          message: `permissions= on '${n.id}' (type ${n.type}) is ignored — this node emits no workflow job`,
          where: { node: n.id, line: n.line },
          hint: "move permissions= to the lane (job-emitting node) that needs the scope",
        });
      }
    }
    if (n.attrs.agent_attempts !== undefined) {
      // Fail closed rather than silently coercing. A typo'd agent_attempts="3 " or
      // agent_attempts=0 would otherwise reach the runner as a retry budget nobody
      // intended — 0 would mean the CLI is never invoked at all.
      const a = n.attrs.agent_attempts;
      if (typeof a !== "number" || !Number.isInteger(a) || a < 1) {
        diags.push({
          level: "error",
          code: "node.bad-agent-attempts",
          message: `agent_attempts= on '${n.id}' must be a whole number >= 1, got ${JSON.stringify(a)}`,
          where: { node: n.id, line: n.line },
          hint: `1 disables retrying; omit the attr to use run-agent's default — e.g. agent_attempts=1`,
        });
      }
      // Only a node that emits a run-agent step has anything to retry. Set it
      // elsewhere and it vanishes at compile time, which the user would discover
      // as "my lane still retried" long after the fact.
      if (!AGENT.has(n.type)) {
        diags.push({
          level: "warning",
          code: "node.agent-attempts-ignored",
          message: `agent_attempts= on '${n.id}' (type ${n.type}) is ignored — this node runs no agent`,
          where: { node: n.id, line: n.line },
          hint: "move agent_attempts= to the agent lane whose retry budget you meant to change",
        });
      }
    }
    const emitsJob = n.type !== "start" && n.type !== "exit" && n.type !== "parallel";
    const analystFamily = n.type === "analyst" || n.type === "issue-agent" || n.type === "pr-review" || n.type === "fan_in";
    const prLane = n.type === "pr-fix" || ((n.type === "pr-review" || n.type === "analyst") && hasPrContext(n)) || n.type === "fan_in";
    const bad = (code: string, message: string, hint?: string): void => {
      diags.push({ level: "error", code, message, where: { node: n.id, line: n.line }, ...(hint ? { hint } : {}) });
    };
    if (n.attrs.runs_on !== undefined) {
      try {
        parseRunner(n.attrs.runs_on, `runs_on= on '${n.id}'`);
        if (!emitsJob) bad("node.runs-on-unsupported", `runs_on= on '${n.id}' (type ${n.type}) does not apply — this node emits no job`);
      } catch (e) {
        bad("node.bad-runs-on", (e as Error).message, `one runner label, e.g. runs_on="ubuntu-latest"; the default for every job is runtime.runs_on in foundry.config.yaml`);
      }
    }
    if (n.attrs.title !== undefined) {
      // Emitted as a workflow `name:`; a `${{` would be evaluated there.
      if (typeof n.attrs.title !== "string" || !n.attrs.title.trim() || n.attrs.title.includes("${{")) {
        bad("node.bad-title", `title= on '${n.id}' must be a plain, non-empty string, got ${JSON.stringify(n.attrs.title)}`);
      } else if (!emitsJob || diamondMembers.has(n.id)) {
        bad(
          "node.title-unsupported",
          `title= on '${n.id}' has no workflow to name — this node does not own one`,
          "set it on the node that owns the workflow (for a diamond, the fan_in)",
        );
      }
    }
    if (n.attrs.harness_ref !== undefined) {
      if (n.attrs.harness_ref !== "base" && n.attrs.harness_ref !== "head") {
        bad("node.bad-harness-ref", `harness_ref= on '${n.id}' must be "base" or "head", got ${JSON.stringify(n.attrs.harness_ref)}`);
      } else if (!prLane) {
        bad(
          "node.harness-ref-unsupported",
          `harness_ref= on '${n.id}' does not apply — only a lane handed a pull request chooses between the base ref's harness files and the PR head's`,
        );
      } else if (n.attrs.harness_ref === "head") {
        diags.push({
          level: "warning",
          code: "node.harness-from-head",
          message: `harness_ref="head" on '${n.id}': its role, scope and setup composite are read from the PR under review, so a PR can rewrite the instructions it is judged by — and the setup step that runs with this job's secrets`,
          where: { node: n.id, line: n.line },
          hint: "omit harness_ref (the default is the base ref) unless you are testing a harness change in its own PR",
        });
      }
    }
    if (n.attrs.persist_credentials !== undefined) {
      if (typeof n.attrs.persist_credentials !== "boolean") {
        bad("node.bad-persist-credentials", `persist_credentials= on '${n.id}' must be true or false, got ${JSON.stringify(n.attrs.persist_credentials)}`);
      } else if (!analystFamily) {
        bad(
          "node.persist-credentials-unsupported",
          `persist_credentials= on '${n.id}' (type ${n.type}) does not apply — only read-and-advise lanes drop the checkout credential; a lane that pushes needs it`,
        );
      } else if (n.attrs.persist_credentials === false && n.attrs.checkout === "partial") {
        bad(
          "node.partial-needs-credentials",
          `'${n.id}' sets checkout="partial" with persist_credentials=false — a blob-less clone fetches file contents on demand and cannot without the credential`,
          `drop checkout="partial" (a full clone needs no credential after checkout), or drop persist_credentials=false`,
        );
      }
    }
    if (n.attrs.repo_guides !== undefined) {
      if (typeof n.attrs.repo_guides !== "boolean") {
        bad("node.bad-repo-guides", `repo_guides= on '${n.id}' must be true or false, got ${JSON.stringify(n.attrs.repo_guides)}`);
      } else if (!AGENT.has(n.type) && n.type !== "fan_in") {
        bad("node.repo-guides-unsupported", `repo_guides= on '${n.id}' (type ${n.type}) does not apply — this node runs no agent`);
      }
    }
    if (n.attrs.review_md !== undefined) {
      if (typeof n.attrs.review_md !== "boolean") {
        bad("node.bad-review-md", `review_md= on '${n.id}' must be true or false, got ${JSON.stringify(n.attrs.review_md)}`);
      } else if (n.type !== "pr-review") {
        bad("node.review-md-unsupported", `review_md= on '${n.id}' (type ${n.type}) does not apply — only a pr-review lane reads REVIEW.md`);
      } else if (n.attrs.review_md && n.attrs.harness_ref === "head") {
        bad(
          "node.review-md-needs-base",
          `review_md=true on '${n.id}' with harness_ref="head": REVIEW.md is read from the base ref's checkout only, so a pull request cannot rewrite the instructions it is reviewed under`,
          "drop harness_ref=\"head\"",
        );
      }
    }
    if (n.attrs.cancel_in_progress !== undefined) {
      if (typeof n.attrs.cancel_in_progress !== "boolean") {
        diags.push({
          level: "error",
          code: "node.bad-cancel-in-progress",
          message: `cancel_in_progress= on '${n.id}' must be true or false, got ${JSON.stringify(n.attrs.cancel_in_progress)}`,
          where: { node: n.id, line: n.line },
        });
      }
      // Concurrency is per WORKFLOW: a diamond's is the fan_in's, fixed at "never
      // cancel a join mid-synthesis", so the attr on a leg would do nothing.
      if (!AGENT.has(n.type) || diamondMembers.has(n.id)) {
        diags.push({
          level: "warning",
          code: "node.cancel-in-progress-ignored",
          message: `cancel_in_progress= on '${n.id}' is ignored — it applies to an agent node that owns its own workflow`,
          where: { node: n.id, line: n.line },
          hint: "set it on a standalone agent lane (analyst, issue-agent, producer, pr-review, pr-fix, scheduled-agent)",
        });
      } else if (
        n.attrs.cancel_in_progress === true &&
        (n.type === "producer" || n.type === "pr-fix" || (n.type === "scheduled-agent" && n.attrs.commit !== "none"))
      ) {
        // Not an error — sometimes newest-wins is exactly right — but the cost is
        // invisible until it bites: cancellation skips the `!cancelled()` salvage.
        diags.push({
          level: "warning",
          code: "node.cancel-in-progress-discards-work",
          message: `cancel_in_progress=true on '${n.id}' (type ${n.type}): a cancelled run skips the commit/push salvage, so whatever the agent had written but not yet pushed is lost`,
          where: { node: n.id, line: n.line },
          hint: "keep it for lanes where the newer event supersedes the older run's work; otherwise leave the default (queue)",
        });
      }
    }
    if (n.attrs.checkout !== undefined) {
      if (n.attrs.checkout !== "partial") {
        diags.push({
          level: "error",
          code: "node.bad-checkout",
          message: `checkout= on '${n.id}' must be "partial", got ${JSON.stringify(n.attrs.checkout)}`,
          where: { node: n.id, line: n.line },
          hint: `checkout="partial" is a blob-less clone with full history; omit the attr for the lane's default checkout`,
        });
      } else if (n.type === "start" || n.type === "exit" || n.type === "parallel" || n.type === "human-gate") {
        diags.push({
          level: "warning",
          code: "node.checkout-ignored",
          message: `checkout= on '${n.id}' (type ${n.type}) is ignored — this node checks nothing out`,
          where: { node: n.id, line: n.line },
        });
      }
    }
    if (n.attrs.gates !== undefined) {
      try {
        parseGates(n);
      } catch (e) {
        diags.push({
          level: "error",
          code: "node.bad-gates",
          message: (e as Error).message,
          where: { node: n.id, line: n.line },
          hint: `comma-separated workflow files or check-run names, each with an optional ?<seconds> grace — e.g. gates="ci.yml, e2e (chromium)?90"`,
        });
      }
    }
    if (n.attrs.skip !== undefined) {
      let conds: ReturnType<typeof parseSkip> = [];
      try {
        conds = parseSkip(n);
      } catch (e) {
        diags.push({
          level: "error",
          code: "node.bad-skip",
          message: (e as Error).message,
          where: { node: n.id, line: n.line },
          hint: `e.g. skip="draft,bot-author,label:no-agent-review,unchanged-diff"`,
        });
      }
      const eventDrivenPrLane =
        (n.type === "pr-review" || n.type === "analyst") &&
        hasPrContext(n) &&
        n.attrs.schedule === undefined &&
        !diamondMembers.has(n.id);
      if ((isSweep(n) && !diamondMembers.has(n.id)) || isEvaluateGate(n)) {
        // A sweep's select job (and an evaluate gate's PR selection) applies
        // draft (always), bot-author and label:<key>.
        // unchanged-diff compares a push against the last review — a sweep has no push.
        if (conds.some((c) => c.kind === "unchanged-diff")) {
          diags.push({
            level: "error",
            code: "node.skip-unsupported",
            message: `skip="unchanged-diff" on '${n.id}' is not supported on a ${isEvaluateGate(n) ? "merge gate" : "sweep"} — it compares a push against the last review, and a ${isEvaluateGate(n) ? "merge gate" : "sweep"} reacts to no push`,
            where: { node: n.id, line: n.line },
            hint: isEvaluateGate(n)
              ? "keep draft, bot-author and label:<key>"
              : "a sweep already skips a head it has run on; keep draft, bot-author and label:<key> — to restate a verdict across an unchanged diff, set carry_verdicts=true",
          });
        }
      } else if (!eventDrivenPrLane) {
        // An error, not an "ignored" warning: skip= is a promise that some PRs
        // are NOT reviewed, and silently reviewing them anyway breaks it.
        diags.push({
          level: "error",
          code: "node.skip-unsupported",
          message: `skip= on '${n.id}' is not supported here — it needs a standalone, event-driven pr-review/analyst node with context="pr-diff" or "pr-review"`,
          where: { node: n.id, line: n.line },
          hint:
            n.attrs.select !== undefined || n.attrs.schedule !== undefined
              ? "a scheduled (select=\"sweep\") lane picks its own PRs; skip= guards a lane that reacts to PR events"
              : diamondMembers.has(n.id)
                ? "a diamond leg has no guard job of its own; put the review lane outside the diamond"
                : `set context="pr-diff" on the node — skip= reads the pull request the event is about`,
        });
      }
      if (conds.some((c) => c.kind === "unchanged-diff") && !ir.config.identity?.bot_login) {
        diags.push({
          level: "error",
          code: "node.skip-needs-bot-login",
          message: `skip="unchanged-diff" on '${n.id}' compares against the bot's last review, but identity.bot_login is unset`,
          where: { node: n.id, line: n.line },
          hint: "set identity.bot_login in foundry.config.yaml to the login that posts the reviews",
        });
      }
    }
    if (n.attrs.select !== undefined) {
      if (n.attrs.select !== "sweep") {
        diags.push({
          level: "error",
          code: "node.bad-select",
          message: `select= on '${n.id}' must be "sweep", got ${JSON.stringify(n.attrs.select)}`,
          where: { node: n.id, line: n.line },
        });
      } else if (n.type !== "pr-review" || !hasPrContext(n) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.select-unsupported",
          message: `select="sweep" on '${n.id}' needs a standalone pr-review node with context="pr-diff" or "pr-review"`,
          where: { node: n.id, line: n.line },
        });
      } else if (n.attrs.schedule === undefined) {
        diags.push({
          level: "error",
          code: "node.sweep-no-schedule",
          message: `select="sweep" on '${n.id}' needs schedule="<cron>" — a sweep is driven by its schedule, not by PR events`,
          where: { node: n.id, line: n.line },
          hint: `e.g. schedule="*/15 * * * *"`,
        });
      } else if (!ir.config.identity?.bot_login) {
        diags.push({
          level: "warning",
          code: "node.sweep-no-bot-login",
          message: `select="sweep" on '${n.id}': identity.bot_login is unset, so ANY review carrying a '**Verdict:**' marker counts as the decision — a user can pre-empt the lane by posting one`,
          where: { node: n.id, line: n.line },
          hint: "set identity.bot_login in foundry.config.yaml to the login that posts the verdict",
        });
      }
    }
    if (
      n.attrs.wait_for === undefined &&
      !diamondMembers.has(n.id) &&
      sweepStartEventsOf(n, ir.edges.filter((e) => e.to === n.id)).length
    ) {
      // Not an error: the scheduled sweep still decides the head. But the run the
      // event starts will rarely decide anything, which is not what the edge suggests.
      diags.push({
        level: "warning",
        code: "node.sweep-start-waits-for-ci",
        message: `'${n.id}' is started by pull_request events but has no wait_for=: a sweep selects a head only once every check run on it has concluded, so the run a push starts usually finds CI still running and decides nothing — the verdict then waits for the schedule`,
        where: { node: n.id, line: n.line },
        hint: `name the checks the verdict depends on, e.g. wait_for="review-bot?300" — the event's run then waits for just those and leaves the rest of CI to the gate`,
      });
    }
    if (n.attrs.post !== undefined) {
      if (n.attrs.post !== "review") {
        diags.push({
          level: "error",
          code: "node.bad-post",
          message: `post= on '${n.id}' must be "review", got ${JSON.stringify(n.attrs.post)}`,
          where: { node: n.id, line: n.line },
        });
      } else if (!postsReview(n) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.post-unsupported",
          message: `post="review" on '${n.id}' needs a standalone pr-review node, or an analyst, with context="pr-diff" or "pr-review"`,
          where: { node: n.id, line: n.line },
        });
      } else {
        // The post step posts; a role that still lists gh tools gets no token to run them with.
        const tools =
          deps.roles?.get(n.id)?.tools ??
          (n.files.role && deps.readFile ? parseRoleFrontmatter(deps.readFile(n.files.role) ?? "")?.tools : undefined);
        if (typeof tools === "string" && roleCanUseGh(tools)) {
          diags.push({
            level: "warning",
            code: "node.post-review-gh-tools",
            message: `post="review" on '${n.id}': its role still lists gh tools (${tools}), but the agent gets no GitHub token — the post step posts; drop gh from tools`,
            where: { node: n.id, line: n.line },
            hint: "remove Bash(gh …) / Bash from the role's tools: front-matter",
          });
        }
      }
    }
    if (n.attrs.post_marker !== undefined) {
      if (n.attrs.post !== "review") {
        diags.push({
          level: "error",
          code: "node.post-marker-without-post",
          message: `post_marker= on '${n.id}' needs post="review" — it heads the review the post step posts`,
          where: { node: n.id, line: n.line },
        });
      } else {
        try {
          parsePostMarker(n);
        } catch (e) {
          diags.push({ level: "error", code: "node.bad-post-marker", message: (e as Error).message, where: { node: n.id, line: n.line } });
        }
      }
    }
    if (n.attrs.dispatch !== undefined) {
      const at = { node: n.id, line: n.line };
      if (!(postsReview(n) || (n.type === "merge-gate" && mergeSettingOf(n) !== undefined))) {
        diags.push({
          level: "error",
          code: "node.dispatch-unsupported",
          message: `dispatch= on '${n.id}': only a lane with post="review" (after it posts) or a single gate (merge=, after it publishes) dispatches`,
          where: at,
        });
      } else if (!dispatchRaw(n).length) {
        diags.push({ level: "error", code: "node.bad-dispatch", message: `dispatch= on '${n.id}' names no target`, where: at });
      } else {
        for (const t of dispatchRaw(n)) {
          if (WORKFLOW_FILE_RE.test(t)) {
            // One of the graph's own workflows: by file name it would skip the
            // checks below and be sent a `pr` input it may not declare.
            const stem = t.replace(/\.ya?ml$/, "");
            if (ir.nodes.some((m) => m.id === stem)) {
              diags.push({
                level: "error",
                code: "node.bad-dispatch",
                message: `dispatch= on '${n.id}': '${t}' is the graph's own workflow — name the node ('${stem}'), not its file`,
                where: at,
              });
            }
            continue;
          }
          const target = ir.nodes.find((m) => m.id === t);
          if (t === n.id) {
            diags.push({ level: "error", code: "node.bad-dispatch", message: `dispatch= on '${n.id}' names itself`, where: at });
          } else if (!target) {
            diags.push({
              level: "error",
              code: "node.bad-dispatch",
              message: `dispatch= on '${n.id}': '${t}' is neither a node nor a workflow file (\`<name>.yml\`)`,
              where: at,
            });
          } else if (!dispatchTargetKind(target)) {
            diags.push({
              level: "error",
              code: "node.bad-dispatch",
              message: `dispatch= on '${n.id}': '${t}' cannot be started by dispatch — name a sweep or scheduled node, a single gate, or a workflow file`,
              where: at,
            });
          }
        }
      }
    }
    if (n.attrs.no_changes_comment !== undefined || n.attrs.comment_target !== undefined) {
      const at = { node: n.id, line: n.line };
      if (n.type !== "producer") {
        diags.push({
          level: "error",
          code: "node.no-changes-comment-unsupported",
          message: `no_changes_comment= / comment_target= on '${n.id}' (type ${n.type}): only a producer lane posts a no-changes comment`,
          where: at,
        });
      } else if (n.attrs.comment_target !== undefined && n.attrs.comment_target !== "issue" && n.attrs.comment_target !== "pr") {
        diags.push({ level: "error", code: "node.bad-comment-target", message: `comment_target= on '${n.id}' must be 'issue' or 'pr'`, where: at });
      } else if (n.attrs.no_changes_comment === undefined) {
        diags.push({ level: "error", code: "node.comment-target-without-comment", message: `comment_target= on '${n.id}' needs no_changes_comment=`, where: at });
      }
    }
    if (n.attrs.quiet_verdicts !== undefined || n.attrs.verdict_check !== undefined) {
      const at = { node: n.id, line: n.line };
      const words = quietVerdictsRaw(n);
      let approve = "APPROVE";
      try {
        approve = parseVerdictWords(ir.config.verdicts).approve;
      } catch {
        // malformed verdicts: reported elsewhere
      }
      if (n.attrs.quiet_verdicts === undefined) {
        diags.push({ level: "error", code: "node.verdict-check-without-quiet", message: `verdict_check= on '${n.id}' names the check quiet_verdicts= delivers to; set quiet_verdicts too`, where: at });
      } else if (!words.length) {
        diags.push({ level: "error", code: "node.bad-quiet-verdicts", message: `quiet_verdicts= on '${n.id}' is empty`, hint: `quiet_verdicts="${approve}"`, where: at });
      } else if (!(postsReview(n) && isSweep(n))) {
        diags.push({
          level: "error",
          code: "node.quiet-verdicts-not-verdict-lane",
          message: `quiet_verdicts= on '${n.id}' needs a verdict lane: a pr-review sweep (select="sweep") with post="review"`,
          where: at,
        });
      } else if (words.some((w) => w !== approve)) {
        diags.push({
          level: "error",
          code: "node.bad-quiet-verdicts",
          message: `quiet_verdicts= on '${n.id}' may list only the approve word ('${approve}'): ${words.filter((w) => w !== approve).join(", ")} asks something of the author, so it stays a review`,
          hint: `quiet_verdicts="${approve}"`,
          where: at,
        });
      } else if (resolveAuth(ir.config).mode !== "app" || !botAppSlug(ir.config)) {
        diags.push({
          level: "error",
          code: "node.quiet-verdicts-needs-app",
          message: `quiet_verdicts= on '${n.id}' needs App auth with identity.bot_login set to the App's bot (\`<app>[bot]\`): the verdict is a check run the App owns, and only the App's runs count`,
          where: at,
        });
      } else if (!sweepRequiresReview(n) && !ir.nodes.some((g) => g.type === "merge-gate" && mergeSettingOf(g) !== undefined)) {
        // A single gate finds such a PR itself (#66 D): its scheduled pass also
        // lists the PRs whose head carries the verdict check. Only without one
        // is there nothing to find it.
        diags.push({
          level: "warning",
          code: "node.quiet-verdicts-unfindable",
          message: `quiet_verdicts= on '${n.id}' without requires_review=true, and no single gate (merge=) in the graph: a PR whose only bot verdict is quiet leaves no bot review, and nothing lists PRs by their verdict check`,
          hint: "add a single gate (merge=), whose scheduled pass looks for the verdict check, or set requires_review=true so a reviewer lane's review precedes the verdict",
          where: at,
        });
      }
      // Verdict checks are told apart by name: two lanes on one name would read
      // each other's verdict as their own, and a CI or gate check of that name
      // would be read as a verdict's.
      const name = verdictCheckName(n);
      const clash = ir.nodes.find(
        (m) =>
          m.id !== n.id &&
          ((m.attrs.quiet_verdicts !== undefined && verdictCheckName(m) === name) ||
            (m.type === "merge-gate" && String(m.attrs.check_name ?? `gp-foundry/approval (${m.id})`) === name)),
      );
      if (clash) {
        diags.push({
          level: "error",
          code: "node.duplicate-verdict-check",
          message: `verdict check '${name}' on '${n.id}' is also used by '${clash.id}': each quiet verdict lane needs a check name of its own`,
          hint: "set verdict_check= to a distinct name",
          where: at,
        });
      }
    }
    if (n.attrs.requires_review !== undefined) {
      if (typeof n.attrs.requires_review !== "boolean") {
        diags.push({
          level: "error",
          code: "node.bad-requires-review",
          message: `requires_review= on '${n.id}' must be true or false, got ${JSON.stringify(n.attrs.requires_review)}`,
          where: { node: n.id, line: n.line },
        });
      } else if (!isSweep(n) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.requires-review-unsupported",
          message: `requires_review= on '${n.id}' is not supported here — it narrows the heads a select="sweep" lane picks`,
          where: { node: n.id, line: n.line },
        });
      }
    }
    if (n.attrs.wait_for !== undefined) {
      const at = { node: n.id, line: n.line };
      let specs: ReturnType<typeof parseWaitFor> = [];
      let parsed = false;
      try {
        specs = parseWaitFor(n);
        parsed = true;
      } catch (e) {
        diags.push({
          level: "error",
          code: "node.bad-wait-for",
          message: (e as Error).message,
          where: at,
          hint: `comma-separated check-run names, each with an optional ?<seconds> grace to appear — e.g. wait_for="review-bot, lint / eslint?300"`,
        });
      }
      if (parsed && (!isSweep(n) || diamondMembers.has(n.id))) {
        // An error, not an "ignored" warning: the lane would wait for all of CI
        // (or for nothing) where its author said which checks it waits for.
        diags.push({
          level: "error",
          code: "node.wait-for-unsupported",
          message: `wait_for= on '${n.id}' is not supported here — it names the checks a select="sweep" lane waits for before it selects a head`,
          where: at,
          hint: `on an event-driven lane, gates="<check>" waits for a check inside the lane's job`,
        });
      } else if (parsed) {
        // A check that itself waits on this lane's verdict can never report first.
        const own = new Map<string, string>([
          [sweptCheckName(n), "the sweep's own record of a head it has decided"],
          [sweepFailedCheckName(n), "the sweep's own record of a failed run"],
          [sweepIdleCheckName(n), "the sweep's own record of a run without a verdict"],
        ]);
        if (n.attrs.quiet_verdicts !== undefined) own.set(verdictCheckName(n), "the check this lane delivers its own verdict as");
        for (const g of ir.nodes) {
          if (g.type !== "merge-gate" || !publishesCheck(g)) continue;
          own.set(String(g.attrs.check_name ?? `gp-foundry/approval (${g.id})`).trim(), `the check the gate '${g.id}' publishes, which waits for this lane's verdict`);
        }
        for (const s of specs) {
          const why = own.get(s.name);
          if (!why) continue;
          diags.push({
            level: "error",
            code: "node.wait-for-own-check",
            message: `wait_for= on '${n.id}' names '${s.name}', ${why} — the lane would wait on a check that waits on it`,
            where: at,
            hint: "name the checks the verdict depends on (a review bot's, a linter's), not the harness's own",
          });
        }
      }
    }
    if (n.attrs.recheck_on !== undefined) {
      const at = { node: n.id, line: n.line };
      let names: string[] | undefined;
      try {
        names = parseRecheckOn(n);
      } catch (e) {
        diags.push({ level: "error", code: "node.bad-recheck-on", message: (e as Error).message, where: at, hint: `the workflows' names, e.g. recheck_on="CI, Lint"` });
      }
      const own = String(n.attrs.title ?? n.attrs.name ?? n.id);
      if (!names) {
        // reported above
      } else if (n.type !== "merge-gate" || mergeSettingOf(n) === undefined || n.attrs.schedule === undefined) {
        diags.push({
          level: "error",
          code: "node.recheck-on-unsupported",
          message: `recheck_on= on '${n.id}' is not supported here — it re-evaluates a single gate (a merge-gate with merge= and schedule=) when a named workflow's run completes`,
          where: at,
        });
      } else if (names.includes(own)) {
        // Its own run completing would start it again, for ever.
        diags.push({
          level: "error",
          code: "node.recheck-on-self",
          message: `recheck_on= on '${n.id}' names the gate's own workflow ('${own}') — every run of the gate would start another`,
          where: at,
        });
      }
    }
    if (n.attrs.carry_verdicts !== undefined) {
      const at = { node: n.id, line: n.line };
      if (typeof n.attrs.carry_verdicts !== "boolean") {
        diags.push({ level: "error", code: "node.bad-carry-verdicts", message: `carry_verdicts= on '${n.id}' must be true or false, got ${JSON.stringify(n.attrs.carry_verdicts)}`, where: at });
      } else if (!(postsReview(n) && isSweep(n)) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.carry-verdicts-unsupported",
          message: `carry_verdicts= on '${n.id}' needs a verdict lane: a pr-review sweep (select="sweep") with post="review" — the carried verdict is posted for the lane by a workflow step`,
          where: at,
          hint: `on an event-driven review lane, skip="unchanged-diff" carries the review across an unchanged diff`,
        });
      } else if (n.attrs.carry_verdicts === true && !ir.config.identity?.bot_login) {
        // Without a login to hold the earlier verdict to, anyone's review could supply one.
        diags.push({
          level: "error",
          code: "node.carry-verdicts-needs-bot-login",
          message: `carry_verdicts= on '${n.id}' carries only a verdict the harness's own identity wrote, but identity.bot_login is unset`,
          where: at,
          hint: "set identity.bot_login in foundry.config.yaml to the login that posts the verdicts",
        });
      }
    }
    if (n.attrs.rule_verdicts !== undefined) {
      const at = { node: n.id, line: n.line };
      let parsed = false;
      try {
        parseRuleVerdicts(n);
        parsed = true;
      } catch (e) {
        diags.push({ level: "error", code: "node.bad-rule-verdicts", message: (e as Error).message, where: at, hint: `e.g. rule_verdicts="protected-path, too-large"` });
      }
      const gatePolicies = [...new Set(ir.nodes.filter((g) => g.type === "merge-gate" && g.files.policy).map((g) => g.files.policy!))];
      if (!parsed) {
        // reported above
      } else if (!(postsReview(n) && isSweep(n)) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.rule-verdicts-unsupported",
          message: `rule_verdicts= on '${n.id}' needs a verdict lane: a pr-review sweep (select="sweep") with post="review" — the verdict is posted for the lane by a workflow step, which only such a lane has`,
          where: at,
        });
      } else if (!ruleVerdictPolicyOf(n, ir.nodes)) {
        diags.push({
          level: "error",
          code: "node.rule-verdicts-no-policy",
          message: gatePolicies.length
            ? `rule_verdicts= on '${n.id}': the graph's merge gates name different policies (${gatePolicies.join(", ")}), so which one decides is not clear`
            : `rule_verdicts= on '${n.id}': there is no merge policy to decide by — no merge-gate in the graph names one`,
          where: at,
          hint: `set policy="<the gate's policy file>" on '${n.id}'`,
        });
      } else if (n.files.policy && gatePolicies.length && !gatePolicies.includes(n.files.policy)) {
        // The lane would escalate by one rule book while the gate enforces another.
        diags.push({
          level: "error",
          code: "node.rule-verdicts-policy-mismatch",
          message: `rule_verdicts= on '${n.id}' decides by policy="${n.files.policy}", which no merge gate enforces (${gatePolicies.join(", ")}) — a rule-decided verdict must restate a rule the gate applies`,
          where: at,
          hint: `drop policy= from '${n.id}' to use the gate's, or name the same file`,
        });
      }
    }
    if (n.attrs.explain_on !== undefined) {
      const at = { node: n.id, line: n.line };
      const target = typeof n.attrs.explain_on === "string" ? ir.nodes.find((m) => m.id === n.attrs.explain_on) : undefined;
      if (!isSweep(n) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.explain-on-unsupported",
          message: `explain_on= on '${n.id}' is not supported here — it is a select="sweep" lane's reasons for the heads it is not deciding yet`,
          where: at,
        });
      } else if (!target || target.type !== "merge-gate" || mergeSettingOf(target) === undefined || dispatchTargetKind(target) !== "pr") {
        diags.push({
          level: "error",
          code: "node.bad-explain-on",
          message: `explain_on= on '${n.id}' must name a single gate (a merge-gate with merge= and a schedule=), got ${JSON.stringify(n.attrs.explain_on)}`,
          where: at,
        });
      } else {
        const others = ir.nodes.filter((m) => m !== n && m.attrs.explain_on === n.attrs.explain_on && isSweep(m));
        if (others.length) {
          diags.push({
            level: "error",
            code: "node.duplicate-explain-on",
            message: `explain_on= on '${n.id}': '${target.id}' is already explained on by ${others.map((m) => `'${m.id}'`).join(", ")} — one sweep per gate, or their reasons would overwrite each other`,
            where: at,
          });
        }
      }
    }
    if (n.attrs.hold_on_review_requests !== undefined) {
      if (typeof n.attrs.hold_on_review_requests !== "boolean") {
        diags.push({
          level: "error",
          code: "node.bad-hold-on-review-requests",
          message: `hold_on_review_requests= on '${n.id}' must be true or false, got ${JSON.stringify(n.attrs.hold_on_review_requests)}`,
          where: { node: n.id, line: n.line },
        });
      } else if (!isSweep(n) || diamondMembers.has(n.id)) {
        diags.push({
          level: "error",
          code: "node.hold-on-review-requests-unsupported",
          message: `hold_on_review_requests= on '${n.id}' is not supported here — it is a select="sweep" lane's rule for which heads it picks`,
          where: { node: n.id, line: n.line },
        });
      }
    }
    if (n.type === "human-gate" && n.attrs.environment === undefined) {
      diags.push({
        level: "error",
        code: "node.human-gate-no-environment",
        message: `human-gate '${n.id}' must set environment=<name> (maps to a protected GitHub Environment)`,
        where: { node: n.id, line: n.line },
      });
    }
    if (n.attrs.mode !== undefined) {
      if (n.type !== "merge-gate") {
        diags.push({
          level: "error",
          code: "node.mode-unsupported",
          message: `mode= on '${n.id}' is not supported here — it selects a merge-gate's mode ("merge" or "evaluate")`,
          where: { node: n.id, line: n.line },
        });
      } else {
        try {
          parseMergeGateMode(n);
        } catch (e) {
          diags.push({
            level: "error",
            code: "node.bad-mode",
            message: (e as Error).message,
            where: { node: n.id, line: n.line },
            hint: `mode="evaluate" publishes the gate's result as a check run and never merges`,
          });
        }
      }
    }
    if (n.attrs.merge !== undefined) {
      if (n.type !== "merge-gate") {
        bad("node.merge-unsupported", `merge= on '${n.id}' is not supported here — it is the merge-gate's setting ("off" or "agent-only")`);
      } else {
        let setting: ReturnType<typeof parseMergeSetting>;
        try {
          setting = parseMergeSetting(n);
        } catch (e) {
          bad(
            "node.bad-merge",
            (e as Error).message,
            `merge="off" publishes the gate's result as a check and never merges; merge="agent-only" also merges the PRs the pipeline wrote`,
          );
        }
        if (n.attrs.mode !== undefined) {
          bad(
            "node.merge-and-mode",
            `'${n.id}' sets both merge= and mode= — merge= replaces mode=`,
            `drop mode=: mode="evaluate" is merge="off"`,
          );
        }
        // One scope for the whole pipeline: a gate that picked its own PRs could
        // judge a PR no lane reviewed, or ignore one a lane did.
        for (const attr of ["authors", "opt_in_label", "skip"] as const) {
          if (n.attrs[attr] !== undefined) {
            bad(
              "node.gate-scope-attr",
              `${attr}= on '${n.id}' does not apply to a gate with merge= — its scope is the rollout block in foundry.config.yaml`,
              "move it to rollout: { authors, opt_in_label, skip_label }",
            );
          }
        }
        if (setting === "agent-only" && !ir.config.identity?.bot_login) {
          bad(
            "node.merge-needs-bot-login",
            `merge="agent-only" on '${n.id}' merges the PRs the pipeline wrote, but identity.bot_login is unset — no PR could be attributed to it`,
            "set identity.bot_login in foundry.config.yaml to the login that opens the agent PRs",
          );
        }
      }
    } else if (n.type === "merge-gate" && n.attrs.mode === undefined) {
      // The original gate: it merges, by branch prefix, exactly as it always has.
      // Not a problem — but the choice is now worth writing down.
      diags.push({
        level: "info",
        code: "node.merge-implicit",
        message: `merge-gate '${n.id}' has no merge= — it merges every approved PR on a '${ir.config.repo.branch_prefix}' branch, as before`,
        where: { node: n.id, line: n.line },
        hint: `merge="agent-only" merges only PRs the pipeline wrote and publishes the result as a check; merge="off" publishes the check and never merges`,
      });
    }
    if (n.attrs.check_name !== undefined) {
      if (!publishesCheck(n)) {
        // An error, not a no-op warning: the name only exists for the check an
        // evaluate gate publishes, and a merge gate publishes none.
        diags.push({
          level: "error",
          code: "node.check-name-without-evaluate",
          message: `check_name= on '${n.id}' needs a merge-gate that publishes a check — one with merge= (or the older mode="evaluate")`,
          where: { node: n.id, line: n.line },
          hint: `add merge="off" or merge="agent-only" to the merge-gate, or drop check_name=`,
        });
      } else {
        try {
          parseEvaluateCheckName(n);
        } catch (e) {
          diags.push({
            level: "error",
            code: "node.bad-check-name",
            message: (e as Error).message,
            where: { node: n.id, line: n.line },
          });
        }
      }
    }
    if (n.type === "merge-gate" && !n.files.policy) {
      diags.push({
        level: "warning",
        code: "node.merge-gate-no-policy",
        message: `merge-gate '${n.id}' has no policy="..."; default merge policy will be used`,
        where: { node: n.id, line: n.line },
      });
    }
  }

  // File existence.
  if (deps.fileExists) {
    for (const n of ir.nodes) {
      for (const key of ["role", "policy", "prompt", "tools"] as const) {
        const rel = n.files[key];
        if (rel && !deps.fileExists(rel)) {
          diags.push({
            level: "error",
            code: "file.missing",
            message: `node '${n.id}' references ${key}="${rel}" which does not exist`,
            where: { node: n.id, line: n.line, file: rel },
          });
        }
      }
    }
  }

  // Role handoffs ↔ out-edges cross-check.
  if (deps.roles) {
    const outByNode = new Map<string, { node: HarnessNode; edge: HarnessEdge }[]>();
    for (const n of ir.nodes) outByNode.set(n.id, []);
    for (const e of ir.edges) {
      const to = byId.get(e.to);
      if (to) outByNode.get(e.from)?.push({ node: to, edge: e });
    }
    const nameOf = (n: HarnessNode) =>
      (deps.roles?.get(n.id)?.role ?? n.id).toLowerCase();

    for (const n of ir.nodes) {
      const spec = deps.roles.get(n.id);
      if (!spec?.handoffs) continue;
      const outTargets = outByNode.get(n.id) ?? [];
      const outNames = new Set(outTargets.flatMap((t) => [t.node.id.toLowerCase(), nameOf(t.node)]));
      const handoffNames = new Set(spec.handoffs.map((h) => String(h.to).toLowerCase()));

      for (const h of spec.handoffs) {
        if (!outNames.has(String(h.to).toLowerCase())) {
          diags.push({
            level: "warning",
            code: "role.handoff-no-edge",
            message: `role '${spec.role}' (node '${n.id}') declares a handoff to '${h.to}' but there is no matching out-edge`,
            where: { node: n.id },
            hint: "add the edge, or remove the handoff so the job description matches the graph",
          });
        }
      }
      for (const { node: t, edge } of outTargets) {
        // A CONDITIONAL edge to an exit (e.g. `fixer -> needs_human
        // [when="attempts>=3"]`) is a real handoff the role must document — it's
        // the escape hatch an operator reads the role to understand. A bare,
        // unconditional edge to an exit is just the lane's terminus; exempt.
        if (t.type === "exit" && !edge.when) continue;
        if (!handoffNames.has(t.id.toLowerCase()) && !handoffNames.has(nameOf(t))) {
          diags.push({
            level: "warning",
            code: "role.edge-no-handoff",
            message: `node '${n.id}' has an out-edge to '${t.id}' not declared as a handoff in role '${spec.role}'`,
            where: { node: n.id, edge: [n.id, t.id] },
            hint: "document the handoff in the role, or remove the edge",
          });
        }
      }
    }
  }

  // Unfilled <placeholders> in config compile into workflows GitHub rejects at
  // parse time (or that reference nonexistent secrets/repos) — with exit 0.
  // Catch them here so a naive init+build cannot ship a broken factory.
  const scanPlaceholders = (v: unknown, path: string): void => {
    if (typeof v === "string") {
      const m = v.match(/<[A-Za-z][^<>]{0,80}>/);
      if (m) {
        diags.push({
          level: "error",
          code: "config.placeholder",
          message: `config value ${path} still contains the placeholder ${m[0]} — fill it in foundry.config.yaml`,
          hint: "generated workflows would be broken until every <placeholder> is replaced",
        });
      }
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => scanPlaceholders(x, `${path}[${i}]`));
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) scanPlaceholders(x, path ? `${path}.${k}` : k);
    }
  };
  scanPlaceholders(ir.config, "");

  if (ir.config.runtime?.runs_on !== undefined) {
    try {
      parseRunner(ir.config.runtime.runs_on, "runtime.runs_on");
    } catch (e) {
      diags.push({
        level: "error",
        code: "config.bad-runs-on",
        message: (e as Error).message,
        hint: "one runner label; a node's runs_on= overrides it for that lane",
      });
    }
  }

  // Pinned to the old floating tag. It still resolves — to 0.1.2 — so nothing
  // fails loudly: the workflows simply run actions months older than they expect.
  if ((ir.config.runtime?.mode ?? "pinned") === "pinned" && ir.config.runtime?.ref === STALE_DEFAULT_REF) {
    diags.push({
      level: "warning",
      code: "runtime.stale-ref",
      message: `runtime.ref is '${STALE_DEFAULT_REF}', a tag that has not moved since 0.1.2 — the generated workflows would call actions far older than this compiler (${releaseTag()})`,
      hint: `delete runtime.ref to pin the actions to this compiler's own release (${releaseTag()}), or name an exact tag or commit`,
    });
  }

  // Vendored runtime: the generated `uses: ./.github/actions/<n>` refs (and the
  // consumer-owned ./.github/agent-setup shim) must actually exist in the repo.
  if (deps.fileExists && (ir.config.runtime?.mode ?? "pinned") === "vendored") {
    const needed = new Set<string>();
    let hasAgent = false;
    for (const n of ir.nodes) {
      if (AGENT.has(n.type)) { hasAgent = true; needed.add("run-agent"); }
      if (AGENT.has(n.type) && n.type !== "scheduled-agent") needed.add("agent-context");
      // scheduled lanes push to the base branch through the same strip-and-push
      // composite the producer uses.
      if (n.type === "producer" || n.type === "scheduled-agent") needed.add("agent-fallback");
      if (n.type === "merge-gate" || ruleVerdictsOf(n, ir.nodes) || (carriesVerdicts(n, ir.config) && ruleVerdictPolicyOf(n, ir.nodes))) needed.add("merge-gate");
      if (hybrid && hasSkipGuard(n, ir.config)) needed.add("pr-scope");
      if (n.type === "pr-review" && n.attrs.gates !== undefined) needed.add("wait-for-checks");
    }
    for (const a of needed) {
      if (!deps.fileExists(`actions/${a}/action.yml`)) {
        diags.push({
          level: "warning",
          code: "runtime.action-not-vendored",
          message: `runtime.mode is 'vendored' but .github/actions/${a}/ is missing`,
          hint: "run `gp-foundry vendor` to copy the runtime actions into the repo",
        });
      }
    }
    if (hasAgent && !deps.fileExists("agent-setup/action.yml")) {
      diags.push({
        level: "warning",
        code: "runtime.agent-setup-missing",
        message: "generated agent jobs use ./.github/agent-setup, which does not exist",
        hint: "run `gp-foundry vendor` (or `gp-foundry init`) to scaffold the agent-setup shim",
      });
    }
  }

  // parallel/fan_in: v1 supports CLEAN DIAMONDS ONLY — one entry edge into the
  // parallel, ≥2 bare edges to agent legs, every leg exactly one-in-one-out into a
  // single fan_in. A well-formed diamond compiles to one workflow (legs + a
  // `needs:`-joined fan_in job); anything else is an error, not a silent no-op.
  {
    const { byFanin, memberIds } = detectDiamonds(ir);
    for (const n of ir.nodes) {
      if (n.type === "parallel" && !memberIds.has(n.id)) {
        diags.push({
          level: "error",
          code: "diamond.malformed",
          message: `parallel '${n.id}' is not part of a clean diamond (need: exactly one in-edge carrying on=, ≥2 bare out-edges to agent legs that each flow into one fan_in)`,
          where: { node: n.id, line: n.line },
          hint: "see reference/node-types.md — v1 supports clean parallel→legs→fan_in diamonds only",
        });
      }
      if (n.type === "fan_in") {
        const d = byFanin.get(n.id);
        if (!d) {
          diags.push({
            level: "error",
            code: "diamond.malformed",
            message: `fan_in '${n.id}' is not the join of a clean diamond (need ≥2 legs, each with exactly one in-edge from a shared parallel and one out-edge into this fan_in)`,
            where: { node: n.id, line: n.line },
            hint: "see reference/node-types.md — v1 supports clean parallel→legs→fan_in diamonds only",
          });
        } else {
          if (!n.files.role && n.attrs.on_complete_label === undefined) {
            diags.push({
              level: "error",
              code: "diamond.unobservable-join",
              message: `fan_in '${n.id}' has neither a role nor on_complete_label — its completion would be unobservable`,
              where: { node: n.id, line: n.line },
              hint: 'give it a role="..." (synthesize the lanes) and/or on_complete_label=<label> to cascade the next stage',
            });
          }
          // The verdict-bypass trap: a pr-review-typed LANE that posts a
          // '**Verdict:**' review would trigger the merge gate / verdict guards
          // directly, bypassing the join entirely.
          const prLegs = d.legIds.filter((id) => byId.get(id)?.type === "pr-review");
          if (prLegs.length) {
            diags.push({
              level: "warning",
              code: "diamond.lane-verdict-risk",
              message: `fan_in '${n.id}' lanes [${prLegs.join(", ")}] are pr-review typed — if a lane role posts a '**Verdict:**' review, the merge gate acts on ONE lane's opinion and the join is bypassed`,
              where: { node: n.id },
              hint: "lane roles must post ANALYSES (plain comments); only the fan_in role posts the verdict",
            });
          }
        }
      }
    }
  }

  // Auth: github-token cannot trigger downstream workflows, so event-cascade
  // edges (a PR/push produced by one agent that should fire the next) won't run.
  if (resolveAuth(ir.config).mode === "github-token") {
    const cascades = ir.edges.filter(
      (e) =>
        /^(pull_request\.opened|pull_request\.synchronize|push)/.test(e.on ?? "") ||
        // label= / verdict= guards synthesize issues.labeled / pull_request_review
        // triggers — those events are ALSO suppressed for GITHUB_TOKEN-made writes.
        /^(label=|verdict=)/.test(e.when ?? ""),
    );
    if (cascades.length) {
      diags.push({
        // Explicitly configured github-token with chained stages ships a factory
        // that green-stalls after the first stage: ERROR. When auth is merely
        // absent (mode defaulted), warn — the user hasn't made a choice yet.
        level: ir.config.auth?.mode === "github-token" ? "error" : "warning",
        code: "auth.github-token-no-cascade",
        message:
          "auth mode 'github-token': commits/PRs made with GITHUB_TOKEN do not trigger other workflows, so " +
          `${cascades.length} event-cascade edge(s) (pull_request.opened/synchronize/push) will not fire and the harness will stall`,
        hint: "use auth.mode 'app' or 'pat' (a fine-grained PAT secret), or drive those stages via explicit dispatch",
      });
    }
  }

  // A verdict edge compiles to `contains(review.body, '**Verdict:** …')`. That
  // marker is a string any user can put in a review, so the guard also checks the
  // reviewing actor — which needs a login to compare against.
  if (!ir.config.identity?.bot_login && ir.edges.some((e) => /^verdict=/.test(e.when ?? ""))) {
    diags.push({
      level: "warning",
      code: "auth.no-bot-login",
      message:
        "identity.bot_login is unset, so verdict-triggered workflows (fixer, human-gate) guard only on the verdict marker — any user who can review the PR can fire them",
      hint: "set identity.bot_login in foundry.config.yaml to the login that posts the reviews",
    });
  }

  // At least one entry.
  const hasEntry = ir.nodes.some(
    (n) => n.type === "start" || n.attrs.schedule !== undefined || n.type === "merge-gate",
  );
  if (!hasEntry) {
    diags.push({
      level: "warning",
      code: "graph.no-entry",
      message: "harness has no entry node (a start node or a scheduled node) — nothing will trigger it",
    });
  }

  return diags;
}
