import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeGate } from "../src/merge-gate.js";

const H = "a".repeat(40);
const bot = "pr-reviewer[bot]";
const ok = {
  headSha: H,
  decision: { decision: "approve", reasons: [], headSha: H },
  reviews: [{ user: { login: bot }, state: "APPROVED", commit_id: H }],
  botLogin: bot,
  mergeableState: "clean",
};
const blocked = (over, text) => {
  const g = mergeGate({ ...ok, ...over });
  assert.equal(g.ok, false);
  assert.ok(g.reasons.some((r) => r.includes(text)), g.reasons.join(" | "));
};

test("merge gate: passes only with a fresh approve decision, the bot's approval at the head and a clean state", () => {
  assert.deepEqual(mergeGate(ok), { ok: true, reasons: [] });
});
test("merge gate: the reviewer would refuse now (e.g. policy tightened)", () =>
  blocked({ decision: { decision: "refuse", reasons: ["docs/x.md: risk map: Level 3"], headSha: H } }, "refuse"));
test("merge gate: the bot approved an older head", () =>
  blocked({ reviews: [{ user: { login: bot }, state: "APPROVED", commit_id: "b".repeat(40) }] }, "not the head"));
test("merge gate: the bot's latest review was dismissed", () =>
  blocked({ reviews: [ok.reviews[0], { user: { login: bot }, state: "DISMISSED", commit_id: H }] }, "DISMISSED"));
test("merge gate: no bot review at all", () => blocked({ reviews: [] }, "no review"));
test("merge gate: a person requested changes", () =>
  blocked({ reviews: [...ok.reviews, { user: { login: "owner" }, state: "CHANGES_REQUESTED", commit_id: H }] }, "requested changes"));
test("merge gate: GitHub doesn't say clean (behind, blocked, unknown)", () => {
  for (const s of ["behind", "blocked", "unknown", "dirty"]) blocked({ mergeableState: s }, s);
});
test("merge gate: a decision for another head", () =>
  blocked({ decision: { ...ok.decision, headSha: "c".repeat(40) } }, "another head"));
