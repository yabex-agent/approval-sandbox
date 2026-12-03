import assert from "node:assert/strict";
import { test } from "node:test";
import { addedLines, classifyFile, globToRegExp, isAlwaysSensitive, levelOf, parseRiskMap } from "../src/risk.js";
import { RULES } from "./helpers.js";

const low = (filename, patch, extra = {}) => classifyFile({ filename, status: "modified", patch, ...extra }, RULES);

test("globs: ** crosses folders, * stays in one, brackets are literal", () => {
  assert.ok(globToRegExp("docs/**").test("docs/a/b.md"));
  assert.ok(globToRegExp("src/*/x.ts").test("src/a/x.ts"));
  assert.ok(!globToRegExp("src/*/x.ts").test("src/a/b/x.ts"));
  assert.ok(globToRegExp("app/[slug]/page.tsx").test("app/[slug]/page.tsx"));
  assert.ok(!globToRegExp("app/[slug]/page.tsx").test("app/s/page.tsx"));
});

test("levels: last match wins, unlisted paths are High", () => {
  assert.equal(levelOf("docs/a.md", RULES), 1);
  assert.equal(levelOf("docs/policy/a.md", RULES), 3);
  assert.equal(levelOf("src/lib/a.ts", RULES), 2);
  assert.equal(levelOf("anything/else", RULES), 3);
  assert.equal(levelOf("x", []), 3);
});

test("risk map: malformed maps throw", () => {
  assert.throws(() => parseRiskMap("not json"));
  assert.throws(() => parseRiskMap('{"rules":[]}'));
  assert.throws(() => parseRiskMap('{"rules":[{"pattern":"**","level":4}]}'));
  assert.deepEqual(parseRiskMap('{"rules":[{"pattern":"**","level":3}]}'), [{ pattern: "**", level: 3 }]);
});

test("always-sensitive paths override the risk map", () => {
  for (const p of [".github/workflows/x.yml", "CODEOWNERS", "docs/CODEOWNERS", "package.json", "web/package-lock.json",
    ".env.local", "wrangler.toml", ".gitmodules", ".claude/approvals.yml", "CLAUDE.md"])
    assert.ok(isAlwaysSensitive(p), p);
  assert.ok(!isAlwaysSensitive("docs/package-notes.md"));
  assert.equal(classifyFile({ filename: "docs/CODEOWNERS", status: "added", patch: "@@\n+x" }, RULES).level, 3);
});

test("added lines: only + lines inside hunks", () => {
  assert.deepEqual(addedLines("+++ b/x\n@@ -1 +1 @@\n-a\n+b\n c"), ["b"]);
});

test("content rules raise a Low code file", () => {
  const cases = {
    "outside-url": 'const u = "https://x.test";',
    network: "await fetch(u)",
    env: "process.env.X",
    "server-code": '"use server"',
    "dynamic-code": "eval(s)",
    "unsafe-html": "<div dangerouslySetInnerHTML={x} />",
    navigation: "location.href = u",
    "string-building": '"ht" + "tp"',
    "imports-test-file": 'import x from "./a.test"',
  };
  for (const [id, line] of Object.entries(cases)) {
    const c = low("src/components/A.tsx", `@@ -0,0 +1 @@\n+${line}`);
    assert.equal(c.level, 3, id);
    assert.ok(c.reasons.includes(`content: ${id}`), `${id}: ${c.reasons}`);
  }
});

test("clean Low code, prose and tests stay Low", () => {
  assert.equal(low("src/components/A.tsx", "@@\n+export const A = () => null;").level, 1);
  assert.equal(low("docs/a.md", "@@\n+see https://example.com").level, 1);
  assert.equal(low("src/components/A.test.tsx", "@@\n+await fetch(u)").level, 1);
});

test("removed lines are not screened as content", () => {
  assert.equal(low("src/components/A.tsx", "@@\n-await fetch(u)\n+export const A = 1;").level, 1);
});

test("a Low file with no readable diff is High", () => {
  assert.equal(classifyFile({ filename: "docs/a.md", status: "modified" }, RULES).level, 3);
});

test("binary content in a text path is High", () => {
  assert.equal(low("src/components/A.tsx", "@@\n+a\0b").level, 3);
});

test("images and deletions in Low folders don't need a diff", () => {
  assert.equal(classifyFile({ filename: "docs/a.png", status: "added" }, RULES).level, 1);
  assert.equal(classifyFile({ filename: "docs/a.md", status: "removed" }, RULES).level, 1);
});

test("a rename takes the higher level of both paths", () => {
  const c = classifyFile({ filename: "docs/a.md", previous_filename: "src/lib/a.md", status: "renamed", patch: "@@\n+x" }, RULES);
  assert.equal(c.level, 2);
});
