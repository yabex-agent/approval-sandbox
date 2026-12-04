import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { client } from "../src/github.js";
import { reviewPr, targetsOf } from "../src/review.js";
import { handleBatch, handleWebhook } from "../src/worker.js";
import { CFG, facts, RULES, run } from "./helpers.js";

// A fake GitHub: routes by path, records writes. `state.heads` gives the head SHA each successive
// PR read returns (reads: 1 start of facts, 2 end of facts, 3 before approving, 4 after), to
// simulate a push at any point.
function fakeGitHub(f, state = {}) {
  const posts = [];
  const puts = [];
  let prReads = 0;
  const b64 = Buffer.from(JSON.stringify({ rules: RULES })).toString("base64");
  const gh = {
    async get(path) {
      if (/\/pulls\/\d+$/.test(path)) {
        const sha = state.heads?.[prReads] ?? state.heads?.at(-1) ?? f.pr.head.sha;
        prReads++;
        return { ...f.pr, head: { ...f.pr.head, sha } };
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
      return { id: 501 };
    },
    async put(path, body) {
      puts.push({ path, body });
      return {};
    },
  };
  return { gh, posts, puts };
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

const A = "a".repeat(40);
const B = "e".repeat(40);

test("head race: a push while reading the facts refuses, nothing posted", async () => {
  const { gh, posts } = fakeGitHub(facts(), { heads: [A, B] });
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.decision, "refuse");
  assert.ok(r.reasons.includes("head moved while reading the PR"), r.reasons.join(" | "));
  assert.equal(posts.length, 0);
});

test("head race: a push between deciding and approving posts nothing", async () => {
  const { gh, posts } = fakeGitHub(facts(), { heads: [A, A, B] });
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.action, "head-moved");
  assert.equal(posts.length, 0);
});

test("head race: a push that lands as the approval posts gets the approval withdrawn", async () => {
  const { gh, posts, puts } = fakeGitHub(facts(), { heads: [A, A, A, B] });
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.action, "approved-then-dismissed");
  assert.equal(posts[0].body.commit_id, A, "the approval names the judged SHA, never the new one");
  assert.equal(puts.length, 1);
  assert.equal(puts[0].path, "/repos/acme/site/pulls/7/reviews/501/dismissals");
  assert.equal(puts[0].body.event, "DISMISS");
});

test("head race: a commit list from a newer head refuses", async () => {
  const f = facts({ commits: [{ sha: A, author: { login: "dev-bot" } }, { sha: B, author: { login: "dev-bot" } }] });
  const { gh, posts } = fakeGitHub(f);
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.decision, "refuse");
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
  assert.deepEqual(targetsOf("pull_request", { action: "converted_to_draft", repository, pull_request: { number: 3 } }).numbers, [3]);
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

// Emergency stop: each way of stopping the reviewer must fail closed (nothing approved).
const stopEnv = (over = {}) => ({
  ...env(),
  AUTHOR_LOGIN: "dev-bot",
  REQUIRED_CHECKS: "check,risk-gate",
  REQUIRED_CHECK_APP_ID: "15368",
  APP_SLUG: "pr-reviewer",
  ...over,
});
async function runBatch(workerEnv, deps) {
  const msg = { body: { repo: "acme/site", numbers: [7] }, acked: 0, retried: 0 };
  msg.ack = () => msg.acked++;
  msg.retry = () => msg.retried++;
  const log = console.log;
  const lines = [];
  console.log = (l) => lines.push(l);
  try {
    await handleBatch({ messages: [msg] }, workerEnv, deps);
  } finally {
    console.log = log;
  }
  return { msg, lines };
}

test("stop: DRY_RUN=1 reviews but never approves", async () => {
  const { gh, posts } = fakeGitHub(facts());
  const { msg, lines } = await runBatch(stopEnv({ DRY_RUN: "1" }), {
    appJwt: async () => "jwt",
    installationToken: async () => "tok",
    client: () => gh,
  });
  assert.equal(posts.length, 0);
  assert.equal(msg.acked, 1);
  assert.equal(JSON.parse(lines[0]).action, "dry-run");
});

test("stop: a suspended App (no installation token) approves nothing and retries", async () => {
  const { gh, posts } = fakeGitHub(facts());
  const { msg } = await runBatch(stopEnv(), {
    appJwt: async () => "jwt",
    installationToken: async () => {
      throw new Error("POST /app/installations/1/access_tokens: HTTP 403");
    },
    client: () => gh,
  });
  assert.equal(posts.length, 0);
  assert.equal(msg.acked, 0);
  assert.equal(msg.retried, 1);
});

test("stop: a missing or revoked private key approves nothing", async () => {
  const { gh, posts } = fakeGitHub(facts());
  const { msg } = await runBatch(stopEnv({ APP_PRIVATE_KEY: undefined }), { client: () => gh });
  assert.equal(posts.length, 0);
  assert.equal(msg.retried, 1);
});

test("stop: a repository removed from ALLOWED_REPOS is dropped before any token is requested", async () => {
  const { msg } = await runBatch(stopEnv({ ALLOWED_REPOS: "" }), {
    appJwt: async () => assert.fail("no JWT"),
    installationToken: async () => assert.fail("no token"),
  });
  assert.equal(msg.acked, 1);
});

test("stop: missing settings fail closed: the whole batch throws, so Cloudflare retries it", async () => {
  await assert.rejects(
    runBatch(stopEnv({ AUTHOR_LOGIN: undefined }), { appJwt: async () => assert.fail("no JWT") }),
    /AUTHOR_LOGIN/,
  );
});

// Withdrawing an earlier approval when the PR no longer qualifies.
const refusedFacts = () => facts({ files: [{ filename: "docs/policy/x.md", status: "modified", patch: "@@\n+x" }] });
const botApproval = { id: 77, user: { login: "pr-reviewer[bot]" }, state: "APPROVED", commit_id: A };
const humanApproval = { id: 78, user: { login: "owner" }, state: "APPROVED", commit_id: A };

test("withdraw: a refused PR with this reviewer's approval gets it dismissed, a person's is left", async () => {
  const { gh, posts, puts } = fakeGitHub(refusedFacts(), { reviews: [botApproval, humanApproval] });
  const r = await reviewPr(gh, "acme/site", 7, CFG);
  assert.equal(r.action, "withdrawn");
  assert.equal(posts.length, 0);
  assert.deepEqual(puts.map((p) => p.path), ["/repos/acme/site/pulls/7/reviews/77/dismissals"]);
  assert.match(puts[0].body.message, /docs\/policy\/x\.md/);
});

test("withdraw: a PR waiting on checks also loses this reviewer's earlier approval", async () => {
  const f = facts({ checkRuns: [run("check", { id: 10, status: "in_progress", conclusion: null }), run("risk-gate", { id: 11 })] });
  const { gh, puts } = fakeGitHub(f, { reviews: [botApproval] });
  assert.equal((await reviewPr(gh, "acme/site", 7, CFG)).action, "withdrawn");
  assert.equal(puts.length, 1);
});

test("withdraw: under DRY_RUN nothing is dismissed, the log says it would be", async () => {
  const { gh, puts } = fakeGitHub(refusedFacts(), { reviews: [botApproval] });
  assert.equal((await reviewPr(gh, "acme/site", 7, { ...CFG, dryRun: true })).action, "dry-run-would-withdraw");
  assert.equal(puts.length, 0);
});

test("withdraw: a refused PR without this reviewer's approval writes nothing", async () => {
  const { gh, posts, puts } = fakeGitHub(refusedFacts(), { reviews: [humanApproval] });
  assert.equal((await reviewPr(gh, "acme/site", 7, CFG)).action, "none");
  assert.equal(posts.length + puts.length, 0);
});

// Re-checking open PRs when the default branch changes (the trusted policy lives there).
const repository = { full_name: "acme/site", default_branch: "main" };

test("targets: a push to the default branch re-checks every open PR; other pushes are ignored", () => {
  assert.deepEqual(targetsOf("push", { ref: "refs/heads/main", repository }), { repo: "acme/site", openPrs: true, base: "main" });
  assert.equal(targetsOf("push", { ref: "refs/heads/feature", repository }), null);
  assert.equal(targetsOf("push", { ref: "refs/tags/v1", repository }), null);
});

async function batchOnce(body, gh, extraEnv = {}) {
  const sentBatches = [];
  const workerEnv = { ...stopEnv(extraEnv), REVIEW_QUEUE: { sendBatch: async (b) => sentBatches.push(b), send: async () => {} } };
  const msg = { body, acked: 0, retried: 0 };
  msg.ack = () => msg.acked++;
  msg.retry = () => msg.retried++;
  const lines = [];
  const log = console.log;
  console.log = (l) => lines.push(JSON.parse(l));
  try {
    await handleBatch({ messages: [msg] }, workerEnv, { appJwt: async () => "jwt", installationToken: async () => "tok", client: () => gh });
  } finally {
    console.log = log;
  }
  return { msg, sentBatches, lines };
}

test("fan-out: 'every open PR' lists open PRs (drafts included) on the base and queues one message each", async () => {
  const { gh, posts, puts } = fakeGitHub(facts());
  const listing = { ...gh, get: async (p) => (p.startsWith("/repos/acme/site/pulls?state=open&base=main") ? [{ number: 7, draft: false }, { number: 8, draft: true }, { number: 9, draft: false }] : gh.get(p)) };
  const { msg, sentBatches } = await batchOnce({ repo: "acme/site", openPrs: true, base: "main" }, listing);
  assert.equal(msg.acked, 1);
  assert.deepEqual(sentBatches, [[7, 8, 9].map((n) => ({ body: { repo: "acme/site", numbers: [n] } }))], "drafts too");
  assert.equal(posts.length + puts.length, 0, "fan-out itself reviews nothing");
});

test("fan-out: a message naming several PRs is split, so one invocation reviews at most one PR", async () => {
  const { gh, posts } = fakeGitHub(facts());
  const { sentBatches } = await batchOnce({ repo: "acme/site", numbers: [3, 4, 3] }, gh);
  assert.deepEqual(sentBatches[0].map((m) => m.body.numbers), [[3], [4]]);
  assert.equal(posts.length, 0);
});

test("policy change: a stricter map on main withdraws an earlier approval though the head never moved", async () => {
  // Same head SHA throughout; only the risk map on the default branch changed, so the file the bot
  // approved earlier is now High (docs/policy/ is Level 3 in RULES).
  const f = refusedFacts();
  const { gh, puts } = fakeGitHub(f, { reviews: [{ ...botApproval, commit_id: f.pr.head.sha }] });
  const listing = { ...gh, get: async (p) => (p.includes("/pulls?state=open") ? [{ number: 7, draft: false }] : gh.get(p)) };
  const pushTarget = targetsOf("push", { ref: "refs/heads/main", repository });
  const first = await batchOnce(pushTarget, listing);
  const second = await batchOnce(first.sentBatches[0][0].body, listing);
  assert.equal(second.lines[0].action, "withdrawn");
  assert.equal(second.lines[0].headSha, f.pr.head.sha);
  assert.deepEqual(puts.map((p) => p.path), ["/repos/acme/site/pulls/7/reviews/77/dismissals"]);
});
