// Runs the reviewer's real decision code against live PRs, read-only: it never posts a review.
// Usage: GH_TOKEN=<read token> AUTHOR_LOGIN=<login> REQUIRED_CHECKS=check \
//        node scripts/dry-run.mjs [--risk-map <file>] owner/repo 12 13 14
// --risk-map is for demos before the map is merged: it replaces only the map read from the
// default branch. The deployed Worker has no such option.
import { readFileSync } from "node:fs";
import { client } from "../src/github.js";
import { configFrom } from "../src/policy.js";
import { reviewPr } from "../src/review.js";

const args = process.argv.slice(2);
let localMap = null;
if (args[0] === "--risk-map") {
  localMap = readFileSync(args[1], "utf8");
  args.splice(0, 2);
}
const [repo, ...numbers] = args;
if (!repo || numbers.length === 0 || !process.env.GH_TOKEN) {
  console.error("Usage: GH_TOKEN=... node scripts/dry-run.mjs [--risk-map <file>] owner/repo <pr> [<pr>...]");
  process.exit(2);
}
const cfg = { ...configFrom(process.env), dryRun: true };
const real = client(process.env.GH_TOKEN);
const gh = {
  ...real,
  get: (path) =>
    localMap && path.includes(`/contents/${cfg.riskMapPath}?`)
      ? { content: Buffer.from(localMap).toString("base64") }
      : real.get(path),
  post: () => Promise.reject(new Error("dry run: posting is disabled")),
  put: () => Promise.reject(new Error("dry run: posting is disabled")),
};
for (const n of numbers) {
  const r = await reviewPr(gh, repo, Number(n), cfg);
  console.log(`#${n} ${r.decision.toUpperCase()} (rule ${r.rule}) at ${r.headSha.slice(0, 7)} action=${r.action}`);
  for (const reason of r.reasons) console.log(`   - ${reason}`);
}
