# approval-sandbox

Throwaway repository for testing which reviews satisfy branch protection on a pull request.
All files are synthetic placeholders.

- `docs/` is low risk: an automated reviewer may approve it.
- `docs/policy/` and `.github/` are sensitive: CODEOWNERS requires the code owner.
- `app/` is medium risk: the automated reviewer never approves it.
- `reviewer/` holds the phase 1 reviewer (a GitHub App on a Cloudflare Worker). See
  [reviewer/README.md](reviewer/README.md) and [reviewer/OWNER_DEPLOY.md](reviewer/OWNER_DEPLOY.md).
- `.github/risk-map.json` is the reviewer's risk map: only Level 1 paths can be approved.
