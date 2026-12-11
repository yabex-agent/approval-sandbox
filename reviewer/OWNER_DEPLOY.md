# Owner checklist

These steps are the owner's only, because each needs the owner's own account, approval or key.
The development account does everything else and never sees a secret. Total cost is $0: GitHub
Apps are free, and Cloudflare Workers Free includes 100,000 requests/day and Queues 10,000
operations/day.

| #   | Step                                                                                                                                                                                          | Why only the owner can do it                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1   | Accept the invitation to `approval-sandbox` (write access).                                                                                                                                    | GitHub only counts approvals from accounts with write access, and today only the author has it.                         |
| 2   | Approve the risk-map PR, then the reviewer PR, after reading them. The development account merges them.                                                                                        | An author can't approve their own PR. This is the code owner's review.                                                  |
| 3   | Fork `approval-sandbox` to your account, and use only the commit you approved (`git checkout <sha>`, then `cd reviewer && npm test`).                                                          | The deployed code must live where the development account can't push.                                                   |
| 4   | In `reviewer/`, run `npx wrangler@4 login`, then `npx wrangler@4 queues create pr-reviews`, then `npx wrangler@4 deploy`. Note the URL it prints.                                              | Your Cloudflare account. It deploys with `DRY_RUN = "1"`, so it decides and logs but never approves.                    |
| 5   | Create the GitHub App (settings below), then go to **Private keys** → **Generate a private key**.                                                                                              | Only you can create an App on your account, and the key must never pass through the development account.                |
| 6   | Store seven secrets with `npx wrangler@4 secret put <NAME>` (table below). Then delete the downloaded `.pem`.                                                                                  | Secrets go from your machine straight into Cloudflare, never into git, chat or GitHub.                                  |
| 7   | App page → **Install App** → **Only select repositories** → the target repository only. Then check **Advanced** → **Recent Deliveries**: the `ping` shows `200 pong`.                          | Installing grants access to your repository.                                                                            |
| 8   | After about a week of `npx wrangler@4 tail` logs that look right, set `DRY_RUN = "0"` in your fork's `wrangler.toml` and run `npx wrangler@4 deploy`.                                          | Turning approvals on is the decision itself.                                                                            |
| 9   | Separate approval: the branch protection steps in `auto-approval-implementation.md` §6. Keep code-owner review on, and keep "Allow GitHub Actions to create and approve pull requests" off.    | Only the owner changes protection.                                                                                      |

## Status

| Step | State |
| ---- | ----- |
| 1–2  | Done 2026-12-04: the owner accepted write access and approved the risk-map and reviewer PRs. |
| 3    | Done 2026-12-04: forked at `eda85b2`, 81/81 tests. |
| 4    | Done 2026-12-04: queue created and Worker deployed with `DRY_RUN = "1"`. |
| 5    | Done 2026-12-04: App created with the permissions and events below, installable only on the owner's account. The key went straight into Cloudflare, and the downloaded file was deleted. |
| 6    | Done 2026-12-04: all seven secrets set, names checked with `npx wrangler@4 secret list`. Wrangler was logged out afterwards, so step 8 needs a fresh `npx wrangler@4 login`. |
| 7    | Done 2026-12-04: installed on the target repository only. The first delivery was accepted (202), so the webhook secret matches. |
| 8    | Dry run verified on real test PRs (2026-12-04): Level 1 approve; Level 2, Level 3 and failed CI refused; a new commit dismissed a person's approval. Next: redeploy this version with `DRY_RUN = "1"`, then a short re-test, then activation (below). |
| 9    | Done 2026-12-04, as the owner reports (the development account can't read protection): **Require review from Code Owners** is now on, and "Allow GitHub Actions to create and approve pull requests" stays off. The target repository's CODEOWNERS leaves Low and Medium paths without an owner, so code-owner review applies only to High paths. |

## Redeploy this version (owner, about 5 minutes; stays in dry run)

1. App settings → **Permissions & events** → **Subscribe to events** → tick **Push** → **Save
   changes**. No new permission is needed. A push to the default branch makes the reviewer re-check
   every open PR, so an approval given under an older risk map is withdrawn.
2. Your fork on GitHub → **Sync fork** → **Update branch**. Then locally: `git pull`,
   `git checkout <the merged commit>`, `cd reviewer && npm test` (all must pass).
3. `npx wrangler@4 login`, then `npx wrangler@4 deploy` (`DRY_RUN` stays `"1"`; secrets are kept),
   then `npx wrangler@4 logout`.

## Redeploy from GitHub, no Mac (owner; one-time setup, then about 2 minutes from GitHub Mobile)

The workflow `.github/workflows/deploy-reviewer.yml` deploys from your fork only, for a commit you
name that is already on its `main`, and only after you approve the `cloudflare` environment. The
development account can't run it, can't approve it and can't read its secrets. Worker secrets stay
in Cloudflare.

One-time setup (on a computer or in a phone browser):

1. Cloudflare dashboard → **My Profile** → **API Tokens** → **Create Token** → template **Edit
   Cloudflare Workers** → limit **Account Resources** to your account and **Zone Resources** to none
   → create. Copy the token once. Note your **Account ID** (Workers & Pages overview).
2. Your fork on GitHub → **Settings** → **Environments** → **New environment** `cloudflare` →
   **Required reviewers**: yourself, and leave **Prevent self-review** unticked (you are the only reviewer) →
   **Deployment branches**: **Selected branches** → `main`.
3. In that environment → **Add environment secret** `CLOUDFLARE_API_TOKEN` (the token) and
   `CLOUDFLARE_ACCOUNT_ID` (the account ID). Not repository secrets.
4. **Sync fork** → **Update branch**, so the workflow is on your fork's `main`.

Each redeploy: GitHub Mobile → your fork → **Actions** → **deploy-reviewer** → **Run workflow** →
paste the reviewed commit SHA, choose `DRY_RUN` (`0` keeps live Level 1 approvals) → then
**Review deployments** → **Approve**. The run tests the reviewer first and stops if a test fails.
The local `wrangler` path above still works as a fallback.

To revoke: delete the token in Cloudflare, or the environment's secrets. Emergency stop is
unchanged (below).

## Activation (owner, only after the re-test and your approval)

In your fork's `reviewer/wrangler.toml`, set `DRY_RUN = "0"`. Then run `npx wrangler@4 login`,
`npx wrangler@4 deploy`, `npx wrangler@4 logout`. Only Level 1 PRs can ever be approved: Level 2
and 3 paths, and anything always sensitive, are refused in code and keep needing a person.

## Reading the dry-run logs

Each review writes one JSON line: `number`, `decision` (`approve`, `wait` or `refuse`), `rule`,
`reasons`, `headSha` and `action` (`dry-run` while `DRY_RUN = "1"`). An error writes
`{"repo", "error"}`, and the queue retries the message.

- **Live** (not stored; no setting needed): Cloudflare dashboard → **Workers & Pages** →
  `pr-reviewer` → **Logs** → **Live**. Or, after `npx wrangler@4 login`, run `npx wrangler@4 tail`
  in `reviewer/`.
- **Stored for 7 days** (to read a week back): Cloudflare dashboard → **Workers & Pages** →
  `pr-reviewer` → **Observability**. This needs Workers Logs on, which `[observability]
  enabled = true` in `wrangler.toml` guarantees. On Workers Free this costs $0: the included
  allowance is 0.5 GB/day, and Cloudflare stops storing past it instead of billing. The reviewer
  writes a few hundred bytes per PR event.

What to look for before step 8: every `approve` is a PR you'd have approved yourself, nothing
sensitive shows `approve`, and there are no repeated `error` lines.

## Step 5: GitHub App settings

github.com → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App**.

| Field                                    | Value                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| Name / Homepage URL                      | any name / your fork's URL                                                  |
| Webhook URL                              | the Worker URL from step 4                                                  |
| Webhook secret                           | output of `openssl rand -hex 32` (keep it for step 6)                       |
| Contents                                 | **Read and write**: without write access GitHub doesn't count the approval. The code never pushes. |
| Pull requests                            | **Read and write**: to post approvals and withdraw them                     |
| Checks, Commit statuses, Actions         | Read-only                                                                   |
| Metadata                                 | Read-only (mandatory)                                                       |
| Everything else                          | No access                                                                   |
| Events                                   | Pull request, Check suite, Check run, Status, Workflow run, **Push**        |
| Where can this App be installed?         | **Only on this account**                                                    |

Note the **App ID** and the slug, which is the part of the App's URL after `/apps/`.

## Step 6: secrets

| Name              | Value                                                                    |
| ----------------- | ------------------------------------------------------------------------ |
| `APP_ID`          | the App ID                                                               |
| `APP_PRIVATE_KEY` | the key file: `npx wrangler@4 secret put APP_PRIVATE_KEY < ~/Downloads/<app>.pem` |
| `WEBHOOK_SECRET`  | the webhook secret from step 5                                           |
| `APP_SLUG`        | the App's slug                                                           |
| `ALLOWED_REPOS`   | `owner/repo` of the target repository                                    |
| `AUTHOR_LOGIN`    | the development account's login                                          |
| `REQUIRED_CHECKS` | the target repository's required check names, comma-separated            |

These are stored as secrets so your public fork never names a private repository. If one is
missing, the reviewer refuses to run.

## Emergency stop (either one; both fail closed, so PRs wait for a person)

- GitHub: App settings → **Advanced** → **Suspend**. Webhooks and tokens stop, and nothing is approved.
- Cloudflare: set `DRY_RUN = "1"` and run `npx wrangler@4 deploy`, or run `npx wrangler@4 delete`.

The unit tests cover each stop (`test/review.test.js`, "stop:").
