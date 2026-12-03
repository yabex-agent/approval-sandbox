# PR reviewer (phase 1)

A GitHub App that approves **routine low-risk pull requests** so they can merge without a human.
Everything else waits for a person. Phase 1 uses deterministic rules only: no model calls, $0.

It runs on a Cloudflare Worker that the repository owner deploys from their own fork. The
development account can't change the deployed code or read its key.

## How it decides

The webhook handler checks `X-Hub-Signature-256` and queues the PR. The queue consumer then runs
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
   `REQUIRED_CHECK_APP_ID`. No other check run or commit status failed. Checks still running mean
   "wait".

On "approve", it re-reads the PR. It approves only if the PR is still open **at the same head SHA**,
with `commit_id` pinned to that SHA. It never approves the same SHA twice. A refused PR gets nothing
posted; the reason is in the Worker log. A new push dismisses the approval (branch protection) and
starts the review again.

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
| `OWNER_DEPLOY.md`       | Click-by-click deployment for the repository owner     |

## Tests

```bash
npm test
```

There are no dependencies: tests use `node:test` (Node 20+).
