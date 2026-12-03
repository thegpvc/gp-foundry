/**
 * The scope rule (which PRs the pipeline looks at) and the agent-written test
 * (which of them a writing lane may act on). One implementation, shared by the
 * guard, the sweep and the gate — see src/shared/scope.ts.
 */
import { describe, it, expect } from "vitest";
import { inScope, isAgentWritten, isBotWritten, parseRollout, type Rollout, type ScopePr } from "../src/shared/scope.js";
import { parseDot } from "../src/parser/parse.js";
import { loadConfig } from "../src/config/load.js";
import { validate } from "../src/validate/validate.js";
import type { FoundryConfig, Harness } from "../src/ir/types.js";

const BOT = "agent-bot[bot]";
const human = (login: string, over: Partial<ScopePr> = {}): ScopePr => ({ authorLogin: login, authorType: "User", draft: false, labels: [], ...over });
const bot = (login: string, over: Partial<ScopePr> = {}): ScopePr => ({ authorLogin: login, authorType: "Bot", draft: false, labels: [], ...over });

describe("parseRollout", () => {
  it("no block means no dial", () => {
    expect(parseRollout(undefined)).toBeUndefined();
    expect(parseRollout(null)).toBeUndefined();
  });

  it("lower-cases and de-duplicates authors, and resolves labels through config.labels", () => {
    expect(
      parseRollout(
        { authors: ["Alice", "alice", "dependabot[bot]"], opt_in_label: "agent_review", skip_label: "no-agent-review" },
        { agent_review: "bot:review" },
      ),
    ).toEqual({ authors: ["alice", "dependabot[bot]"], optInLabel: "bot:review", skipLabel: "no-agent-review" });
  });

  it("keeps an empty author list distinct from no list", () => {
    expect(parseRollout({ authors: [], opt_in_label: "x" })).toEqual({ authors: [], optInLabel: "x" });
    expect(parseRollout({})).toEqual({});
  });

  it.each([
    ["a list instead of a mapping", ["alice"]],
    ["authors that is not a list", { authors: "alice" }],
    ["something that is not a login", { authors: ["alice", "not a login"] }],
    ["a login carrying an expression", { authors: ["a' || true || '"] }],
    ["an empty label", { opt_in_label: "  " }],
    ["a multi-line label", { skip_label: "a\nb" }],
    ["an unknown key", { author: ["alice"] }],
    ["one label used for both", { opt_in_label: "x", skip_label: "x" }],
  ])("rejects %s", (_name, raw) => {
    expect(() => parseRollout(raw)).toThrow();
  });

  it("is reported by validate as a build error", () => {
    const g = parseDot(`digraph t { start [type=start] }`);
    const config = { ...loadConfig(undefined), rollout: { author: ["alice"] } } as unknown as FoundryConfig;
    const ir: Harness = { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
    const d = validate(ir).find((x) => x.code === "config.bad-rollout");
    expect(d?.level).toBe("error");
    expect(d?.message).toContain("unknown key 'author'");
    const ok = { ...ir, config: { ...config, rollout: { authors: ["alice"] } } as FoundryConfig };
    expect(validate(ok).some((x) => x.code === "config.bad-rollout")).toBe(false);
  });
});

describe("inScope: which PRs the pipeline looks at", () => {
  const rollout: Rollout = { authors: ["alice", "renovate[bot]"], optInLabel: "agent-review", skipLabel: "no-agent-review" };
  /** `null` = no rollout block at all (an explicit `undefined` would pick up the default). */
  const decide = (pr: ScopePr, r: Rollout | null = rollout) => inScope(pr, r ?? undefined, BOT);

  it("with no rollout block, every human PR is in scope", () => {
    expect(decide(human("anyone"), null)).toMatchObject({ inScope: true, reason: "no-rollout" });
  });

  it("a listed author is in, whatever the case of the login", () => {
    expect(decide(human("Alice"))).toMatchObject({ inScope: true, reason: "author" });
    expect(decide(human("bob"))).toMatchObject({ inScope: false, reason: "not-in-rollout" });
  });

  it("the opt-in label admits anyone", () => {
    expect(decide(human("bob", { labels: ["bug", "agent-review"] }))).toMatchObject({ inScope: true, reason: "opt-in-label" });
  });

  it("an empty author list admits nobody by name, but the label still works", () => {
    const r: Rollout = { authors: [], optInLabel: "agent-review" };
    expect(decide(human("alice"), r).inScope).toBe(false);
    expect(decide(human("alice", { labels: ["agent-review"] }), r).inScope).toBe(true);
  });

  it("a block with only a skip label means everyone else: the end of a rollout", () => {
    // Nothing left to admit by, only the off switch. It must not read as "nobody".
    const r: Rollout = { skipLabel: "no-agent-review" };
    expect(decide(human("bob"), r)).toMatchObject({ inScope: true, reason: "no-rollout" });
    expect(decide(human("bob", { labels: ["no-agent-review"] }), r)).toMatchObject({ inScope: false, reason: "skip-label" });
    expect(decide(human("bob"), {})).toMatchObject({ inScope: true, reason: "no-rollout" });
  });

  describe("drafts", () => {
    it("are never in scope — listed author, opt-in label, the pipeline's own, or no dial at all", () => {
      expect(decide(human("alice", { draft: true })).reason).toBe("draft");
      expect(decide(human("bob", { draft: true, labels: ["agent-review"] })).reason).toBe("draft");
      expect(decide(bot(BOT, { draft: true })).reason).toBe("draft");
      expect(decide(human("anyone", { draft: true }), null).reason).toBe("draft");
    });
  });

  describe("the skip label", () => {
    it("outranks everything a person might otherwise be in scope for", () => {
      expect(decide(human("alice", { labels: ["no-agent-review"] })).reason).toBe("skip-label");
      expect(decide(human("bob", { labels: ["agent-review", "no-agent-review"] })).reason).toBe("skip-label");
    });

    it("is the off switch for the pipeline's own PRs too", () => {
      expect(decide(bot(BOT, { labels: ["no-agent-review"] }))).toMatchObject({ inScope: false, reason: "skip-label" });
    });
  });

  describe("PRs the pipeline opened", () => {
    it("are always in scope, whatever the dial says", () => {
      expect(decide(bot(BOT))).toMatchObject({ inScope: true, reason: "harness-bot" });
      expect(decide(bot(BOT), { authors: [] }).inScope).toBe(true);
      expect(decide(bot(BOT), null).inScope).toBe(true);
      // The bot posting under a PAT is an ordinary user account.
      expect(inScope(human("agent-user"), { authors: [] }, "Agent-User").inScope).toBe(true);
    });
  });

  describe("other bots", () => {
    it("are out unless named in authors — even with no dial at all", () => {
      expect(decide(bot("dependabot[bot]"))).toMatchObject({ inScope: false, reason: "other-bot" });
      expect(decide(bot("dependabot[bot]"), null).inScope).toBe(false);
      expect(decide(bot("renovate[bot]"))).toMatchObject({ inScope: true, reason: "author" });
    });

    it("are recognized by type or by the [bot] suffix", () => {
      expect(decide({ authorLogin: "some-app[bot]", authorType: "User", labels: [] }).reason).toBe("other-bot");
      expect(decide({ authorLogin: "machine-account", authorType: "Bot", labels: [] }).reason).toBe("other-bot");
    });

    it("the opt-in label does not admit a bot that is not named", () => {
      expect(decide(bot("dependabot[bot]", { labels: ["agent-review"] })).inScope).toBe(false);
    });
  });

  it("every decision explains itself in one line", () => {
    for (const pr of [human("alice"), human("bob"), bot("dependabot[bot]"), bot(BOT), human("x", { draft: true })]) {
      const d = decide(pr);
      expect(d.detail.length).toBeGreaterThan(10);
      expect(d.detail).not.toContain("\n");
    }
  });
});

describe("isAgentWritten: may a writing lane act on this PR", () => {
  const byBot = { authorLogin: BOT };
  const commit = (authorLogin: string | null) => ({ authorLogin });

  it("yes when the bot opened it and wrote every commit", () => {
    expect(isAgentWritten(byBot, [commit(BOT), commit("Agent-Bot[bot]")], BOT).agentWritten).toBe(true);
  });

  it("no when a person opened it, even if the bot wrote the commits", () => {
    const r = isAgentWritten({ authorLogin: "alice" }, [commit(BOT)], BOT);
    expect(r.agentWritten).toBe(false);
    expect(r.detail).toContain("alice");
  });

  it("no as soon as one commit is someone else's", () => {
    const r = isAgentWritten(byBot, [commit(BOT), commit("alice"), commit(BOT)], BOT);
    expect(r.agentWritten).toBe(false);
    expect(r.detail).toContain("alice");
  });

  it("no for a commit GitHub cannot attribute to any account", () => {
    expect(isAgentWritten(byBot, [commit(BOT), commit(null)], BOT).agentWritten).toBe(false);
  });

  it("fails closed when it cannot know", () => {
    expect(isAgentWritten(byBot, undefined, BOT).agentWritten).toBe(false);
    expect(isAgentWritten(byBot, [], BOT).agentWritten).toBe(false);
    expect(isAgentWritten(byBot, [commit(BOT)], undefined).agentWritten).toBe(false);
    expect(isAgentWritten(byBot, [commit(BOT)], "").agentWritten).toBe(false);
  });
});

// rollout.bot_authors (#55): named bots beside every person, without an allowlist.
describe("rollout.bot_authors", () => {
  const DEP = "dependabot[bot]";

  describe("parseRollout", () => {
    it("reads bot logins, lower-cased and de-duplicated", () => {
      expect(parseRollout({ skip_label: "no-agent-review", bot_authors: ["Dependabot[bot]", "dependabot[bot]"] })).toEqual({
        skipLabel: "no-agent-review",
        botAuthors: [DEP],
      });
    });

    it("an empty list is left out, so it compiles as no key at all", () => {
      expect(parseRollout({ bot_authors: [] })).toEqual({});
    });

    it.each([
      ["a person's login", { bot_authors: ["alice"] }],
      ["something that is not a login", { bot_authors: ["dependabot[bot] x"] }],
      ["a login carrying an expression", { bot_authors: ["a' || true || '[bot]"] }],
      ["a list in neither form", { bot_authors: "dependabot[bot]" }],
      ["a login in both lists", { authors: ["dependabot[bot]"], bot_authors: ["dependabot[bot]"] }],
    ])("rejects %s", (_name, raw) => {
      expect(() => parseRollout(raw)).toThrow();
    });
  });

  describe("inScope — the regression cases", () => {
    const rollout: Rollout = { skipLabel: "no-agent-review", botAuthors: [DEP] };
    const decide = (pr: ScopePr, r: Rollout = rollout) => inScope(pr, r, BOT);

    it("skip_label + bot_authors: a person's PR is in scope, as without bot_authors", () => {
      expect(decide(human("bob"))).toMatchObject({ inScope: true, reason: "no-rollout" });
    });

    it("the listed bot's PR is in scope (bot-author)", () => {
      expect(decide(bot(DEP))).toMatchObject({ inScope: true, reason: "bot-author" });
      expect(decide(bot("Dependabot[bot]")).reason).toBe("bot-author");
    });

    it("another bot's PR is out (other-bot)", () => {
      expect(decide(bot("renovate[bot]"))).toMatchObject({ inScope: false, reason: "other-bot" });
    });

    it("the skip label and drafts still win over bot_authors", () => {
      expect(decide(bot(DEP, { labels: ["no-agent-review"] })).reason).toBe("skip-label");
      expect(decide(bot(DEP, { draft: true })).reason).toBe("draft");
    });

    it("with authors too: people only by authors or the opt-in label; the listed bot still admitted", () => {
      const r: Rollout = { authors: ["alice"], optInLabel: "agent-review", botAuthors: [DEP] };
      expect(decide(human("alice"), r).reason).toBe("author");
      expect(decide(human("bob"), r)).toMatchObject({ inScope: false, reason: "not-in-rollout" });
      expect(decide(human("bob", { labels: ["agent-review"] }), r).reason).toBe("opt-in-label");
      expect(decide(bot(DEP), r).reason).toBe("bot-author");
      expect(decide(bot("renovate[bot]"), r).reason).toBe("other-bot");
    });

    it("matches the exact login: a person is not a bot author for having one in the name", () => {
      expect(decide(human("dependabot"))).toMatchObject({ reason: "no-rollout" });
      expect(decide(human("bob"), { authors: [], botAuthors: [DEP] })).toMatchObject({ inScope: false, reason: "not-in-rollout" });
    });
  });

  describe("isBotWritten", () => {
    const r: Rollout = { botAuthors: [DEP] };
    // A commit GitHub made for the bot: authored by it, committed by web-flow, signature verified.
    const signed = (login: string) => ({ authorLogin: login, verified: true, committerLogin: "web-flow" });

    it("only while every commit on the head is the bot's, made and signed by GitHub", () => {
      expect(isBotWritten({ authorLogin: DEP }, [signed(DEP), signed(DEP)], r).botWritten).toBe(true);
      const pushed = isBotWritten({ authorLogin: DEP }, [signed(DEP), { authorLogin: "mallory" }], r);
      expect(pushed).toMatchObject({ botWritten: false });
      expect(pushed.detail).toContain("mallory");
    });

    it("a forged author email is not enough: the commit must be GitHub's, and verified", () => {
      // Anyone who can push may write the bot's noreply address as the author.
      expect(isBotWritten({ authorLogin: DEP }, [signed(DEP), { authorLogin: DEP, verified: true, committerLogin: "mallory" }], r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: DEP }, [signed(DEP), { authorLogin: DEP, verified: false, committerLogin: "web-flow" }], r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: DEP }, [{ authorLogin: DEP }], r).botWritten).toBe(false);
    });

    it("fails closed: unreadable, empty, unattributed, or a list at the API's cap", () => {
      expect(isBotWritten({ authorLogin: DEP }, undefined, r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: DEP }, [], r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: DEP }, [signed(DEP), { authorLogin: null }], r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: DEP }, Array.from({ length: 250 }, () => signed(DEP)), r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: DEP }, Array.from({ length: 249 }, () => signed(DEP)), r).botWritten).toBe(true);
    });

    it("never for an author bot_authors does not name, whoever wrote the commits", () => {
      expect(isBotWritten({ authorLogin: "renovate[bot]" }, [signed("renovate[bot]")], r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: "mallory" }, [signed(DEP)], r).botWritten).toBe(false);
      expect(isBotWritten({ authorLogin: DEP }, [signed(DEP)], undefined).botWritten).toBe(false);
    });
  });

  it("isAgentWritten: a commit list at the API's cap answers no", () => {
    expect(isAgentWritten({ authorLogin: BOT }, Array.from({ length: 250 }, () => ({ authorLogin: BOT })), BOT).agentWritten).toBe(false);
    expect(isAgentWritten({ authorLogin: BOT }, Array.from({ length: 249 }, () => ({ authorLogin: BOT })), BOT).agentWritten).toBe(true);
  });
});


// rollout.agent_authors (#69): a coding agent's PRs reviewed and approved like a person's.
describe("rollout.agent_authors", () => {
  const AGENT = "some-agent[bot]";

  describe("parseRollout", () => {
    it("reads bot logins, lower-cased and de-duplicated, beside the other keys", () => {
      expect(parseRollout({ skip_label: "no-agent-review", agent_authors: ["Some-Agent[bot]", AGENT], bot_authors: ["dependabot[bot]"] })).toEqual({
        skipLabel: "no-agent-review",
        botAuthors: ["dependabot[bot]"],
        agentAuthors: [AGENT],
      });
    });

    it("an empty list is left out, so it compiles as no key at all", () => {
      expect(parseRollout({ agent_authors: [] })).toEqual({});
    });

    it.each([
      ["a person's login", { agent_authors: ["alice"] }],
      ["a login carrying an expression", { agent_authors: ["a' || true || '[bot]"] }],
      ["a list in neither form", { agent_authors: AGENT }],
      ["a login in authors too", { authors: [AGENT], agent_authors: [AGENT] }],
      ["a login in bot_authors too", { bot_authors: [AGENT], agent_authors: [AGENT] }],
      ["dependabot, whose events carry no secrets", { agent_authors: ["Dependabot[bot]"] }],
    ])("rejects %s", (_name, raw) => {
      expect(() => parseRollout(raw)).toThrow();
    });
  });

  describe("inScope", () => {
    const decide = (pr: ScopePr, r: Rollout) => inScope(pr, r, BOT);

    it("is in scope beside people admitted by default — and does not turn the dial into an allowlist", () => {
      const r: Rollout = { skipLabel: "no-agent-review", agentAuthors: [AGENT] };
      expect(decide(bot(AGENT), r)).toMatchObject({ inScope: true, reason: "agent-author" });
      expect(decide(bot("Some-Agent[bot]"), r).reason).toBe("agent-author");
      expect(decide(human("bob"), r)).toMatchObject({ inScope: true, reason: "no-rollout" });
      expect(decide(bot("renovate[bot]"), r)).toMatchObject({ inScope: false, reason: "other-bot" });
    });

    it("is in scope beside people admitted by allowlist or opt-in label", () => {
      const r: Rollout = { authors: ["alice"], optInLabel: "agent-review", agentAuthors: [AGENT] };
      expect(decide(bot(AGENT), r).reason).toBe("agent-author");
      expect(decide(human("alice"), r).reason).toBe("author");
      expect(decide(human("bob"), r)).toMatchObject({ inScope: false, reason: "not-in-rollout" });
      expect(decide(human("bob", { labels: ["agent-review"] }), r).reason).toBe("opt-in-label");
      expect(decide(bot(AGENT), { authors: [], agentAuthors: [AGENT] }).reason).toBe("agent-author");
    });

    it("drafts and the skip label still win", () => {
      const r: Rollout = { skipLabel: "no-agent-review", agentAuthors: [AGENT] };
      expect(decide(bot(AGENT, { labels: ["no-agent-review"] }), r)).toMatchObject({ inScope: false, reason: "skip-label" });
      expect(decide(bot(AGENT, { draft: true }), r)).toMatchObject({ inScope: false, reason: "draft" });
    });

    it("is never a bot author: no bot-written path, whatever its commits", () => {
      const r: Rollout = { agentAuthors: [AGENT] };
      const signed = { authorLogin: AGENT, verified: true, committerLogin: "web-flow" };
      expect(isBotWritten({ authorLogin: AGENT }, [signed], r).botWritten).toBe(false);
    });
  });

  describe("validate", () => {
    const ir = (gateAttrs: string, rollout: object): Harness => {
      const g = parseDot(`digraph t {
        start [type=start]
        gate  [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *", merge="off"${gateAttrs ? ", " + gateAttrs : ""}]
        start -> gate
      }`);
      expect(g.errors).toEqual([]);
      const config = { ...loadConfig(undefined), identity: { bot_login: BOT }, rollout } as FoundryConfig;
      return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
    };
    const codes = (h: Harness) => validate(h).filter((d) => d.level === "error").map((d) => d.code);

    it("merge_bots= may not name an agent author", () => {
      expect(codes(ir(`merge_bots="${AGENT}"`, { agent_authors: [AGENT] }))).toContain("node.merge-bots-agent-author");
      expect(codes(ir(`merge_bots="${AGENT}"`, { agent_authors: [AGENT] }))).not.toContain("node.merge-bots-not-bot-author");
    });

    it("a login in two lists is a build error", () => {
      expect(codes(ir("", { bot_authors: [AGENT], agent_authors: [AGENT] }))).toContain("config.bad-rollout");
      expect(codes(ir("", { authors: [AGENT], agent_authors: [AGENT] }))).toContain("config.bad-rollout");
    });

    it("may not name the harness bot", () => {
      expect(codes(ir("", { agent_authors: [BOT] }))).toContain("config.agent-authors-names-harness");
    });

    it("a gate with no merge= (the original, merging by branch) is a build error beside agent_authors", () => {
      const legacy = (gate: string): Harness => {
        const g = parseDot(`digraph t {
          start [type=start]
          gate  [type=merge-gate, policy="agents/policy/merge.yaml", schedule="*/10 * * * *"${gate}]
          start -> gate
        }`);
        const config = { ...loadConfig(undefined), identity: { bot_login: BOT }, rollout: { agent_authors: [AGENT] } } as FoundryConfig;
        return { name: g.name, nodes: g.nodes, edges: g.edges, config, sourcePath: "t.dot" };
      };
      expect(codes(legacy(""))).toContain("node.agent-authors-merging-gate");
      expect(codes(legacy(', mode="merge"'))).toContain("node.agent-authors-merging-gate");
      expect(codes(legacy(', mode="evaluate", check_name="gp-foundry/approval"'))).not.toContain("node.agent-authors-merging-gate");
      expect(codes(ir("", { agent_authors: [AGENT] }))).not.toContain("node.agent-authors-merging-gate");
    });

    it("a plain agent_authors harness validates", () => {
      expect(codes(ir("", { agent_authors: [AGENT] }))).toEqual([]);
    });
  });
});
