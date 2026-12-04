// The last check before the development account merges a PR on the strength of this reviewer's
// approval. Pure: the caller reads the facts right before merging and then merges with
// `--match-head-commit <headSha>`, so GitHub refuses the merge if the head moved after this check.

/**
 * @param {object} f
 * @param {string} f.headSha       the PR's head right now
 * @param {object} f.decision      `decide()` re-run now, with the default branch's current risk map
 * @param {object[]} f.reviews     the PR's reviews right now
 * @param {string} f.botLogin      `<app-slug>[bot]`
 * @param {string} f.mergeableState GitHub's `mergeable_state` (it applies branch protection)
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function mergeGate({ headSha, decision, reviews, botLogin, mergeableState }) {
  const reasons = [];
  if (decision?.decision !== "approve") reasons.push(`reviewer decides ${decision?.decision} now: ${(decision?.reasons ?? []).join("; ")}`);
  if (decision?.headSha !== headSha) reasons.push("decision was made for another head");
  // The latest review by the bot must be an approval of exactly this head.
  const mine = (reviews ?? []).filter((r) => r.user?.login === botLogin);
  const last = mine.at(-1);
  if (!last) reasons.push(`no review by ${botLogin}`);
  else if (last.state !== "APPROVED") reasons.push(`latest ${botLogin} review is ${last.state}`);
  else if (last.commit_id !== headSha) reasons.push(`${botLogin} approved ${last.commit_id?.slice(0, 7)}, not the head`);
  // Any review by someone else asking for changes stops an automatic merge.
  if ((reviews ?? []).some((r) => r.user?.login !== botLogin && r.state === "CHANGES_REQUESTED"))
    reasons.push("a person requested changes");
  if (mergeableState !== "clean") reasons.push(`GitHub says mergeable_state is ${mergeableState}`);
  return { ok: reasons.length === 0, reasons };
}
