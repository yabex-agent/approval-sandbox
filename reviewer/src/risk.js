// Risk classification, compatible with a repository's risk-gate: the risk map is
// `{ "rules": [{ "pattern": "docs/**", "level": 1 }, ...] }`, the last matching rule wins, and a
// path that no rule matches is Level 3 (High). The map is always read from the default branch.

/** `**` matches across folders, `*` within one folder; everything else is literal. */
export function globToRegExp(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
        if (pattern[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if ("\\^$+?.()|{}[]".includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`^${re}$`);
}

/** The level of one path: the last matching rule, Level 3 when nothing matches. */
export function levelOf(path, rules) {
  let level = 3;
  for (const r of rules) if (globToRegExp(r.pattern).test(path)) level = r.level;
  return level;
}

/** Parses and validates a risk map. Throws on anything malformed, so the caller refuses. */
export function parseRiskMap(text) {
  const map = JSON.parse(text);
  if (!map || !Array.isArray(map.rules) || map.rules.length === 0)
    throw new Error("risk map has no rules");
  for (const r of map.rules) {
    if (typeof r.pattern !== "string" || ![1, 2, 3].includes(r.level))
      throw new Error("risk map rule is malformed");
  }
  return map.rules;
}

// Paths the reviewer never approves, whatever the risk map says: review rules, automation,
// dependencies, environment and deployment configuration, git plumbing.
export const ALWAYS_SENSITIVE = [
  /^\.github\//,
  /(^|\/)CODEOWNERS$/,
  /(^|\/)\.gitattributes$/,
  /(^|\/)\.gitmodules$/,
  /(^|\/)package(-lock)?\.json$/,
  /(^|\/)(pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/,
  /(^|\/)\.env(\.|$)/,
  /(^|\/)(vercel\.json|wrangler\.toml|next\.config\.[cm]?[jt]s)$/,
  /(^|\/)\.claude\//,
  /(^|\/)(CLAUDE|AGENTS)\.md$/,
];

export const isAlwaysSensitive = (path) => ALWAYS_SENSITIVE.some((re) => re.test(path));

const IMAGE = /\.(png|jpe?g|webp|gif|avif|ico)$/i;
const TEST = /\.test\.[cm]?[jt]sx?$/;
const PROSE = /\.(md|mdx|txt)$/i;

// Content rules for Low (Level 1) files, the same categories as risk-gate's Level 1 rules:
// any hit means the file is not Low.
export const LOW_CONTENT_RULES = [
  ["outside-url", /https?:|["'`(=:\s]\/\/[a-z0-9-]|\burl\(\s*["']?\/\/|@import/i],
  [
    "network",
    /\bfetch\b|XMLHttpRequest|\bWebSocket\b|\bEventSource\b|sendBeacon|new\s+Image\s*\(|\bloader\s*[=:]/,
  ],
  ["env", /\bprocess\b|node:process|NEXT_PUBLIC_|import\.meta\.env/],
  ["server-code", /["']use server["']|server-only|next\/headers|from\s+["'][^"']*\/(server|db)\//],
  [
    "dynamic-code",
    /\beval\b|\bFunction\s*\(|globalThis\s*\[|\bwindow\s*\[|\bimport\s*\(|\\u[0-9a-fA-F{]/,
  ],
  [
    "unsafe-html",
    /dangerouslySetInnerHTML|<script\b|next\/script|<iframe\b|<form\b[^>]*\baction=/i,
  ],
  ["navigation", /\blocation\b\s*(\.|=)|window\.open\s*\(/],
  ["string-building", /["'`]\s*\+\s*["'`]|\bString\.fromCharCode\b|\batob\s*\(/],
  ["imports-test-file", /(from|import)\s*\(?\s*["'][^"']*\.test(\.[cm]?[jt]sx?)?["']/],
];

/** Added lines of a GitHub `patch` (unified diff hunks): only lines inside hunks count. */
export function addedLines(patch) {
  const out = [];
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) out.push(line.slice(1));
  }
  return out;
}

/**
 * Classifies one changed file from the GitHub pull request files API.
 * Returns { path, level, reasons[] }. Anything the reviewer can't read is not Low.
 */
export function classifyFile(file, rules) {
  const reasons = [];
  const paths = [file.filename, file.previous_filename].filter(Boolean);
  let level = Math.max(...paths.map((p) => levelOf(p, rules)));
  if (level > 1) reasons.push(`risk map: Level ${level}`);
  for (const p of paths)
    if (isAlwaysSensitive(p)) {
      level = 3;
      reasons.push(`always sensitive: ${p}`);
    }
  if (level === 1 && file.status !== "removed" && !IMAGE.test(file.filename)) {
    if (typeof file.patch !== "string") {
      level = 3;
      reasons.push("no readable diff (binary, too large or mode change)");
    } else if (!PROSE.test(file.filename) && !TEST.test(file.filename)) {
      const lines = addedLines(file.patch);
      if (lines.some((l) => l.includes("\0"))) {
        level = 3;
        reasons.push("binary content in a text path");
      }
      for (const [id, re] of LOW_CONTENT_RULES)
        if (lines.some((l) => re.test(l))) {
          level = 3;
          reasons.push(`content: ${id}`);
        }
    }
  }
  return { path: file.filename, level, reasons };
}
