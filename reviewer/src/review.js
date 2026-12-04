// Reads the facts for one PR, decides, and approves only the exact head SHA it judged.

import { decide } from "./policy.js";
import { parseRiskMap } from "./risk.js";

function decodeBase64Utf8(b64) {
  const bin = atob(b64.replace(/\s+/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** Everything `decide` needs, read through the GitHub client `gh`. */
export async function gatherFacts(gh, repo, number, cfg) {
  const pr = await gh.get(`/repos/${repo}/pulls/${number}`);
  const sha = pr.head.sha;
  const commits = await gh.all(`/repos/${repo}/pulls/${number}/commits`);
  const files = await gh.all(`/repos/${repo}/pulls/${number}/files`);
  const facts = {
    pr,
    commits: commits.items,
    commitsTruncated: commits.truncated,
    files: files.items,
    filesTruncated: files.truncated,
  };
  try {
    // The risk map always comes from the default branch's tip, never from the PR.
    const branch = await gh.get(`/repos/${repo}/branches/${encodeURIComponent(pr.base.repo.default_branch)}`);
    const blob = await gh.get(`/repos/${repo}/contents/${cfg.riskMapPath}?ref=${branch.commit.sha}`);
    facts.rules = parseRiskMap(decodeBase64Utf8(blob.content));
  } catch (e) {
    facts.riskMapError = e.message;
  }
  const runs = await gh.all(`/repos/${repo}/commits/${sha}/check-runs?filter=all`, (x) => x.check_runs);
  facts.checkRuns = runs.items;
  facts.statuses = (await gh.get(`/repos/${repo}/commits/${sha}/status`)).statuses;
  // Files and commits are listed for whatever the head is at that moment, so read the head
  // again: if it moved, the facts may mix two heads.
  facts.headAfterRead = (await gh.get(`/repos/${repo}/pulls/${number}`)).head.sha;
  return facts;
}

/**
 * Reviews one PR. Returns the decision plus what was done: "approved", "already-approved",
 * "head-moved", "approved-then-dismissed", "withdrawn", "dry-run",
 * "dry-run-would-withdraw" or "none".
 */
export async function reviewPr(gh, repo, number, cfg) {
  const facts = await gatherFacts(gh, repo, number, cfg);
  const result = { repo, number, ...decide(facts, cfg), action: "none" };
  const botLogin = cfg.appSlug ? `${cfg.appSlug}[bot]` : null;
  const reviews = await gh.all(`/repos/${repo}/pulls/${number}/reviews`);

  if (result.decision !== "approve") {
    // A PR this reviewer approved earlier no longer qualifies (policy tightened on the default
    // branch, a check failed later, a merge brought in High files): withdraw the approval. GitHub
    // keeps approvals across a merge from the base that doesn't change the diff, so don't rely on
    // stale-review dismissal for this.
    const mine = reviews.items.filter((r) => botLogin && r.user?.login === botLogin && r.state === "APPROVED");
    if (mine.length === 0 || cfg.dryRun) return mine.length ? { ...result, action: "dry-run-would-withdraw" } : result;
    for (const r of mine)
      await gh.put(`/repos/${repo}/pulls/${number}/reviews/${r.id}/dismissals`, {
        event: "DISMISS",
        message: `No longer qualifies for automatic approval: ${result.reasons.slice(0, 3).join("; ")}`,
      });
    return { ...result, action: "withdrawn" };
  }

  if (
    botLogin &&
    reviews.items.some(
      (r) => r.user?.login === botLogin && r.state === "APPROVED" && r.commit_id === result.headSha,
    )
  )
    return { ...result, action: "already-approved" };

  if (cfg.dryRun) return { ...result, action: "dry-run" };

  // Re-check right before approving: the PR must still be open at the SHA that was judged.
  const now = await gh.get(`/repos/${repo}/pulls/${number}`);
  if (now.state !== "open" || now.head.sha !== result.headSha) return { ...result, action: "head-moved" };

  const review = await gh.post(`/repos/${repo}/pulls/${number}/reviews`, {
    event: "APPROVE",
    commit_id: result.headSha,
    body: `Automated review: Low-risk paths only, required checks green, approved at ${result.headSha}.`,
  });

  // A push can still land between the re-check and the approval. The approval is pinned to the
  // judged SHA and branch protection dismisses stale approvals, but don't rely on that alone:
  // if the head moved, withdraw the approval.
  const after = await gh.get(`/repos/${repo}/pulls/${number}`);
  if (after.head.sha !== result.headSha) {
    await gh.put(`/repos/${repo}/pulls/${number}/reviews/${review.id}/dismissals`, {
      event: "DISMISS",
      message: `Head moved from ${result.headSha} to ${after.head.sha} while approving.`,
    });
    return { ...result, action: "approved-then-dismissed" };
  }
  return { ...result, action: "approved" };
}

/**
 * What a webhook payload asks to review: PR numbers, a SHA (`status`), or every open PR on the
 * default branch (`push` to it).
 */
export function targetsOf(event, payload) {
  const repo = payload.repository?.full_name;
  const nums = (prs) => (prs ?? []).map((p) => p.number);
  switch (event) {
    case "pull_request":
      return ["opened", "synchronize", "reopened", "ready_for_review", "converted_to_draft", "edited"].includes(payload.action)
        ? { repo, numbers: [payload.pull_request.number] }
        : null;
    case "check_suite":
      return payload.action === "completed" ? { repo, numbers: nums(payload.check_suite.pull_requests) } : null;
    case "check_run":
      return payload.action === "completed" ? { repo, numbers: nums(payload.check_run.pull_requests) } : null;
    case "workflow_run":
      return payload.action === "completed" ? { repo, numbers: nums(payload.workflow_run.pull_requests) } : null;
    case "status":
      return { repo, sha: payload.sha };
    case "push": {
      // A push to the default branch can change the trusted policy (risk map, CODEOWNERS) without
      // touching any PR: re-check every open PR against it, including ones whose head didn't move.
      const base = payload.repository?.default_branch;
      return base && payload.ref === `refs/heads/${base}` ? { repo, openPrs: true, base } : null;
    }
    default:
      return null;
  }
}
