// The reviewer's decision, as a pure function of facts read from GitHub. No I/O here.
// Rules run in order and the first failing group decides:
//   1. who and where: author, fork, draft, base branch, every commit's author;
//   2. what: every changed file is Low (risk map from the default branch, content rules);
//   3. checks: every required check succeeded on the head SHA, every other check finished, none failed.
// Result: "approve", "wait" (checks still running) or "refuse", with reasons.

import { classifyFile } from "./risk.js";

const FAILED = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);
const PASSED = new Set(["success"]);

function whoAndWhere(f, cfg) {
  const r = [];
  const { pr } = f;
  if (pr.state !== "open") r.push("PR is not open");
  if (pr.draft) r.push("PR is a draft");
  if (pr.user?.login !== cfg.authorLogin) r.push(`author is ${pr.user?.login}, not ${cfg.authorLogin}`);
  if (!pr.head?.repo || pr.head.repo.full_name !== pr.base?.repo?.full_name) r.push("PR comes from a fork");
  if (pr.base?.ref !== pr.base?.repo?.default_branch) r.push(`base is ${pr.base?.ref}, not the default branch`);
  if (f.commitsTruncated) r.push("too many commits to check their authors");
  // Every read must describe the same head: a push while reading means judge again later.
  if (f.headAfterRead && f.headAfterRead !== pr.head?.sha) r.push("head moved while reading the PR");
  const tip = f.commits?.at(-1)?.sha;
  if (!tip) r.push("no commits listed");
  else if (tip !== pr.head?.sha) r.push(`commit list ends at ${tip.slice(0, 7)}, not the head`);
  for (const c of f.commits ?? [])
    if (c.author?.login !== cfg.authorLogin)
      r.push(`commit ${c.sha?.slice(0, 7)} is by ${c.author?.login ?? "an unknown account"}`);
  return r;
}

function what(f, cfg) {
  if (f.riskMapError) return [`risk map unusable: ${f.riskMapError}`];
  if (f.filesTruncated) return ["too many files to read"];
  if (!f.files?.length) return ["no changed files"];
  if (f.files.length > cfg.maxFiles) return [`${f.files.length} files, more than ${cfg.maxFiles}`];
  const r = [];
  for (const file of f.files) {
    const c = classifyFile(file, f.rules);
    if (c.level !== 1) r.push(`${c.path}: ${c.reasons.join("; ")}`);
  }
  return r;
}

/** Latest run per name on the head SHA (highest id wins). */
function latestRuns(runs) {
  const byName = new Map();
  for (const run of runs) {
    const prev = byName.get(run.name);
    if (!prev || run.id > prev.id) byName.set(run.name, run);
  }
  return byName;
}

function checks(f, cfg) {
  const refuse = [];
  const wait = [];
  const runs = (f.checkRuns ?? []).filter((r) => r.head_sha === f.pr.head.sha);
  const latest = latestRuns(runs);
  for (const name of cfg.requiredChecks) {
    const run = latest.get(name);
    if (!run) wait.push(`required check ${name} has not reported`);
    else if (run.app?.id !== cfg.requiredCheckAppId)
      refuse.push(`required check ${name} comes from app ${run.app?.id}, not ${cfg.requiredCheckAppId}`);
    else if (run.status !== "completed") wait.push(`required check ${name} is ${run.status}`);
    else if (!PASSED.has(run.conclusion)) refuse.push(`required check ${name} is ${run.conclusion}`);
  }
  for (const run of latest.values()) {
    if (cfg.requiredChecks.includes(run.name)) continue;
    // Any other check still running means wait: approve only when every check on the head is done.
    if (run.status !== "completed") wait.push(`check ${run.name} is ${run.status}`);
    else if (FAILED.has(run.conclusion)) refuse.push(`check ${run.name} is ${run.conclusion}`);
  }
  for (const s of f.statuses ?? []) {
    if (s.state === "failure" || s.state === "error") refuse.push(`status ${s.context} is ${s.state}`);
    else if (s.state === "pending") wait.push(`status ${s.context} is pending`);
  }
  return { refuse: [...new Set(refuse)], wait };
}

/** Decides one PR. `cfg`: { authorLogin, requiredChecks[], requiredCheckAppId?, maxFiles }. */
export function decide(facts, cfg) {
  const headSha = facts.pr?.head?.sha;
  const r1 = whoAndWhere(facts, cfg);
  if (r1.length) return { decision: "refuse", rule: 1, reasons: r1, headSha };
  const r2 = what(facts, cfg);
  if (r2.length) return { decision: "refuse", rule: 2, reasons: r2, headSha };
  const r3 = checks(facts, cfg);
  if (r3.refuse.length) return { decision: "refuse", rule: 3, reasons: r3.refuse, headSha };
  if (r3.wait.length) return { decision: "wait", rule: 3, reasons: r3.wait, headSha };
  return { decision: "approve", rule: 0, reasons: [], headSha };
}

/** Reads the reviewer's settings from Worker vars, with safe defaults. */
export function configFrom(env) {
  const list = (s) =>
    String(s ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const requiredChecks = list(env.REQUIRED_CHECKS);
  if (!env.AUTHOR_LOGIN || requiredChecks.length === 0)
    throw new Error("AUTHOR_LOGIN and REQUIRED_CHECKS must be set");
  // Unset means GitHub Actions (15368); a value that isn't a positive whole number is an error.
  const positive = (name, value, fallback) => {
    const n = Number(value ?? fallback);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number`);
    return n;
  };
  return {
    authorLogin: env.AUTHOR_LOGIN,
    requiredChecks,
    requiredCheckAppId: positive("REQUIRED_CHECK_APP_ID", env.REQUIRED_CHECK_APP_ID, 15368),
    maxFiles: positive("MAX_FILES", env.MAX_FILES, 100),
    riskMapPath: env.RISK_MAP_PATH ?? ".github/risk-map.json",
    appSlug: env.APP_SLUG,
    dryRun: env.DRY_RUN === "1",
  };
}
