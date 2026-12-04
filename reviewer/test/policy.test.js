import assert from "node:assert/strict";
import { test } from "node:test";
import { configFrom, decide } from "../src/policy.js";
import { CFG, facts, run } from "./helpers.js";

const refused = (f, rule, text) => {
  const d = decide(f, CFG);
  assert.equal(d.decision, "refuse", JSON.stringify(d));
  assert.equal(d.rule, rule);
  if (text) assert.ok(d.reasons.some((r) => r.includes(text)), d.reasons.join(" | "));
};
const pr = (over) => ({ ...facts().pr, ...over });

test("a Low-risk PR by the agent with green checks is approved at its head SHA", () => {
  const d = decide(facts(), CFG);
  assert.equal(d.decision, "approve");
  assert.equal(d.headSha, "a".repeat(40));
});

test("rule 1: another author is refused", () => refused(facts({ pr: pr({ user: { login: "someone" } }) }), 1, "author"));
test("rule 1: a fork is refused", () =>
  refused(facts({ pr: pr({ head: { sha: "a".repeat(40), repo: { full_name: "evil/site" } } }) }), 1, "fork"));
test("rule 1: a deleted head repository counts as a fork", () =>
  refused(facts({ pr: pr({ head: { sha: "a".repeat(40), repo: null } }) }), 1, "fork"));
test("rule 1: a draft is refused", () => refused(facts({ pr: pr({ draft: true }) }), 1, "draft"));
test("rule 1: a closed PR is refused", () => refused(facts({ pr: pr({ state: "closed" }) }), 1, "not open"));
test("rule 1: a base other than the default branch is refused", () =>
  refused(facts({ pr: pr({ base: { ref: "release", repo: facts().pr.base.repo } }) }), 1, "default branch"));
test("rule 1: a commit by someone else is refused", () =>
  refused(facts({ commits: [{ sha: "b".repeat(40), author: { login: "other" } }] }), 1, "commit bbbbbbb"));
test("rule 1: a commit with no linked account is refused", () =>
  refused(facts({ commits: [{ sha: "c".repeat(40), author: null }] }), 1, "unknown account"));
test("rule 1: too many commits to check is refused", () => refused(facts({ commitsTruncated: true }), 1, "commits"));

test("rule 2: a Medium path is refused", () =>
  refused(facts({ files: [{ filename: "src/lib/a.ts", status: "modified", patch: "@@\n+x" }] }), 2, "Level 2"));
test("rule 2: an unknown path is High and refused", () =>
  refused(facts({ files: [{ filename: "new/x.ts", status: "added", patch: "@@\n+x" }] }), 2, "Level 3"));
test("rule 2: a sensitive path is refused", () =>
  refused(facts({ files: [{ filename: "docs/policy/a.md", status: "modified", patch: "@@\n+x" }] }), 2, "Level 3"));
test("rule 2: a rename out of a sensitive path is refused", () =>
  refused(
    facts({
      files: [{ filename: "docs/a.md", previous_filename: "docs/policy/a.md", status: "renamed", patch: "@@\n+x" }],
    }),
    2,
  ));
test("rule 2: a missing risk map is refused", () => refused(facts({ rules: undefined, riskMapError: "404" }), 2, "risk map"));
test("rule 2: too many files is refused", () => refused(facts({ filesTruncated: true }), 2, "too many files"));
test("rule 2: no files is refused", () => refused(facts({ files: [] }), 2, "no changed files"));
test("rule 2: more files than MAX_FILES is refused", () => {
  const files = Array.from({ length: 101 }, (_, i) => ({ filename: `docs/${i}.md`, status: "added", patch: "@@\n+x" }));
  refused(facts({ files }), 2, "more than 100");
});

test("rule 3: a missing required check waits", () => {
  const d = decide(facts({ checkRuns: [run("check")] }), CFG);
  assert.equal(d.decision, "wait");
  assert.ok(d.reasons[0].includes("risk-gate"));
});
test("rule 3: a running required check waits", () =>
  assert.equal(decide(facts({ checkRuns: [run("check"), run("risk-gate", { status: "in_progress", conclusion: null })] }), CFG).decision, "wait"));
test("rule 3: a failed required check is refused", () =>
  refused(facts({ checkRuns: [run("check", { conclusion: "failure" }), run("risk-gate")] }), 3, "check is failure"));
test("rule 3: a required check from another app is refused", () =>
  refused(facts({ checkRuns: [run("check", { app: { id: 999 } }), run("risk-gate")] }), 3, "from app 999"));
test("rule 3: a required check on another SHA doesn't count", () =>
  assert.equal(decide(facts({ checkRuns: [run("check", { head_sha: "b".repeat(40) }), run("risk-gate")] }), CFG).decision, "wait"));
test("rule 3: the latest run of a check wins", () => {
  const runs = [run("check", { id: 1, conclusion: "failure" }), run("check", { id: 2 }), run("risk-gate")];
  assert.equal(decide(facts({ checkRuns: runs }), CFG).decision, "approve");
  const back = [run("check", { id: 2, conclusion: "failure" }), run("check", { id: 1 }), run("risk-gate")];
  assert.equal(decide(facts({ checkRuns: back }), CFG).decision, "refuse");
});
test("rule 3: any other failed check is refused", () =>
  refused(facts({ checkRuns: [run("check"), run("risk-gate"), run("e2e", { id: 3, conclusion: "timed_out" })] }), 3, "e2e"));
test("rule 3: a failed commit status is refused", () =>
  refused(facts({ statuses: [{ context: "deploy", state: "failure" }] }), 3, "status deploy"));
test("rule 3: a pending commit status waits", () =>
  assert.equal(decide(facts({ statuses: [{ context: "deploy", state: "pending" }] }), CFG).decision, "wait"));

test("rules run in order: an outside author is refused before the files are judged", () => {
  const d = decide(facts({ pr: pr({ user: { login: "x" } }), files: [] }), CFG);
  assert.equal(d.rule, 1);
});

test("configFrom requires AUTHOR_LOGIN and REQUIRED_CHECKS, and parses the rest", () => {
  assert.throws(() => configFrom({ AUTHOR_LOGIN: "a" }));
  assert.throws(() => configFrom({ REQUIRED_CHECKS: "check" }));
  const c = configFrom({ AUTHOR_LOGIN: "a", REQUIRED_CHECKS: "check, e2e ,", REQUIRED_CHECK_APP_ID: "15368", DRY_RUN: "1" });
  assert.deepEqual(c.requiredChecks, ["check", "e2e"]);
  assert.equal(c.requiredCheckAppId, 15368);
  assert.equal(c.maxFiles, 100);
  assert.equal(c.dryRun, true);
});

test("checks: a failed required check is reported once", () => {
  const d = decide(facts({ checkRuns: [run("check", { conclusion: "failure" }), run("risk-gate")] }), CFG);
  assert.deepEqual(d.reasons, ["required check check is failure"]);
});

test("rule 1: facts read across two heads are refused", () =>
  refused(facts({ headAfterRead: "e".repeat(40) }), 1, "head moved while reading"));

test("rule 1: a PR with no listed commits is refused", () => refused(facts({ commits: [] }), 1, "no commits"));

test("configFrom fails closed: required checks default to GitHub Actions, bad numbers throw", () => {
  const base = { AUTHOR_LOGIN: "a", REQUIRED_CHECKS: "check" };
  assert.equal(configFrom(base).requiredCheckAppId, 15368);
  assert.equal(configFrom(base).dryRun, false);
  assert.throws(() => configFrom({ ...base, MAX_FILES: "lots" }), /MAX_FILES/);
  assert.throws(() => configFrom({ ...base, MAX_FILES: "0" }), /MAX_FILES/);
  assert.throws(() => configFrom({ ...base, REQUIRED_CHECK_APP_ID: "x" }), /REQUIRED_CHECK_APP_ID/);
});

test("rule 3: any other check still running means wait", () => {
  const d = decide(facts({ checkRuns: [run("check", { id: 10 }), run("risk-gate", { id: 11 }), run("e2e", { id: 12, status: "in_progress", conclusion: null })] }), CFG);
  assert.equal(d.decision, "wait");
  assert.deepEqual(d.reasons, ["check e2e is in_progress"]);
});
