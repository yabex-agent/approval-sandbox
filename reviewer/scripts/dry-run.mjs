// Runs the reviewer's real decision code against live PRs, read-only: it never posts a review.
// Usage: GH_TOKEN=<read token> AUTHOR_LOGIN=<login> REQUIRED_CHECKS=check \
//        node scripts/dry-run.mjs owner/repo 12 13 14
import { client } from "../src/github.js";
import { configFrom } from "../src/policy.js";
import { reviewPr } from "../src/review.js";

const [repo, ...numbers] = process.argv.slice(2);
if (!repo || numbers.length === 0 || !process.env.GH_TOKEN) {
  console.error("Usage: GH_TOKEN=... node scripts/dry-run.mjs owner/repo <pr> [<pr>...]");
  process.exit(2);
}
const cfg = { ...configFrom(process.env), dryRun: true };
const gh = client(process.env.GH_TOKEN);
for (const n of numbers) {
  const r = await reviewPr(gh, repo, Number(n), cfg);
  console.log(`#${n} ${r.decision.toUpperCase()} (rule ${r.rule}) at ${r.headSha.slice(0, 7)} action=${r.action}`);
  for (const reason of r.reasons) console.log(`   - ${reason}`);
}
