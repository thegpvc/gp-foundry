/**
 * Resolve a repository's `REVIEW.md` the way Claude Code Review reads it: the root
 * file, with each line that is only `@<file>` replaced by that file, then the
 * `REVIEW.md` of every subdirectory the pull request changes a file under. A
 * reviewer lane can then take the result as repo-specific review guidance.
 *
 * Follows the documented limits, so what gp-foundry's reviewer sees is what
 * Code Review would see: at most 8 included files, 8 skill lines, 30,000 bytes
 * per skill, 150,000 bytes for the root file with its includes (a file that would
 * reach it is skipped whole), and a root file with more than 64 Markdown links is
 * skipped. Subdirectory files have 150,000 bytes of their own, take no `@`
 * includes, and are not read in or below test, example, generated or third-party
 * directories. One difference: Code Review reads includes and subdirectory files
 * only from a protected branch; branch protection is not looked at here.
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
 * Directory names Code Review reads no subdirectory `REVIEW.md` in or below:
 * tests, examples, generated code, third-party code. Whole name, any letter case.
 */
const SKIPPED_DIRS = new Set(
  (
    "test tests __tests__ testdata fixtures __fixtures__ golden corpus snapshots __snapshots__ " +
    "example examples sample samples demo demos generated " +
    "vendor third_party third-party thirdparty node_modules bower_components external extern deps godeps pods carthage site-packages contrib"
  ).split(" "),
);

/** The subdirectories whose `REVIEW.md` applies to these changed files, parents first. */
function reviewedDirs(changed: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of changed) {
    const parts = file.split("/").slice(0, -1);
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i] || parts[i] === "." || parts[i] === ".." || SKIPPED_DIRS.has(parts[i]!.toLowerCase())) break;
      dirs.add(parts.slice(0, i + 1).join("/"));
    }
  }
  return [...dirs].sort();
}

/**
 * @param read returns a repo-relative file's text, or undefined when it does not
 *   exist; it throws when the file is there but must not be read, and the
 *   message becomes a warning. The caller decides which ref that is: Ship reads
 *   the base or default branch, never the PR's own copy, and so should a caller here.
 * @param changed repo-relative paths the pull request changes; a subdirectory's
 *   `REVIEW.md` is read when one of them is under it. None (default) reads the root file only.
 */
export function resolveReviewMd(read: (path: string) => string | undefined, changed: readonly string[] = []): ReviewMd {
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
  const sources: string[] = [];
  const parts: string[] = [];
  const root = tryRead("REVIEW.md");
  if (root != null) {
    const text = resolveRoot(root, tryRead, sources, warnings);
    if (text) parts.push(text);
  }
  let budget = MAX_TOTAL_BYTES;
  for (const dir of reviewedDirs(changed)) {
    const path = `${dir}/REVIEW.md`;
    const text = tryRead(path)?.trim();
    if (!text) continue;
    if (bytes(text) > budget) {
      warnings.push(`${path}: the subdirectory REVIEW.md files are over ${MAX_TOTAL_BYTES} bytes together: skipped`);
      continue;
    }
    budget -= bytes(text);
    sources.push(path);
    // `@` lines stay as written: only the root file includes.
    parts.push(`### Changes under \`${dir}/\`\n\nFrom \`${path}\`: these apply only to changed files under \`${dir}/\`, on top of everything above.\n\n${text}`);
  }
  return { text: parts.join("\n\n"), sources, warnings };
}

/** The root file with its `@` lines expanded; empty when a limit skips it. */
function resolveRoot(
  root: string,
  tryRead: (path: string) => string | null | undefined,
  sources: string[],
  warnings: string[],
): string {
  if (bytes(root) >= MAX_TOTAL_BYTES) {
    warnings.push(`REVIEW.md is over ${MAX_TOTAL_BYTES} bytes: skipped`);
    return "";
  }
  const included: string[] = [];
  const seen = new Set(["REVIEW.md"]);
  let total = bytes(root);
  let links = countedLinks(root);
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
    const text = (skill ? stripFrontmatter(body) : body).trim();
    if (skill && bytes(text) > MAX_SKILL_BYTES) {
      warnings.push(`@${path}: over ${MAX_SKILL_BYTES} bytes`);
      return "";
    }
    if (total + bytes(text) >= MAX_TOTAL_BYTES) {
      warnings.push(`@${path}: REVIEW.md and its included files would be over ${MAX_TOTAL_BYTES} bytes together: skipped`);
      return "";
    }
    total += bytes(text);
    if (!skill) links += countedLinks(text); // links in a skill file do not count
    seen.add(path);
    included.push(path);
    return text;
  });
  if (links > MAX_LINKS) {
    warnings.push(`REVIEW.md and the files it includes have more than ${MAX_LINKS} links: skipped, as Code Review skips it`);
    return "";
  }
  sources.push("REVIEW.md", ...included);
  return out.join("\n").trim();
}
