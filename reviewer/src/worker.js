// Cloudflare Worker entry. The webhook handler only verifies and queues (GitHub wants an answer
// within 10 s); the queue consumer does the review.
// Secrets (wrangler secret put): APP_ID, APP_PRIVATE_KEY, WEBHOOK_SECRET, APP_SLUG,
// ALLOWED_REPOS, AUTHOR_LOGIN, REQUIRED_CHECKS.
// Vars (wrangler.toml): DRY_RUN, REQUIRED_CHECK_APP_ID, MAX_FILES, RISK_MAP_PATH.

import { client, installationToken } from "./github.js";
import { appJwt } from "./jwt.js";
import { configFrom } from "./policy.js";
import { reviewPr, targetsOf } from "./review.js";
import { verifySignature } from "./signature.js";

const allowed = (env, repo) =>
  String(env.ALLOWED_REPOS ?? "")
    .split(",")
    .map((s) => s.trim())
    .includes(repo);

export async function handleWebhook(request, env) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const body = await request.text();
  const ok = await verifySignature(env.WEBHOOK_SECRET, body, request.headers.get("X-Hub-Signature-256"));
  if (!ok) return new Response("Bad signature", { status: 401 });
  const event = request.headers.get("X-GitHub-Event");
  if (event === "ping") return new Response("pong", { status: 200 });
  const target = targetsOf(event, JSON.parse(body));
  if (!target || !allowed(env, target.repo)) return new Response("Ignored", { status: 202 });
  if (target.numbers?.length === 0) return new Response("No PR", { status: 202 });
  await env.REVIEW_QUEUE.send(target);
  return new Response("Queued", { status: 202 });
}

// Each queue message reviews at most one PR, so one invocation stays well inside the Workers
// Free limit of 50 subrequests (a review makes about 15). A message naming several PRs, a SHA or
// "every open PR" is fanned out into one message per PR with a single sendBatch.
const MAX_FANOUT = 100;

export async function handleBatch(batch, env, deps = {}) {
  const cfg = configFrom(env);
  for (const msg of batch.messages) {
    const { repo, numbers, sha, openPrs, base } = msg.body;
    try {
      if (!allowed(env, repo)) {
        msg.ack();
        continue;
      }
      const jwt = await (deps.appJwt ?? appJwt)(env.APP_ID, env.APP_PRIVATE_KEY);
      const token = await (deps.installationToken ?? installationToken)(jwt, repo);
      const gh = (deps.client ?? client)(token);
      let prs;
      if (openPrs) {
        const open = await gh.get(`/repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=${MAX_FANOUT}`);
        // Drafts too: a draft this reviewer approved before conversion must lose that approval.
        prs = open.map((p) => p.number);
        console.log(JSON.stringify({ repo, recheck: "default branch changed", prs }));
      } else {
        prs = numbers ?? (await gh.get(`/repos/${repo}/commits/${sha}/pulls`)).map((p) => p.number);
      }
      prs = [...new Set(prs)];
      if (prs.length === 1 && !openPrs) {
        console.log(JSON.stringify(await reviewPr(gh, repo, prs[0], cfg)));
      } else if (prs.length > 0) {
        await env.REVIEW_QUEUE.sendBatch(prs.slice(0, MAX_FANOUT).map((n) => ({ body: { repo, numbers: [n] } })));
      }
      msg.ack();
    } catch (e) {
      console.log(JSON.stringify({ repo, error: e.message }));
      msg.retry();
    }
  }
}

export default {
  fetch: (request, env) => handleWebhook(request, env),
  queue: (batch, env) => handleBatch(batch, env),
};
