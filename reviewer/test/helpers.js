// Fixtures shared by the tests: a passing PR, which each test then breaks in one way.

export const RULES = [
  { pattern: "**", level: 3 },
  { pattern: "docs/**", level: 1 },
  { pattern: "src/components/**", level: 1 },
  { pattern: "src/lib/**", level: 2 },
  { pattern: "docs/policy/**", level: 3 },
];

export const CFG = {
  authorLogin: "dev-bot",
  requiredChecks: ["check", "risk-gate"],
  requiredCheckAppId: 15368,
  maxFiles: 100,
  riskMapPath: ".github/risk-map.json",
  appSlug: "pr-reviewer",
};

const SHA = "a".repeat(40);

export const run = (name, over = {}) => ({
  id: 1,
  name,
  head_sha: SHA,
  status: "completed",
  conclusion: "success",
  app: { id: 15368 },
  ...over,
});

export function facts(over = {}) {
  const repo = { full_name: "acme/site", default_branch: "main" };
  return {
    pr: {
      state: "open",
      draft: false,
      user: { login: "dev-bot" },
      head: { sha: SHA, repo },
      base: { ref: "main", repo },
    },
    commits: [{ sha: SHA, author: { login: "dev-bot" } }],
    commitsTruncated: false,
    files: [{ filename: "docs/guide.md", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" }],
    filesTruncated: false,
    rules: RULES,
    checkRuns: [run("check", { id: 10 }), run("risk-gate", { id: 11 })],
    statuses: [],
    ...over,
  };
}

export { SHA };
