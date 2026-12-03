import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { client } from "../src/github.js";
import { reviewPr, targetsOf } from "../src/review.js";
import { handleBatch, handleWebhook } from "../src/worker.js";
import { CFG, facts, RULES } from "./helpers.js";

// A fake GitHub: routes by path, records POSTs. `state.headAfter` simulates a push mid-review.
function fakeGitHub(f, state = {}) {
  const posts = [];
  let prReads = 0;
  const b64 = Buffer.from(JSON.stringify({ rules: RULES })).toString("base64");
  const gh = {
    async get(path) {
      if (/\/pulls\/\d+$/.test(path)) {
        prReads++;
        if (prReads > 1 && state.headAfter) return { ...f.pr, head: { ...f.pr.head, sha: state.headAfter } };
        return f.pr;
      }
      if (path.includes("/branches/")) return { commit: { sha: "d".repeat(40) } };
      if (path.includes("/contents/")) {
        if (state.noRiskMap) throw new Error("HTTP 404");
        assert.ok(path.endsWith(`?ref=${"d".repeat(40)}`), "risk map must come from the default branch SHA");
        return { content: b64 };
      }
      if (path.endsWith("/status")) return { statuses: f.statuses };
      throw new Error(`unexpected GET ${path}`);
    },
    async all(path, pick = (x) => x) {
      if (path.includes("/commits?") || path.endsWith("/commits")) return { items: f.commits, truncated: false };
      if (path.endsWith("/files")) return { items: f.files, truncated: false };
      if (path.includes("/check-runs")) return { items: pick({ check_runs: f.checkRuns }), truncated: false };
      if (path.endsWith("/reviews")) return { items: state.reviews ?? [], truncated: false };
      throw new Error(`unexpected list ${path}`);
    },
    async post(path, body) {
      posts.push({ path, body });
      return {};
    },
  };
  return { gh, posts };
}

test("review: approves with commit_id pinned to the judged head SHA", async () => {
  const f = facts();
  const { gh, posts } = fakeGitHub(f);
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.action, "approved");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, "/repos/acme/site/pulls/7/reviews");
  assert.equal(posts[0].body.event, "APPROVE");
  assert.equal(posts[0].body.commit_id, f.pr.head.sha);
});

test("review: no approval when the head moved before submitting", async () => {
  const { gh, posts } = fakeGitHub(facts(), { headAfter: "e".repeat(40) });
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.action, "head-moved");
  assert.equal(posts.length, 0);
});

test("review: no duplicate approval for the same SHA", async () => {
  const f = facts();
  const reviews = [{ user: { login: "pr-reviewer[bot]" }, state: "APPROVED", commit_id: f.pr.head.sha }];
  const { gh, posts } = fakeGitHub(f, { reviews });
  assert.equal((await reviewPr(gh, "acme/site", 7, CFG)).action, "already-approved");
  assert.equal(posts.length, 0);
});

test("review: dry run decides but never posts", async () => {
  const { gh, posts } = fakeGitHub(facts());
  assert.equal((await reviewPr(gh, "acme/site", 7, { ...CFG, dryRun: true })).action, "dry-run");
  assert.equal(posts.length, 0);
});

test("review: a refused PR posts nothing", async () => {
  const f = facts({ files: [{ filename: "docs/policy/x.md", status: "modified", patch: "@@\n+x" }] });
  const { gh, posts } = fakeGitHub(f);
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.decision, "refuse");
  assert.equal(posts.length, 0);
});

test("review: an unreadable risk map refuses", async () => {
  const { gh, posts } = fakeGitHub(facts(), { noRiskMap: true });
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.decision, "refuse");
  assert.ok(r.reasons[0].startsWith("risk map unusable"));
  assert.equal(posts.length, 0);
});

test("targets: PR events, completed checks and statuses; other events are ignored", () => {
  const repository = { full_name: "acme/site" };
  assert.deepEqual(targetsOf("pull_request", { action: "synchronize", repository, pull_request: { number: 3 } }), {
    repo: "acme/site",
    numbers: [3],
  });
  assert.equal(targetsOf("pull_request", { action: "labeled", repository, pull_request: { number: 3 } }), null);
  assert.deepEqual(targetsOf("check_suite", { action: "completed", repository, check_suite: { pull_requests: [{ number: 4 }] } }).numbers, [4]);
  assert.deepEqual(targetsOf("workflow_run", { action: "completed", repository, workflow_run: { pull_requests: [] } }).numbers, []);
  assert.deepEqual(targetsOf("status", { repository, sha: "f".repeat(40) }), { repo: "acme/site", sha: "f".repeat(40) });
  assert.equal(targetsOf("issues", { repository }), null);
});

// Webhook handler: signature first, then the allowlist, then the queue.
const env = (over = {}) => {
  const sent = [];
  return {
    WEBHOOK_SECRET: "s3cret",
    ALLOWED_REPOS: "acme/site",
    REVIEW_QUEUE: { send: async (m) => sent.push(m) },
    sent,
    ...over,
  };
};
const req = (body, { secret = "s3cret", event = "pull_request", method = "POST" } = {}) =>
  new Request("https://w.example/", {
    method,
    headers: {
      "X-GitHub-Event": event,
      "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body: method === "POST" ? body : undefined,
  });
const prBody = (repo = "acme/site") =>
  JSON.stringify({ action: "opened", repository: { full_name: repo }, pull_request: { number: 9 } });

test("webhook: a valid signature queues the PR", async () => {
  const e = env();
  const res = await handleWebhook(req(prBody()), e);
  assert.equal(res.status, 202);
  assert.deepEqual(e.sent, [{ repo: "acme/site", numbers: [9] }]);
});

test("webhook: a bad signature is rejected and nothing is queued", async () => {
  const e = env();
  const res = await handleWebhook(req(prBody(), { secret: "wrong" }), e);
  assert.equal(res.status, 401);
  assert.equal(e.sent.length, 0);
});

test("webhook: a repository outside ALLOWED_REPOS is ignored", async () => {
  const e = env();
  await handleWebhook(req(prBody("other/repo")), e);
  assert.equal(e.sent.length, 0);
});

test("webhook: GET is refused", async () => {
  assert.equal((await handleWebhook(req("", { method: "GET" }), env())).status, 405);
});

test("queue: reviews each PR with an installation token and acks", async () => {
  const f = facts();
  const { gh, posts } = fakeGitHub(f);
  let acked = 0;
  const batch = { messages: [{ body: { repo: "acme/site", numbers: [7] }, ack: () => acked++, retry: () => assert.fail("retry") }] };
  const workerEnv = { ...env(), AUTHOR_LOGIN: "dev-bot", REQUIRED_CHECKS: "check,risk-gate", REQUIRED_CHECK_APP_ID: "15368", APP_SLUG: "pr-reviewer" };
  const log = console.log;
  console.log = () => {};
  try {
    await handleBatch(batch, workerEnv, {
      appJwt: async () => "jwt",
      installationToken: async (jwt, repo) => (assert.equal(repo, "acme/site"), "tok"),
      client: (token) => (assert.equal(token, "tok"), gh),
    });
  } finally {
    console.log = log;
  }
  assert.equal(acked, 1);
  assert.equal(posts.length, 1);
});

test("client: sends the token and API version, throws on HTTP errors", async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, init });
    return { ok: url.endsWith("/ok"), status: url.endsWith("/ok") ? 200 : 403, json: async () => ({ fine: true }) };
  };
  const c = client("tok", fake);
  assert.deepEqual(await c.get("/ok"), { fine: true });
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok");
  assert.equal(calls[0].init.headers["X-GitHub-Api-Version"], "2022-11-28");
  await assert.rejects(() => c.get("/denied"), /HTTP 403/);
});
