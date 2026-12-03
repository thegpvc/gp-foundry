/**
 * Embedded copy of schema/config.schema.json so the bundled action needs no
 * filesystem access at runtime. Keep in sync with schema/config.schema.json
 * (it is the canonical source; this is generated from it).
 */
export const CONFIG_SCHEMA = {
  "$schema": "http://json-schema.org/draft-07/schema#",
  "$id": "https://gp-foundry/schema/config.schema.json",
  "title": "FoundryConfig",
  "description": "Consumer-repo global config (foundry.config.yaml). Mirrors src/ir/types.ts FoundryConfig, extended with an optional `personas` map keyed by node/role for per-persona overrides.",
  "type": "object",
  "required": ["name", "identity", "agent", "repo", "labels"],
  "additionalProperties": true,
  "properties": {
    "name": {
      "type": "string",
      "minLength": 1,
      "description": "Human-readable name of the harness/agent fleet."
    },
    "identity": {
      "type": "object",
      "additionalProperties": false,
      "description": "How the agent authenticates and signs commits. Generalized: no hardcoded bot login or app-secret names.",
      "properties": {
        "app_id_secret": {
          "type": "string",
          "description": "Name of the Actions secret holding the GitHub App id."
        },
        "app_key_secret": {
          "type": "string",
          "description": "Name of the Actions secret holding the GitHub App private key."
        },
        "bot_login": {
          "type": "string",
          "description": "The bot login used for commits/PRs, e.g. \"my-agent[bot]\"."
        },
        "git_name": { "type": "string" },
        "git_email": { "type": "string", "format": "email" }
      }
    },
    "agent": {
      "type": "object",
      "required": ["cli", "model"],
      "additionalProperties": false,
      "description": "The coding-agent CLI + default model.",
      "properties": {
        "cli": {
          "type": "string",
          "minLength": 1,
          "description": "The agent CLI binary, e.g. \"claude\"."
        },
        "model": {
          "type": "string",
          "minLength": 1,
          "description": "Default model id, e.g. \"claude-opus-4-8\"."
        },
        "oauth_token_secret": {
          "type": "string",
          "description": "Name of the Actions secret holding the agent OAuth token."
        },
        "api_key_secret": {
          "type": "string",
          "description": "Name of the Actions secret holding an Anthropic API key. When set, agents authenticate with it INSTEAD of the OAuth token: usage-billed and not bound to one person's subscription seat."
        },
        "allowed_tools": {
          "$ref": "#/$defs/allowedTools",
          "description": "Default allowed-tools list for the agent CLI."
        }
      }
    },
    "repo": {
      "type": "object",
      "required": ["base_branch", "branch_prefix"],
      "additionalProperties": false,
      "properties": {
        "base_branch": { "type": "string", "minLength": 1 },
        "branch_prefix": { "type": "string", "minLength": 1 },
        "authors": {
          "type": "array",
          "minItems": 1,
          "items": { "type": "string", "minLength": 1 },
          "description": "Only pull requests opened by these GitHub logins reach the PR lanes (pr-review, pr-fix, PR-context analysts, review panels, sweeps). Case-insensitive. A node's own authors= attribute overrides it for that lane."
        }
      }
    },
    "rollout": {
      "type": "object",
      "additionalProperties": false,
      "description": "The rollout dial: which human PRs the pipeline looks at while it is brought to a repo gradually. Leave the block out and every PR is in scope. PRs the harness bot opened are always in scope; drafts and other bots' PRs never are (a bot is reviewed only if named in authors, bot_authors or agent_authors).",
      "properties": {
        "authors": {
          "type": "array",
          "items": { "type": "string", "minLength": 1 },
          "description": "GitHub logins whose PRs are in scope. Case-insensitive."
        },
        "bot_authors": {
          "type": "array",
          "items": { "type": "string", "pattern": "\\[[Bb][Oo][Tt]\\]$" },
          "description": "Bot logins (e.g. dependabot[bot]) whose PRs are in scope as well as whatever admits people; naming them does not make the rollout an allowlist. A lane acts on such a PR only while every commit on it is the bot's, committed and signed by GitHub. Event-driven reading lanes review them from a scheduled bot pass, with the same role as any PR. A gate merges them only when its merge_bots= names the bot. Case-insensitive."
        },
        "agent_authors": {
          "type": "array",
          "items": { "type": "string", "pattern": "\\[[Bb][Oo][Tt]\\]$" },
          "description": "Bot logins (e.g. a hosted coding agent's some-agent[bot]) whose PRs are reviewed and judged like a person's, as well as whatever admits people; naming them does not make the rollout an allowlist. No commit is checked: event-driven lanes run on the PR's own events, there is no bot pass and no dependabot lane, and a person merges it (merge_bots= may not name one). A login may not also be in authors or bot_authors, and dependabot[bot] belongs in bot_authors. Case-insensitive."
        },
        "opt_in_label": {
          "type": "string",
          "minLength": 1,
          "description": "A PR carrying this label is in scope, whoever opened it. A key of `labels`, or a literal label name."
        },
        "skip_label": {
          "type": "string",
          "minLength": 1,
          "description": "A PR carrying this label is never in scope. A key of `labels`, or a literal label name."
        }
      }
    },
    "labels": {
      "type": "object",
      "description": "semantic role -> repo label (the drift-killer).",
      "additionalProperties": { "type": "string" }
    },
    "markers": {
      "type": "object",
      "description": "parseable markers shared by prompts + guards + enforcers.",
      "additionalProperties": { "type": "string" }
    },
    "size": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "warn_additions": { "type": "integer", "minimum": 0 },
        "hard_additions": { "type": "integer", "minimum": 0 },
        "exclude_globs": { "type": "array", "items": { "type": "string" } }
      }
    },
    "runtime": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "mode": { "type": "string", "enum": ["pinned", "vendored"] },
        "ref": {
          "type": "string",
          "description": "Pinned mode: the git ref the runtime actions are referenced at. Omit it and the compiler uses its own release tag (v<version>), so the workflows and the actions they call always come from the same release. Name an exact tag or a commit to hold them elsewhere. Do not use v1: that tag has not moved since 0.1.2."
        },
        "owner_repo": { "type": "string" },
        "runs_on": {
          "type": "string",
          "minLength": 1,
          "description": "The runner label every generated job uses. Default ubuntu-latest. A node's runs_on= attribute overrides it for that node's jobs."
        }
      }
    },
    "personas": {
      "type": "object",
      "description": "Per-node/per-role overrides, keyed by the node/persona key passed as the `node` input. Any field here shadows the top-level default when that persona is resolved.",
      "additionalProperties": { "$ref": "#/$defs/persona" }
    }
  },
  "$defs": {
    "allowedTools": {
      "oneOf": [
        { "type": "string" },
        { "type": "array", "items": { "type": "string" } }
      ]
    },
    "persona": {
      "type": "object",
      "additionalProperties": true,
      "description": "Overrides for one persona/role. Every field is optional; unspecified fields fall back to the top-level config.",
      "properties": {
        "model": { "type": "string", "minLength": 1 },
        "cli": { "type": "string", "minLength": 1 },
        "allowed_tools": { "$ref": "#/$defs/allowedTools" },
        "labels": {
          "type": "object",
          "additionalProperties": { "type": "string" }
        },
        "identity": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "app_id_secret": { "type": "string" },
            "app_key_secret": { "type": "string" },
            "bot_login": { "type": "string" },
            "git_name": { "type": "string" },
            "git_email": { "type": "string", "format": "email" }
          }
        }
      }
    }
  }
} as const;
