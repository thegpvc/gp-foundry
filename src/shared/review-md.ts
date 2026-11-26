/**
 * Resolve a repository's `REVIEW.md` the way Claude Code Review reads it: the root
 * file, with each line that is only `@<file>` replaced by that file. A reviewer
 * lane can then take the result as repo-specific review guidance.
 *
 * Follows the documented limits, so what gp-foundry's reviewer sees is what
 * Code Review would see: at most 8 included files, 8 skill lines, 30,000 bytes
 * per skill, 150,000 bytes in all, and a root file with more than 64 Markdown
 * links is skipped whole. Subdirectory REVIEW.md files are not read here.
 */

export interface ReviewMd {
  /** The resolved instructions; empty when there is no REVIEW.md or it was skipped. */
  text: string;
  /** Files that went into it, root first. */
  sources: string[];
  /** Why something was left out. */
  warnings: string[];
}

const MAX_INCLUDES = 8;
const MAX_SKILLS = 8;
const MAX_SKILL_BYTES = 30_000;
const MAX_TOTAL_BYTES = 150_000;
const MAX_LINKS = 64;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** Markdown links that count towards the limit: not images, and not http(s), mailto or in-page anchors. */
function countedLinks(text: string): number {
  return [...text.matchAll(/(!\[[^\]]*)?\]\(([^)\s]+)[^)]*\)/g)].filter((m) => !m[1] && !/^(https?:|mailto:|#)/i.test(m[2]!)).length;
}

/** A skill file's body, without a leading BOM or its frontmatter. */
function stripFrontmatter(text: string): string {
  return text.replace(/^﻿/, "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

/**
 * @param read returns a repo-relative file's text, or undefined when it does not
 *   exist; it throws when the file is there but must not be read, and the
 *   message becomes a warning. The caller decides which ref that is: Ship reads
 *   the base or default branch, never the PR's own copy, and so should a caller here.
 */
export function resolveReviewMd(read: (path: string) => string | undefined): ReviewMd {
  const warnings: string[] = [];
  /** null: there, but refused (warned). undefined: no such file. */
  const tryRead = (path: string): string | null | undefined => {
    try {
      return read(path);
    } catch (e) {
      warnings.push((e as Error).message);
      return null;
    }
  };
  const root = tryRead("REVIEW.md");
  if (root == null) return { text: "", sources: [], warnings };
  if (countedLinks(root) > MAX_LINKS) {
    return { text: "", sources: [], warnings: [`REVIEW.md has more than ${MAX_LINKS} links: skipped, as Code Review skips it`] };
  }
  const sources = ["REVIEW.md"];
  const seen = new Set(sources);
  let skills = 0;
  let includes = 0;
  const out = root.split(/\r?\n/).map((line) => {
    const m = /^@(\S+)$/.exec(line.trim());
    if (!m) return line;
    const path = m[1]!;
    const skill = /^\.claude\/skills\/[^/\s]+\/SKILL\.md$/.test(path);
    if (!skill && path.includes("/")) {
      warnings.push(`@${path}: an included file must sit beside REVIEW.md at the root`);
      return line;
    }
    if (seen.has(path)) return "";
    const body = tryRead(path);
    if (body === null) return "";
    if (body === undefined) {
      // Not an include after all (`@Override`, `@team-lead`): the line stays as written.
      if (skill || path.endsWith(".md")) warnings.push(`@${path}: no such file`);
      return line;
    }
    if ((skill ? skills : includes) >= (skill ? MAX_SKILLS : MAX_INCLUDES)) {
      warnings.push(`@${path}: over the limit of ${skill ? MAX_SKILLS + " skill lines" : MAX_INCLUDES + " included files"}`);
      return "";
    }
    if (skill) skills++;
    else includes++;
    const text = skill ? stripFrontmatter(body) : body;
    if (skill && bytes(text) > MAX_SKILL_BYTES) {
      warnings.push(`@${path}: over ${MAX_SKILL_BYTES} bytes`);
      return "";
    }
    seen.add(path);
    sources.push(path);
    return text.trim();
  });
  const text = out.join("\n").trim();
  if (bytes(text) > MAX_TOTAL_BYTES) {
    return { text: "", sources: [], warnings: [...warnings, `REVIEW.md and its included files are over ${MAX_TOTAL_BYTES} bytes together: skipped`] };
  }
  return { text, sources, warnings };
}
