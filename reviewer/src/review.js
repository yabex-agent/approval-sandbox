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
  return facts;
}

/**
 * Reviews one PR. Returns the decision plus what was done: "approved", "already-approved",
 * "head-moved", "dry-run" or "none".
 */
export async function reviewPr(gh, repo, number, cfg) {
  const facts = await gatherFacts(gh, repo, number, cfg);
  const result = { repo, number, ...decide(facts, cfg), action: "none" };
  if (result.decision !== "approve") return result;

  const botLogin = cfg.appSlug ? `${cfg.appSlug}[bot]` : null;
  const reviews = await gh.all(`/repos/${repo}/pulls/${number}/reviews`);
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

  await gh.post(`/repos/${repo}/pulls/${number}/reviews`, {
    event: "APPROVE",
    commit_id: result.headSha,
    body: `Automated review: Low-risk paths only, required checks green, approved at ${result.headSha}.`,
  });
  return { ...result, action: "approved" };
}

/** PR numbers named by a webhook payload. A `status` event names only a SHA. */
export function targetsOf(event, payload) {
  const repo = payload.repository?.full_name;
  const nums = (prs) => (prs ?? []).map((p) => p.number);
  switch (event) {
    case "pull_request":
      return ["opened", "synchronize", "reopened", "ready_for_review", "edited"].includes(payload.action)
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
    default:
      return null;
  }
}
