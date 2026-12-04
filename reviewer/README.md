# PR reviewer (phase 1)

A GitHub App that approves **routine low-risk pull requests** so they can merge without a human.
Everything else waits for a person. Phase 1 uses deterministic rules only: no model calls, $0.

It runs on a Cloudflare Worker that the repository owner deploys from their own fork. The
development account can't change the deployed code or read its key.

## How it decides

The webhook handler checks `X-Hub-Signature-256` and queues the PR. Each queue message reviews
one PR (Workers Free allows 50 subrequests per invocation; a review makes about 15). The queue consumer then runs
the rules in order, and the first failing group decides:

1. **Who and where.** The PR author is `AUTHOR_LOGIN`, and so is every commit's author. The PR isn't
   from a fork, isn't a draft, and targets the default branch.
2. **What.** Every changed file, including the old path of a rename, is **Level 1** in the risk map.
   The map is read from the **default branch**, never from the PR. Its format is
   `{"rules":[{"pattern","level"}]}`, the last match wins, and unlisted paths are Level 3.
   Review rules, workflows, CODEOWNERS, dependency, env and deployment files are never approved.
   Added lines in Low code files go through the same content screens as risk-gate's Level 1 rules
   (outside URLs, network, env, server code, dynamic code, unsafe HTML, navigation, string
   building). A file with no readable diff is High.
3. **Checks.** Every check in `REQUIRED_CHECKS` succeeded **on the head SHA** and comes from app
   `REQUIRED_CHECK_APP_ID`. Every other check run has finished, and none failed, nor did any
   commit status. Checks still running mean "wait".

Every read must describe the same head: the PR is read again after the facts are gathered, and the
commit list must end at the head. On "approve", it re-reads the PR and approves only if the PR is
still open **at the same head SHA**, with `commit_id` pinned to that SHA. It reads the PR once more
after approving and withdraws the approval if the head moved. It never approves the same SHA twice. If a PR it approved stops qualifying (for example the risk
map on the default branch got stricter, a later check failed, or a merge brought in High files), it
withdraws its approval on the next event. A push to the default branch, where the risk map and
CODEOWNERS live, is such an event for every open PR, even when a PR's own head hasn't moved. A merge from the base that leaves the diff unchanged
keeps approvals on GitHub, so stale-review dismissal alone doesn't cover this. A refused PR gets nothing
posted; the reason is in the Worker log. A new push dismisses the approval (branch protection) and
starts the review again.

Merging stays a separate, explicit step by the development account. Right before it, it runs
`scripts/pre-merge-check.mjs`, which re-reads the head, re-runs the decision against the default
branch's current risk map, and requires this reviewer's latest review to approve exactly that
head, with no person requesting changes and GitHub reporting `clean`. It then merges with
`--match-head-commit`. There is no GitHub auto-merge.

Branch protection stays the real gate. Code-owner paths still need their human code owner: an
App's approval can't satisfy a code-owner review.

## Files

| File                    | Purpose                                                |
| ----------------------- | ------------------------------------------------------ |
| `src/worker.js`         | Webhook handler (verify, filter, queue) and consumer   |
| `src/signature.js`      | `X-Hub-Signature-256` check                            |
| `src/policy.js`         | The decision, a pure function, plus settings parsing   |
| `src/risk.js`           | Risk map, sensitive paths, content rules               |
| `src/review.js`         | Reads facts from GitHub, re-checks, approves           |
| `src/jwt.js`            | GitHub App JWT (RS256, WebCrypto)                      |
| `src/github.js`         | Minimal REST client                                    |
| `scripts/dry-run.mjs`   | Read-only run of the real decision code on live PRs    |
| `scripts/pre-merge-check.mjs` | Run just before merging: fresh decision, bot approval at the head, clean state |
| `src/merge-gate.js`     | The pre-merge rules, a pure function                   |
| `scripts/record.mjs`    | Records the API responses for PRs, for the replay test |
| `test/replay.test.js`   | Real webhook bodies through the whole Worker path      |
| `test/fixtures/`        | Genuine deliveries and recorded sandbox API responses  |
| `OWNER_DEPLOY.md`       | The owner's checklist: only the steps that need the owner |

## Tests

```bash
npm test
```

There are no dependencies: tests use `node:test` (Node 20+).
