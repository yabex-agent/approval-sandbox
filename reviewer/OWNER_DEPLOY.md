# Owner deployment (about 30 minutes)

Only the repository owner does these steps, in their own accounts. Nothing here runs in the
target repository's GitHub Actions. The development account never sees a secret.

You need: Node 20 or later, your Cloudflare account and your GitHub account. It costs $0: GitHub
Apps are free, and Workers Free includes 100,000 requests/day and Queues 10,000 operations/day.

## 1. Fork and pin the reviewed code

1. Open this repository on GitHub → **Fork** → owner: your account → **Create fork**.
2. On your computer:
   ```bash
   git clone https://github.com/<you>/approval-sandbox.git
   cd approval-sandbox
   git checkout <the commit SHA you reviewed>
   cd reviewer
   npm test
   ```
   All tests must pass. Deploy only the SHA you reviewed. Later changes reach you as pull requests
   to your fork, which you review.

## 2. Deploy the Worker (dry run)

```bash
npx wrangler@4 login
npx wrangler@4 queues create pr-reviews
npx wrangler@4 deploy
```

Note the URL it prints, `https://pr-reviewer.<your-subdomain>.workers.dev`. `wrangler.toml` ships
with `DRY_RUN = "1"`: the reviewer decides and logs, but never approves.

## 3. Create the GitHub App

github.com → your avatar → **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App**:

| Field                                 | Value                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------- |
| GitHub App name                       | any, e.g. `pr-reviewer-<you>`                                          |
| Homepage URL                          | your fork's URL                                                         |
| Webhook → Active                      | ticked                                                                  |
| Webhook URL                           | the Worker URL from step 2                                              |
| Webhook secret                        | output of `openssl rand -hex 32` (keep it for step 4)                   |
| SSL verification                      | Enable                                                                  |
| Repository permissions → Contents     | **Read and write** (without write access GitHub doesn't count the approval; the reviewer never pushes) |
| Repository permissions → Pull requests | **Read and write**                                                     |
| Repository permissions → Checks       | Read-only                                                               |
| Repository permissions → Commit statuses | Read-only                                                            |
| Repository permissions → Actions      | Read-only                                                               |
| Repository permissions → Metadata     | Read-only (mandatory)                                                   |
| Everything else                       | No access                                                               |
| Subscribe to events                   | Pull request, Check suite, Check run, Status, Workflow run              |
| Where can this GitHub App be installed? | **Only on this account**                                              |

Click **Create GitHub App**. Note the **App ID** and the App's URL slug (the part after `/apps/`).
Then go to **Private keys** → **Generate a private key**, which downloads a `.pem` file.

## 4. Store the secrets in Cloudflare (never in git)

From `reviewer/`, run each command and paste the value when asked:

| Command                                              | Value                                                   |
| ---------------------------------------------------- | ------------------------------------------------------- |
| `npx wrangler@4 secret put APP_ID`                   | App ID from step 3                                      |
| `npx wrangler@4 secret put APP_PRIVATE_KEY < ~/Downloads/<app>.pem` | the key file (then delete the file)      |
| `npx wrangler@4 secret put WEBHOOK_SECRET`           | the webhook secret from step 3                          |
| `npx wrangler@4 secret put APP_SLUG`                 | the App's slug                                          |
| `npx wrangler@4 secret put ALLOWED_REPOS`            | `owner/repo` of the repository to review                |
| `npx wrangler@4 secret put AUTHOR_LOGIN`             | the development account's login                         |
| `npx wrangler@4 secret put REQUIRED_CHECKS`          | comma-separated required check names, e.g. `check,e2e,risk-gate` |

These values are secrets so your public fork never names a private repository.

## 5. Install the App

The App's page → **Install App** → your account → **Only select repositories** → the repository →
**Install**.

Check it: App settings → **Advanced** → **Recent Deliveries**. The `ping` should show `200 pong`.

## 6. Watch the dry run, then go live

1. Run `npx wrangler@4 tail` and let a few PRs come through. Each review logs one JSON line:
   `decision` (approve, wait or refuse), `rule` and `reasons`.
2. When the decisions look right, set `DRY_RUN = "0"` in `wrangler.toml`, commit to your fork and
   run `npx wrangler@4 deploy`.
3. On the repository, keep **Require review from Code Owners** on, and keep "Allow GitHub Actions to
   create and approve pull requests" **off**.

## Emergency stop

Use either of these. Both fail closed, so PRs wait for a human again.

- GitHub: App settings → **Advanced** → **Suspend**.
- Cloudflare: set `DRY_RUN = "1"` and redeploy, or run `npx wrangler@4 delete`.
