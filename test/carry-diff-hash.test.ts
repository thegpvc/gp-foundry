/**
 * carry_verdicts= — what the diff hash keeps and drops, against REAL `git diff`
 * output (the shape GitHub's compare diff has). A file section with hunks is
 * identified by its lines; a section with none (a binary file, a `-diff` file)
 * by the blob it ends up as — so replacing a binary's bytes is a changed diff.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_NORMALIZE_AWK } from "../src/handlers/carry-verdicts.js";

const normalize = (diff: string) => execFileSync("awk", [DIFF_NORMALIZE_AWK], { input: diff, encoding: "utf8" });

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.fileMode=true", ...args], { cwd: repo, encoding: "utf8" });
const write = (path: string, content: string | Buffer) => {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), content);
};
const BIN_A = Buffer.from([0, 1, 2, 3, 255, 254, 0, 9, 8, 7]);
const BIN_B = Buffer.from([0, 1, 2, 3, 255, 254, 0, 9, 8, 6]); // one byte differs
const LINES = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

/** A branch off `base` that makes `change`, and the PR's own diff (merge base to head), as GitHub's compare gives it. */
function pr(name: string, base: string, change: () => void): string {
  git("checkout", "-q", "-B", name, base);
  change();
  git("add", "-A");
  git("commit", "-q", "-m", name);
  return git("diff", `${base}...${name}`);
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "gpf-diffhash-"));
  git("init", "-q", "-b", "main");
  write("src/a.txt", LINES(40));
  write("assets/logo.bin", BIN_A);
  write("scripts/run.sh", "#!/bin/sh\necho hi\n");
  write("docs/old-name.md", "# Title\n\nSome text that stays the same.\n");
  write("other.txt", "untouched by the PR\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("tag", "base1");
  // The base branch moves on: another file changes, and lines are added ABOVE the PR's hunk.
  write("other.txt", "changed on main\n");
  write("src/a.txt", "new first line\nnew second line\n" + LINES(40));
  git("add", "-A");
  git("commit", "-q", "-m", "main moves");
  git("tag", "base2");
});

const edit = (bin?: Buffer) => () => {
  const text = execFileSync("cat", [join(repo, "src/a.txt")], { encoding: "utf8" }).replace("line 30\n", "line 30 changed\n");
  write("src/a.txt", text);
  if (bin) write("assets/logo.bin", bin);
};

describe("a text change", () => {
  it("rebased onto a moved base — new blob ids, new hunk positions — hashes the same", () => {
    const before = pr("t1", "base1", edit());
    const after = pr("t2", "base2", edit());
    expect(before).not.toBe(after); // the raw diffs do differ
    expect(before).toContain("@@ -27,7 +27,7 @@");
    expect(after).toContain("@@ -29,7 +29,7 @@");
    expect(normalize(before)).toBe(normalize(after));
    expect(normalize(before)).not.toMatch(/^index /m);
    expect(normalize(before)).toContain("+line 30 changed");
  });
});

describe("a binary file (a section with no hunks)", () => {
  it("replaced with other bytes: a different hash — the blob id is all that says what it holds", () => {
    const a = pr("b1", "base1", edit(BIN_B));
    const b = pr("b2", "base1", edit(Buffer.from([9, 9, 9, 0, 255])));
    expect(a).toContain("Binary files a/assets/logo.bin and b/assets/logo.bin differ");
    expect(a).not.toMatch(/^@@ .*\n.*logo/m);
    expect(normalize(a)).not.toBe(normalize(b));
    // Before this was fixed both normalized to the same text: only the index line told them apart.
    const dropIndex = (d: string) => d.split("\n").filter((l) => !/^index [0-9a-f]+\.\.[0-9a-f]+/.test(l)).map((l) => l.replace(/^@@ -[0-9,]+ \+[0-9,]+ @@.*$/, "@@")).join("\n");
    expect(dropIndex(a)).toBe(dropIndex(b));
  });

  it("the same new bytes across a rebase: the same hash", () => {
    const before = pr("b3", "base1", edit(BIN_B));
    const after = pr("b4", "base2", edit(BIN_B));
    expect(normalize(before)).toBe(normalize(after));
    // Only the post-image blob is kept, so a pre-image that differs would not matter.
    expect(normalize(before)).toMatch(/^index \.\.[0-9a-f]+/m);
  });

  it("a PR that does not touch the binary: it is not in the diff, on either base", () => {
    const before = pr("b5", "base1", edit());
    expect(before).not.toContain("logo.bin");
  });

  it("an added binary, and one added with different bytes", () => {
    const a = pr("b6", "base1", () => write("assets/new.bin", BIN_A));
    const b = pr("b7", "base1", () => write("assets/new.bin", BIN_B));
    const same = pr("b8", "base2", () => write("assets/new.bin", BIN_A));
    expect(normalize(a)).not.toBe(normalize(b));
    expect(normalize(a)).toBe(normalize(same));
  });

  it("a file the PR itself marks -diff is treated the same way: its content cannot change unseen", () => {
    const attrs = (content: string) => () => {
      write(".gitattributes", "*.cfg -diff\n");
      write("app.cfg", content);
    };
    const a = pr("g1", "base1", attrs("mode=safe\n"));
    const b = pr("g2", "base1", attrs("mode=unsafe\n"));
    expect(a).not.toContain("+mode=safe");
    expect(normalize(a)).not.toBe(normalize(b));
  });
});

describe("a mode-only change", () => {
  it("is in the hash, and survives a rebase", () => {
    const chmod = () => chmodSync(join(repo, "scripts/run.sh"), 0o755);
    const before = pr("m1", "base1", chmod);
    const after = pr("m2", "base2", chmod);
    expect(before).toContain("old mode 100644");
    expect(before).toContain("new mode 100755");
    expect(normalize(before)).toBe(normalize(after));
    expect(normalize(before)).toContain("new mode 100755");
    // …and is told apart from a PR that also edits the text.
    const withEdit = pr("m3", "base1", () => {
      chmod();
      edit()();
    });
    expect(normalize(withEdit)).not.toBe(normalize(before));
  });
});

describe("a pure rename", () => {
  it("is in the hash by its two names, survives a rebase, and differs from a rename to another name", () => {
    const rename = (to: string) => () => renameSync(join(repo, "docs/old-name.md"), join(repo, to));
    const before = pr("r1", "base1", rename("docs/new-name.md"));
    const after = pr("r2", "base2", rename("docs/new-name.md"));
    const elsewhere = pr("r3", "base1", rename("docs/other-name.md"));
    expect(before).toContain("similarity index 100%");
    expect(before).toContain("rename to docs/new-name.md");
    expect(before).not.toMatch(/^index /m);
    expect(normalize(before)).toBe(normalize(after));
    expect(normalize(before)).not.toBe(normalize(elsewhere));
  });
});

describe("the documented limit", () => {
  it("the same change moved to another place with the same surrounding lines hashes the same", () => {
    const block = "ctx a\nctx b\nctx c\nTARGET\nctx d\nctx e\nctx f\n";
    git("checkout", "-q", "-B", "limit-base", "base1");
    write("src/twice.txt", `${block}${LINES(20)}${block}`);
    git("add", "-A");
    git("commit", "-q", "-m", "twice");
    const at = (first: boolean) => () => {
      const lines = `${block}${LINES(20)}${block}`.split("\n");
      const i = first ? lines.indexOf("TARGET") : lines.lastIndexOf("TARGET");
      lines[i] = "TARGET changed";
      write("src/twice.txt", lines.join("\n"));
    };
    const one = pr("l1", "limit-base", at(true));
    const two = pr("l2", "limit-base", at(false));
    expect(one).not.toBe(two);
    // Positions are not hashed (a rebase moves them), so these two are the same to the hash.
    expect(normalize(one)).toBe(normalize(two));
  });
});
