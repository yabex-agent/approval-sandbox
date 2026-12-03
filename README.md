# approval-sandbox

Throwaway repository for testing which reviews satisfy branch protection on a pull request.
All files are synthetic placeholders.

- `docs/` is low risk: an automated reviewer may approve it.
- `docs/policy/` and `.github/` are sensitive: CODEOWNERS requires the code owner.
- `app/` is medium risk: the automated reviewer never approves it.
