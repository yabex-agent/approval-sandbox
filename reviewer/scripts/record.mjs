// Records the GitHub API responses the reviewer reads for some PRs, for the replay test.
// Read-only: it runs the real gathering code through a recording fetch and never writes.
// Usage: GH_TOKEN=<read token> node scripts/record.mjs owner/repo <pr> [<pr>...]
// Writes test/fixtures/api-<repo>-<pr>.json. Responses are trimmed to the fields the reviewer
// reads; values are kept exactly as GitHub returned them.
import { writeFileSync } from "node:fs";
import { client } from "../src/github.js";
import { gatherFacts } from "../src/review.js";

const pickPr = (p) => ({
  number: p.number,
  state: p.state,
  draft: p.draft,
  user: { login: p.user?.login },
  head: { sha: p.head.sha, ref: p.head.ref, repo: p.head.repo && { full_name: p.head.repo.full_name } },
  base: { ref: p.base.ref, repo: { full_name: p.base.repo.full_name, default_branch: p.base.repo.default_branch } },
});
const TRIM = [
  [/\/pulls\/\d+$/, pickPr],
  // Only App (bot) reviews: the reviewer looks for its own earlier approval, and people's logins
  // don't belong in fixtures.
  [/\/pulls\/\d+\/reviews/, (a) => a.filter((r) => r.user?.login?.endsWith("[bot]")).map((r) => ({ user: { login: r.user.login }, state: r.state, commit_id: r.commit_id }))],
  [/\/pulls\/\d+\/commits/, (a) => a.map((c) => ({ sha: c.sha, author: c.author && { login: c.author.login } }))],
  [/\/pulls\/\d+\/files/, (a) => a.map(({ filename, previous_filename, status, patch }) => ({ filename, previous_filename, status, patch }))],
  [/\/branches\//, (b) => ({ commit: { sha: b.commit.sha } })],
  [/\/contents\//, (c) => ({ content: c.content })],
  [/\/check-runs/, (r) => ({ check_runs: r.check_runs.map(({ id, name, head_sha, status, conclusion, app }) => ({ id, name, head_sha, status, conclusion, app: { id: app?.id } })) })],
  [/\/check-suites/, (r) => ({ check_suites: r.check_suites.map(({ id, head_sha, status, conclusion, app, pull_requests }) => ({ id, head_sha, status, conclusion, app: { id: app?.id }, pull_requests })) })],
  [/\/status/, (s) => ({ statuses: s.statuses.map(({ context, state }) => ({ context, state })) })],
];
const trim = (path, body) => (TRIM.find(([re]) => re.test(path))?.[1] ?? ((x) => x))(body);

const [repo, ...numbers] = process.argv.slice(2);
if (!repo || numbers.length === 0 || !process.env.GH_TOKEN) {
  console.error("Usage: GH_TOKEN=... node scripts/record.mjs owner/repo <pr> [<pr>...]");
  process.exit(2);
}
for (const n of numbers) {
  const responses = {};
  const recording = async (url, init) => {
    if (init.method !== "GET") throw new Error("the recorder only reads");
    const res = await fetch(url, init);
    const path = url.replace("https://api.github.com", "");
    const body = res.ok ? trim(path.split("?")[0], await res.json()) : null;
    responses[path] = { status: res.status, body };
    return { ok: res.ok, status: res.status, json: async () => body };
  };
  const gh = client(process.env.GH_TOKEN, recording);
  const facts = await gatherFacts(gh, repo, Number(n), { riskMapPath: ".github/risk-map.json" });
  await gh.all(`/repos/${repo}/pulls/${n}/reviews`);
  await gh.get(`/repos/${repo}/commits/${facts.pr.head.sha}/check-suites`);
  const out = { repo, number: Number(n), headSha: facts.pr.head.sha, recordedAt: new Date().toISOString(), responses };
  const file = new URL(`../test/fixtures/api-${repo.replace("/", "-")}-${n}.json`, import.meta.url);
  writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
  console.log(`recorded #${n} at ${facts.pr.head.sha.slice(0, 7)}: ${Object.keys(responses).length} responses`);
}
