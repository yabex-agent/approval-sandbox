// Run by the development account immediately before merging a PR that only this reviewer
// approved. Read-only. Exit 0 prints the one merge command to run; anything else means a person
// decides.
// Usage: GH_TOKEN=... AUTHOR_LOGIN=... REQUIRED_CHECKS=check APP_SLUG=<slug> \
//        node scripts/pre-merge-check.mjs owner/repo <pr>
import { client } from "../src/github.js";
import { mergeGate } from "../src/merge-gate.js";
import { configFrom, decide } from "../src/policy.js";
import { gatherFacts } from "../src/review.js";

const [repo, n] = process.argv.slice(2);
if (!repo || !n || !process.env.GH_TOKEN || !process.env.APP_SLUG) {
  console.error("Usage: GH_TOKEN=... APP_SLUG=... node scripts/pre-merge-check.mjs owner/repo <pr>");
  process.exit(2);
}
const cfg = configFrom(process.env);
const gh = client(process.env.GH_TOKEN);
const facts = await gatherFacts(gh, repo, Number(n), cfg);
const decision = decide(facts, cfg);
const reviews = (await gh.all(`/repos/${repo}/pulls/${n}/reviews`)).items;
// GitHub computes mergeable_state lazily; read the PR again for a settled value.
let pr = await gh.get(`/repos/${repo}/pulls/${n}`);
for (let i = 0; i < 5 && pr.mergeable_state === "unknown"; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  pr = await gh.get(`/repos/${repo}/pulls/${n}`);
}
const gate = mergeGate({ headSha: pr.head.sha, decision, reviews, botLogin: `${cfg.appSlug}[bot]`, mergeableState: pr.mergeable_state });
if (!gate.ok) {
  console.log(`#${n} NOT READY at ${pr.head.sha.slice(0, 7)}`);
  for (const r of gate.reasons) console.log(`   - ${r}`);
  process.exit(1);
}
console.log(`#${n} READY at ${pr.head.sha}`);
console.log(`gh pr merge ${n} -R ${repo} --merge --match-head-commit ${pr.head.sha}`);
