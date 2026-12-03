// Cloudflare Worker entry. The webhook handler only verifies and queues (GitHub wants an answer
// within 10 s); the queue consumer does the review.
// Secrets (wrangler secret put): APP_ID, APP_PRIVATE_KEY, WEBHOOK_SECRET.
// Vars (wrangler.toml): AUTHOR_LOGIN, REQUIRED_CHECKS, REQUIRED_CHECK_APP_ID, ALLOWED_REPOS,
// APP_SLUG, MAX_FILES, RISK_MAP_PATH, DRY_RUN.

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

export async function handleBatch(batch, env, deps = {}) {
  const cfg = configFrom(env);
  for (const msg of batch.messages) {
    const { repo, numbers, sha } = msg.body;
    try {
      if (!allowed(env, repo)) {
        msg.ack();
        continue;
      }
      const jwt = await (deps.appJwt ?? appJwt)(env.APP_ID, env.APP_PRIVATE_KEY);
      const token = await (deps.installationToken ?? installationToken)(jwt, repo);
      const gh = (deps.client ?? client)(token);
      const prs = numbers ?? (await gh.get(`/repos/${repo}/commits/${sha}/pulls`)).map((p) => p.number);
      for (const n of new Set(prs)) console.log(JSON.stringify(await reviewPr(gh, repo, n, cfg)));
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
