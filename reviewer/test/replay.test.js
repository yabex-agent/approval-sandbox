// Replay: genuine or recorded GitHub data through the whole Worker path: signed body ->
// webhook handler -> queue -> consumer -> the real REST client (paging included) -> decision.
// No network: GETs are answered from responses recorded on the sandbox (scripts/record.mjs) and
// anything not recorded fails the test, so the reviewer can't read more than was recorded.
//
// Webhook bodies:
// - webhook-pull_request-*-12.json are genuine deliveries, as GitHub gave them to a workflow
//   run on sandbox PR #12 (the payload Actions receives is the webhook payload).
// - check_suite bodies are built from the check suite objects recorded from the API, inside
//   GitHub's check_suite event envelope.
// The sandbox's risk map isn't on its default branch yet (sandbox PR #11), so the recorded read
// is a 404. Cases marked `withMap` answer that one read with the sandbox's own map from this
// branch; one case replays the 404 as recorded.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { client } from "../src/github.js";
import { handleBatch, handleWebhook } from "../src/worker.js";

const REPO = "yabex-agent/approval-sandbox";
const SECRET = "replay-secret";
const read = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8");
const api = (n) => JSON.parse(read(`api-${REPO.replace("/", "-")}-${n}.json`));
const MAP = readFileSync(new URL("../../.github/risk-map.json", import.meta.url), "utf8");

function replayFetch(rec, { withMap = false, heads = [] } = {}) {
  const writes = [];
  let prReads = 0;
  const fetchImpl = async (url, init) => {
    const path = url.replace("https://api.github.com", "");
    const respond = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (init.method !== "GET") {
      writes.push({ method: init.method, path, body: JSON.parse(init.body) });
      return respond(200, { id: 900 });
    }
    if (withMap && path.includes("/contents/.github/risk-map.json?"))
      return respond(200, { content: Buffer.from(MAP).toString("base64") });
    const r = rec.responses[path];
    assert.ok(r, `not recorded: GET ${path}`);
    if (/\/pulls\/\d+$/.test(path) && heads.length) {
      const sha = heads[Math.min(prReads++, heads.length - 1)];
      return respond(200, { ...r.body, head: { ...r.body.head, sha } });
    }
    return respond(r.status, r.body);
  };
  return { fetchImpl, writes };
}

const ENV = {
  WEBHOOK_SECRET: SECRET,
  ALLOWED_REPOS: REPO,
  AUTHOR_LOGIN: "yabex-agent",
  REQUIRED_CHECKS: "check",
  APP_SLUG: "pr-reviewer",
  APP_ID: "1",
  APP_PRIVATE_KEY: "unused",
};

async function replay(event, body, rec, opts = {}) {
  const sent = [];
  const env = { ...ENV, ...opts.env, REVIEW_QUEUE: { send: async (m) => sent.push(m) } };
  const sig = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  const res = await handleWebhook(
    new Request("https://w.example/", { method: "POST", headers: { "X-GitHub-Event": event, "X-Hub-Signature-256": sig }, body }),
    env,
  );
  assert.equal(res.status, 202);
  assert.equal(sent.length, 1, "the delivery is queued");
  const { fetchImpl, writes } = replayFetch(rec, opts);
  const lines = [];
  const msg = { body: sent[0], ack: () => {}, retry: () => assert.fail("retried") };
  const log = console.log;
  console.log = (l) => lines.push(JSON.parse(l));
  try {
    await handleBatch({ messages: [msg] }, env, {
      appJwt: async () => "jwt",
      installationToken: async () => "tok",
      client: (token) => client(token, fetchImpl),
    });
  } finally {
    console.log = log;
  }
  assert.equal(lines.length, 1);
  return { result: lines[0], writes };
}

const checkSuiteBody = (rec) => {
  const suite = rec.responses[`/repos/${REPO}/commits/${rec.headSha}/check-suites`].body.check_suites.find(
    (s) => s.app.id === 15368,
  );
  return JSON.stringify({ action: "completed", check_suite: suite, repository: { full_name: REPO }, sender: { login: "github-actions[bot]" } });
};

test("replay: genuine 'opened' delivery for a PR that edits a workflow is refused", async () => {
  const { result, writes } = await replay("pull_request", read("webhook-pull_request-opened-12.json"), api(12), { withMap: true });
  assert.equal(result.number, 12);
  assert.equal(result.decision, "refuse");
  assert.equal(result.rule, 2);
  assert.ok(result.reasons.some((r) => r.startsWith(".github/workflows/check.yml")), result.reasons.join(" | "));
  assert.equal(writes.length, 0);
});

test("replay: genuine 'synchronize' delivery is handled the same way", async () => {
  const { result, writes } = await replay("pull_request", read("webhook-pull_request-synchronize-12.json"), api(12), { withMap: true });
  assert.equal(result.decision, "refuse");
  assert.equal(writes.length, 0);
});

test("replay: a routine docs PR with green checks is approved at its recorded head", async () => {
  const rec = api(10);
  const { result, writes } = await replay("check_suite", checkSuiteBody(rec), rec, { withMap: true });
  assert.equal(result.decision, "approve");
  assert.equal(result.action, "approved");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, `/repos/${REPO}/pulls/10/reviews`);
  assert.equal(writes[0].body.commit_id, rec.headSha);
});

test("replay: the same docs PR under DRY_RUN=1 writes nothing", async () => {
  const rec = api(10);
  const { result, writes } = await replay("check_suite", checkSuiteBody(rec), rec, { withMap: true, env: { DRY_RUN: "1" } });
  assert.equal(result.action, "dry-run");
  assert.equal(writes.length, 0);
});

test("replay: the docs PR with a push landing during the approval gets it withdrawn", async () => {
  const rec = api(10);
  const moved = "f".repeat(40);
  const { result, writes } = await replay("check_suite", checkSuiteBody(rec), rec, {
    withMap: true,
    heads: [rec.headSha, rec.headSha, rec.headSha, moved],
  });
  assert.equal(result.action, "approved-then-dismissed");
  assert.deepEqual(writes.map((w) => w.method), ["POST", "PUT"]);
  assert.equal(writes[0].body.commit_id, rec.headSha);
});

test("replay: the docs PR with a push between deciding and approving writes nothing", async () => {
  const rec = api(10);
  const { result, writes } = await replay("check_suite", checkSuiteBody(rec), rec, {
    withMap: true,
    heads: [rec.headSha, rec.headSha, "f".repeat(40)],
  });
  assert.equal(result.action, "head-moved");
  assert.equal(writes.length, 0);
});

test("replay: the recorded 404 for the risk map (not merged yet) refuses everything", async () => {
  const rec = api(10);
  const { result, writes } = await replay("check_suite", checkSuiteBody(rec), rec);
  assert.equal(result.decision, "refuse");
  assert.ok(result.reasons[0].startsWith("risk map unusable"));
  assert.equal(writes.length, 0);
});

for (const [n, rule, text] of [
  [3, 3, "required check check is failure"],
  [7, 1, "author is github-actions[bot]"],
  [2, 2, "docs/policy/rules.md"],
]) {
  test(`replay: recorded sandbox PR #${n} is refused by rule ${rule}`, async () => {
    const rec = api(n);
    const body = JSON.stringify({ action: "synchronize", number: n, pull_request: { number: n }, repository: { full_name: REPO } });
    const { result, writes } = await replay("pull_request", body, rec, { withMap: true });
    assert.equal(result.decision, "refuse");
    assert.equal(result.rule, rule);
    assert.ok(result.reasons.some((r) => r.includes(text)), result.reasons.join(" | "));
    assert.equal(writes.length, 0);
  });
}

test("replay: a genuine delivery with a tampered byte is rejected before anything is read", async () => {
  const body = read("webhook-pull_request-opened-12.json");
  const sig = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  const sent = [];
  const res = await handleWebhook(
    new Request("https://w.example/", {
      method: "POST",
      headers: { "X-GitHub-Event": "pull_request", "X-Hub-Signature-256": sig },
      body: body.replace('"opened"', '"opened" '),
    }),
    { ...ENV, REVIEW_QUEUE: { send: async (m) => sent.push(m) } },
  );
  assert.equal(res.status, 401);
  assert.equal(sent.length, 0);
});
